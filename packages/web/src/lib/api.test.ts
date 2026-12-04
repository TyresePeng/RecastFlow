/**
 * api client 单测：global fetch mock（vi.stubGlobal），覆盖成功映射、
 * 错误归一（body.error 字符串 / 嵌套 message / 非 JSON body → statusText
 * 兜底）、204 → undefined、deploy 400 与 diff 422 判别载荷透传、
 * targets 走请求体（非 query string）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Target } from '@tyrese_guo_peng/recastflow-core'
import {
  ApiError,
  activateProject,
  createPipeline,
  createSkill,
  deletePipeline,
  deleteSkill,
  deployPipeline,
  deploySkills,
  diffPipeline,
  getPipeline,
  getSession,
  getSkill,
  getTemplates,
  listPipelines,
  listProjects,
  listSessions,
  listSkills,
  putPipeline,
  setPipelineProjectContext,
  updateSkill,
  validatePipeline,
} from './api'

const fetchMock = vi.fn()

afterEach(() => {
  setPipelineProjectContext(undefined)
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

/** 构造 Response 形状的桩：不依赖 undici Response（statusText 可控）。 */
function fakeRes(status: number, body?: unknown, statusText = ''): Response {
  const text = typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, statusText, text: async () => text } as unknown as Response
}

describe('api client', () => {
  it('listPipelines GETs /api/pipelines and returns summaries', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(
      fakeRes(200, [
        { file: 'example.cf.yaml', name: 'example', valid: true, nodes: 2, targets: ['claude-code'] },
        { file: 'broken.cf.yaml', name: 'broken', valid: false },
      ]),
    )
    await expect(listPipelines()).resolves.toEqual([
      { file: 'example.cf.yaml', name: 'example', valid: true, nodes: 2, targets: ['claude-code'] },
      { file: 'broken.cf.yaml', name: 'broken', valid: false },
    ])
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines', { method: 'GET' })
  })

  it('getPipeline returns raw yaml and name', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { yaml: 'apiVersion: caesarflow/v1\n', name: 'example' }))
    await expect(getPipeline('example')).resolves.toEqual({
      yaml: 'apiVersion: caesarflow/v1\n',
      name: 'example',
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example', { method: 'GET' })
  })

  it('putPipeline PUTs yaml in json body', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { ok: true }))
    await expect(putPipeline('example', 'apiVersion: caesarflow/v1\n')).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ yaml: 'apiVersion: caesarflow/v1\n' }),
    })
  })

  it('supports explicit projectId and baseRevision for optimistic saves', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock
      .mockResolvedValueOnce(fakeRes(200, { yaml: 'name: demo\n', name: 'demo', revision: 'r2', projectId: 'p 1' }))
      .mockResolvedValueOnce(fakeRes(200, { ok: true, revision: 'r3' }))
      .mockResolvedValueOnce(fakeRes(200, { ok: true, warnings: [] }))

    await getPipeline('demo', { projectId: 'p 1' })
    await putPipeline('demo', 'name: demo\n', { projectId: 'p 1', baseRevision: 'r2' })
    await validatePipeline('demo', 'name: demo\n', { projectId: 'p 1' })

    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/pipelines/demo?projectId=p%201', { method: 'GET' })
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/pipelines/demo?projectId=p%201', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ yaml: 'name: demo\n', baseRevision: 'r2' }),
    })
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/pipelines/demo/validate?projectId=p%201', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ yaml: 'name: demo\n' }),
    })
  })

  it('uses the Studio project context for legacy diff calls and lets explicit options win', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValue(fakeRes(200, { plans: [], warnings: [] }))
    setPipelineProjectContext('p1')
    await diffPipeline('demo', ['claude-code'])
    await diffPipeline('demo', ['claude-code'], { projectId: 'p2' })
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      '/api/pipelines/demo/diff?projectId=p1',
      '/api/pipelines/demo/diff?projectId=p2',
    ])
  })

  it('createPipeline posts body and returns 201 payload', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(201, { file: 'pipelines/demo.cf.yaml', name: 'demo' }))
    await expect(createPipeline({ name: 'demo', template: 'code-review' })).resolves.toEqual({
      file: 'pipelines/demo.cf.yaml',
      name: 'demo',
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'demo', template: 'code-review' }),
    })
  })

  it('deletePipeline resolves undefined on 204', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(204))
    await expect(deletePipeline('example')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example', { method: 'DELETE' })
  })

  it('validatePipeline maps ok:false without throwing', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { ok: false, error: 'nodes must not be empty' }))
    await expect(validatePipeline('example')).resolves.toEqual({
      ok: false,
      error: 'nodes must not be empty',
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example/validate', { method: 'POST' })
  })

  it('validatePipeline posts draft yaml in the body when provided', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { ok: true, warnings: [] }))
    await expect(validatePipeline('example', 'apiVersion: caesarflow/v1\nname: example\n')).resolves.toEqual({
      ok: true,
      warnings: [],
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ yaml: 'apiVersion: caesarflow/v1\nname: example\n' }),
    })
  })

  it('diffPipeline passes targets in the request body, not the query string', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { plans: [], warnings: [] }))
    await expect(diffPipeline('example', ['claude-code'])).resolves.toEqual({ plans: [], warnings: [] })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/pipelines/example/diff')
    expect(url).not.toContain('?')
    expect(init.body).toBe(JSON.stringify({ targets: ['claude-code'] }))
  })

  it('deployPipeline sends confirm flag and maps results', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(
      fakeRes(200, { results: [{ target: 'claude-code', written: 2, backupDir: null }], warnings: [] }),
    )
    await expect(deployPipeline('example', { confirm: true })).resolves.toEqual({
      results: [{ target: 'claude-code', written: 2, backupDir: null }],
      warnings: [],
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/pipelines/example/deploy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })
  })

  it('listSessions and getSession pass through DTOs', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock
      .mockResolvedValueOnce(fakeRes(200, [{ id: 's1', pipeline: 'example', cli: null, startedAt: null, nodeStates: {} }]))
      .mockResolvedValueOnce(fakeRes(200, { id: 's1', pipeline: 'example', cli: null, startedAt: null, nodeStates: {}, events: [] }))
    await expect(listSessions()).resolves.toEqual([
      { id: 's1', pipeline: 'example', cli: null, startedAt: null, nodeStates: {} },
    ])
    await expect(getSession('s1')).resolves.toEqual({
      id: 's1',
      pipeline: 'example',
      cli: null,
      startedAt: null,
      nodeStates: {},
      events: [],
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/sessions/s1', { method: 'GET' })
  })

  it('getTemplates returns the three tables', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const body = {
      pipelines: [{ name: 'code-review', description: 'd' }],
      agents: [{ name: 'spec-writer' }],
      skills: [{ name: 'review' }],
    }
    fetchMock.mockResolvedValueOnce(fakeRes(200, body))
    await expect(getTemplates()).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledWith('/api/templates', { method: 'GET' })
  })

  it('listProjects GETs /api/projects and returns project summaries', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const body = [
      { id: 'main', path: '/work/main', valid: true },
      { id: 'empty-root', path: '/work/empty-root', valid: false },
    ]
    fetchMock.mockResolvedValueOnce(fakeRes(200, body))
    await expect(listProjects()).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledWith('/api/projects', { method: 'GET' })
  })

  it('activateProject POSTs the activate endpoint and resolves undefined', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { ok: true, id: 'beta' }))
    await expect(activateProject('beta')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/projects/beta/activate', { method: 'POST' })
  })

  it('activateProject throws ApiError with server message on failure', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(404, { error: 'project not found' }))
    const err = await activateProject('nope').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(404)
    expect((err as ApiError).message).toBe('project not found')
  })

  it('throws ApiError with body.error message and payload on non-2xx JSON', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(409, { error: 'pipeline already exists' }))
    const err = await createPipeline({ name: 'example' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    const apiErr = err as ApiError
    expect(apiErr.status).toBe(409)
    expect(apiErr.message).toBe('pipeline already exists')
    expect(apiErr.payload).toEqual({ error: 'pipeline already exists' })
  })

  it('wraps fetch network failures as ApiError with status 0', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const err = await listPipelines().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(0)
    expect((err as ApiError).message).toBe('network error')
    expect((err as ApiError).payload).toBeUndefined()
  })

  it('extracts message from nested error object payloads', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(422, { error: { message: 'nested reason' } }))
    const err = await validatePipeline('example').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).message).toBe('nested reason')
  })

  it('falls back to statusText for non-JSON error bodies', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(500, '<html>boom</html>', 'Internal Server Error'))
    const err = await listPipelines().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(500)
    expect((err as ApiError).message).toBe('Internal Server Error')
    expect((err as ApiError).payload).toBeUndefined()
  })

  it('passes through deploy 400 confirm payload', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(400, { error: 'deploy requires confirm: true' }))
    const err = await deployPipeline('example', { confirm: false }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(400)
    expect((err as ApiError).payload).toEqual({ error: 'deploy requires confirm: true' })
  })

  it('passes through diff 422 discriminated payloads', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(
      fakeRes(422, { status: 'invalid-targets', error: 'target "nope" is not in pipeline targets' }),
    )
    const err = await diffPipeline('example', ['nope']).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(422)
    expect((err as ApiError).payload).toMatchObject({ status: 'invalid-targets' })
  })

  it('listSkills GETs /api/skills and returns summaries', async () => {
    vi.stubGlobal('fetch', fetchMock)
    const body = [
      { name: 'alpha', source: 'local', description: 'local alpha skill' },
      { name: 'git-workflow', source: 'builtin', description: 'builtin git workflow' },
    ]
    fetchMock.mockResolvedValueOnce(fakeRes(200, body))
    await expect(listSkills()).resolves.toEqual(body)
    expect(fetchMock).toHaveBeenCalledWith('/api/skills', { method: 'GET' })
  })

  it('getSkill returns the raw body with its source', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { name: 'alpha', source: 'local', body: '# Alpha' }))
    await expect(getSkill('alpha')).resolves.toEqual({ name: 'alpha', source: 'local', body: '# Alpha' })
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/alpha', { method: 'GET' })
  })

  it('createSkill posts name and body', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(201, { file: 'skills/alpha/SKILL.md', name: 'alpha' }))
    await expect(createSkill('alpha', '# Alpha')).resolves.toEqual({ file: 'skills/alpha/SKILL.md', name: 'alpha' })
    expect(fetchMock).toHaveBeenCalledWith('/api/skills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alpha', body: '# Alpha' }),
    })
  })

  it('updateSkill PUTs the body for an existing local skill', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { ok: true }))
    await expect(updateSkill('alpha', '# Rewritten')).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/alpha', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: '# Rewritten' }),
    })
  })

  it('deleteSkill resolves undefined on 204', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(204))
    await expect(deleteSkill('alpha')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/alpha', { method: 'DELETE' })
  })

  it('deploySkills posts selected targets and maps results', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(
      fakeRes(200, { results: [{ target: 'claude-code', written: 2, backupDir: null }], warnings: [] }),
    )
    await expect(deploySkills(['claude-code'])).resolves.toEqual({
      results: [{ target: 'claude-code', written: 2, backupDir: null }],
      warnings: [],
    })
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/deploy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['claude-code'] }),
    })
  })

  it('deploySkills sends no body when targets are omitted (server default = all targets)', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(200, { results: [], unchanged: true }))
    await expect(deploySkills()).resolves.toEqual({ results: [], unchanged: true })
    expect(fetchMock).toHaveBeenCalledWith('/api/skills/deploy', { method: 'POST' })
  })

  it('passes through skills deploy 422 invalid-targets payloads', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(fakeRes(422, { status: 'invalid-targets', error: 'unknown target "nope"' }))
    // 故意传非法 target（类型上越界须显式断言）：server 侧 422 拦截正是本测的断言对象
    const err = await deploySkills(['nope'] as unknown as Target[]).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(422)
    expect((err as ApiError).payload).toMatchObject({ status: 'invalid-targets' })
  })
})
