import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { compilePipelineManifest, formatPipelineManifest, projectIdForRoot } from '@recastflow/core'
import type { CliId } from '@recastflow/core'
import { buildServer } from '../src/server.js'

type Fixture = {
  id: string
  root: string
  directory: string
  sessions: string
}

let dataRoot: string
let app: FastifyInstance | undefined
const requests = new Set<http.ClientRequest>()

const pipelineYaml = (name: string): string => [
  'apiVersion: caesarflow/v1',
  `name: ${name}`,
  'targets: [claude-code]',
  'nodes:',
  '  - id: review',
  '    type: gate',
  '    mode: human',
].join('\n')

const event = (value: unknown): string => JSON.stringify(value)
const start = (ts: number, pipeline: string): string => event({ ts, event: 'session_start', pipeline, cli: 'claude-code' })

function seedManifest(root: string, name: string, description?: string) {
  const manifest = compilePipelineManifest({
    apiVersion: 'caesarflow/v1', name, description, targets: ['claude-code', 'opencode'],
    nodes: [{ id: 'review', type: 'agent', template: 'spec-writer' }],
  })
  const directory = join(root, 'pipelines', 'generated')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${name}.manifest.json`), formatPipelineManifest(manifest))
  return manifest
}

function seedProject(directoryName: string, pipelineName: string, sessionId: string, events: string[]): Fixture {
  const root = join(dataRoot, 'workspaces', directoryName)
  const id = projectIdForRoot(root)
  const directory = join(dataRoot, 'projects', id)
  const sessions = join(directory, 'sessions')
  mkdirSync(join(root, 'pipelines'), { recursive: true })
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(root, 'pipelines', `${pipelineName}.cf.yaml`), pipelineYaml(pipelineName))
  writeFileSync(join(directory, 'project.json'), JSON.stringify({
    id,
    name: directoryName,
    root,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    cli: 'claude-code' satisfies CliId,
  }))
  writeFileSync(join(sessions, `${sessionId}.jsonl`), events.join('\n') + '\n')
  return { id, root, directory, sessions }
}

async function poll<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (accept(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('condition not met before timeout')
}

async function openListStream(port: number): Promise<{ response: http.IncomingMessage; frames: unknown[][]; waitFor: (n: number) => Promise<void> }> {
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${port}/api/sessions/stream`, resolve)
    request.on('error', reject)
    requests.add(request)
  })
  const frames: unknown[][] = []
  let buffer = ''
  response.on('data', (chunk: Buffer) => {
    buffer += chunk.toString()
    let index: number
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      if (frame.startsWith('data: ')) frames.push(JSON.parse(frame.slice(6)) as unknown[])
    }
  })
  response.on('error', () => {})
  return {
    response,
    frames,
    waitFor: async (count: number) => {
      await poll(async () => frames.length, (length) => length >= count)
    },
  }
}

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cf-central-'))
})

afterEach(async () => {
  for (const request of requests) request.destroy()
  requests.clear()
  if (app !== undefined) await app.close().catch(() => {})
  app = undefined
  rmSync(dataRoot, { recursive: true, force: true })
})

describe('central multi-project aggregation', () => {
  it('exposes explicit parent identity without removing child usage', async () => {
    seedProject('Demo', 'demo', 'child', [
      event({ ts: 10, event: 'session_start', pipeline: '', cli: 'opencode' }),
      event({ ts: 2, event: 'session_parent', parentId: 'root' }),
      event({ ts: Date.parse('2025-04-02T01:00:00Z'), event: 'token_usage', usageId: 'step', model: null,
        tokens: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } }),
    ])
    app = buildServer({ dataRoot })
    expect((await app.inject('/api/sessions')).json()).toMatchObject([{ id: 'child', parentId: 'root', startedAt: 2, lastEventAt: 10 }])
    expect((await app.inject('/api/token-usage?from=2025-04-02&to=2025-04-02')).json().totals.total).toBe(5)
  })

  it('counts post-activation usage in old sessions, deduplicating per project and replaying from disk', async () => {
    const usage = (date: string, id: string, input: number, total?: number, model: string | null = 'provider/model') => event({ ts: Date.parse(date), event: 'token_usage', usageId: id,
      model, tokens: { input, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1, total } })
    const a = seedProject('Alpha', 'alpha', 'shared', [start(1, ''),
      usage('2025-04-01T23:59:59Z', 'outside', 100), usage('2025-04-02T00:00:00Z', 'step-1', 10),
      usage('2025-04-02T00:00:01Z', 'step-1', 10), usage('2025-04-03T23:59:59Z', 'step-2', 20, 30)])
    const b = seedProject('Beta', 'beta', 'shared', [start(1, ''), usage('2025-04-02T01:00:00Z', 'step-1', 30, undefined, null), usage('2025-04-02T01:00:01Z', 'step-1', 30)])
    const url = '/api/token-usage?from=2025-04-02&to=2025-04-04'
    app = buildServer({ dataRoot })
    const response = await app.inject(url)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      totals: { input: 60, output: 15, cacheRead: 9, cacheWrite: 6, reasoning: 3, total: 92, requests: 3 },
      modelTotals: [{ model: 'provider/model', total: 92, requests: 3 }],
      daily: [
        { date: '2025-04-02', input: 40, output: 10, cacheRead: 6, cacheWrite: 4, reasoning: 2, total: 62, requests: 2 },
        { date: '2025-04-03', input: 20, output: 5, total: 30, requests: 1 },
        { date: '2025-04-04', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, total: 0, requests: 0 },
      ],
      sessions: [
        { id: 'shared', projectId: a.id, input: 30, output: 10, total: 51 },
        { id: 'shared', projectId: b.id, input: 30, output: 5, total: 41 },
      ],
    })
    await app.close()
    app = buildServer({ dataRoot })
    const filtered = (await app.inject(`${url}&projectId=${b.id}&cli=claude-code&model=provider%2Fmodel`)).json()
    expect(filtered.totals.total).toBe(41)
    expect(filtered.daily[0]).toMatchObject({ input: 30, output: 5, requests: 1 })
    expect(filtered.sessions).toMatchObject([{ id: 'shared', projectId: b.id, input: 30, output: 5 }])
    expect((await app.inject(`${url}&cli=opencode`)).json().totals.requests).toBe(0)
    expect((await app.inject('/api/token-usage?from=2025-02-30&to=2025-04-03')).statusCode).toBe(400)
  })

  it('takes only Claude request usage from OTLP, and treats repeated batches as one request', async () => {
    const project = seedProject('Alpha', 'alpha', 'claude-1', [start(1, '')])
    const fields = { 'event.name': 'api_request', 'session.id': 'claude-1', 'event.timestamp': '2025-04-02T00:03:00Z',
      model: 'claude-test', request_id: 'req_1', input_tokens: 10, output_tokens: 5,
      cache_read_tokens: 3, cache_creation_tokens: 2, prompt: 'private payload' }
    const record = { attributes: Object.entries(fields).map(([key, value]) => ({ key,
      value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
    })) }
    const payload = { resourceLogs: [{ scopeLogs: [{ scope: { name: 'com.anthropic.claude_code.events' }, logRecords: [record,
      { attributes: record.attributes.map(attr => attr.key === 'event.name' ? { ...attr, value: { stringValue: 'user_prompt' } } : attr) }] }] }] }
    app = buildServer({ dataRoot })
    for (let i = 0; i < 2; i++) {
      const result = await app.inject({ method: 'POST', url: '/api/token-usage/otlp/v1/logs', payload })
      expect(result.statusCode).toBe(200)
    }
    const usage = (await app.inject('/api/token-usage?from=2025-04-02&to=2025-04-02')).json()
    expect(usage.totals).toMatchObject({ total: 20, requests: 1 })
    expect(usage.sessions[0]).toMatchObject({ id: 'claude-1', projectId: project.id })
    expect(readFileSync(join(project.sessions, 'claude-1.jsonl'), 'utf8')).not.toContain('private payload')
  })
  it('counts explicit skill calls once per session and filters by project and CLI', async () => {
    const ts = Date.now()
    const today = new Date(ts).toISOString().slice(0, 10)
    const call = event({ ts, event: 'tool_start', tool: 'Skill', skill: 'review', callId: 'call-1' })
    const a = seedProject('Alpha', 'alpha', 'shared', [start(ts, 'alpha'), call, call,
      event({ ts, event: 'tool_done', tool: 'Skill', callId: 'call-1' }), event({ ts, event: 'tool_start', tool: 'Skill' }),
      event({ ts: ts - 10 * 86_400_000, event: 'tool_start', tool: 'Skill', skill: 'older' })])
    seedProject('Beta', 'beta', 'shared', [event({ ts, event: 'session_start', cli: 'opencode', pipeline: '' }),
      event({ ts, event: 'tool_start', tool: 'skill', skill: 'review', callId: 'call-1' })])
    app = buildServer({ dataRoot })
    const all = await app.inject('/api/skill-usage')
    expect(all.json().skills).toEqual([{ name: 'review', calls: 2, confirmedLoads: 1, daily: { [today]: 2 }, sessions: expect.arrayContaining([
      expect.objectContaining({ id: 'shared', projectName: 'Alpha', calls: 1 }), expect.objectContaining({ id: 'shared', projectName: 'Beta', calls: 1 }),
    ]) }])
    const filtered = await app.inject(`/api/skill-usage?days=30&projectId=${a.id}&cli=claude-code`)
    expect(filtered.json().skills.map((item: { name: string; calls: number }) => [item.name, item.calls])).toEqual([['older', 1], ['review', 1]])
    expect(filtered.json().skills.map((item: { daily: Record<string, number> }) => item.daily)).toEqual([
      { [new Date(ts - 10 * 86_400_000).toISOString().slice(0, 10)]: 1 }, { [today]: 1 },
    ])
    expect((await app.inject('/api/skill-usage?cli=opencode')).json().skills[0].calls).toBe(1)
  })

  it('confirms OpenCode loads only from explicit completions matched within the same session', async () => {
    const ts = Date.now()
    const startSession = event({ ts, event: 'session_start', cli: 'opencode', pipeline: '' })
    const call = (callId: string) => event({ ts, event: 'tool_start', tool: 'skill', skill: 'review', callId })
    const complete = (callId: string) => event({ ts, event: 'tool_done', tool: 'skill', callId, status: 'completed' })
    seedProject('Alpha', 'alpha', 'open-1', [startSession, call('ok'), complete('ok'), complete('ok'), call('unverified'),
      event({ ts, event: 'tool_done', tool: 'skill', callId: 'unverified' }), complete('orphan')])
    seedProject('Beta', 'beta', 'open-1', [startSession, call('ok')])
    seedProject('Gamma', 'gamma', 'open-2', [startSession, call('orphan')])
    app = buildServer({ dataRoot })
    const response = await app.inject('/api/skill-usage?cli=opencode')
    expect(response.json().skills).toEqual([expect.objectContaining({ name: 'review', calls: 4, confirmedLoads: 1 })])
  })

  it('aggregates all projects with identity, derived status and lastEventAt without activate', async () => {
    const a = seedProject('Alpha', 'alpha', 'shared', [
      start(1, 'alpha-flow'),
      event({ ts: 2, event: 'node_start', node: 'plan' }),
    ])
    const b = seedProject('Beta', 'beta', 'shared', [
      start(3, 'beta-flow'),
      event({ ts: 4, event: 'gate_wait', node: 'review' }),
    ])
    app = buildServer({ dataRoot })

    const projects = await app.inject({ method: 'GET', url: '/api/projects' })
    expect(projects.json().map((project: { id: string }) => project.id).sort()).toEqual([a.id, b.id].sort())
    const sessions = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(sessions.statusCode).toBe(200)
    expect(sessions.json()).toEqual([
      {
        id: 'shared', projectId: b.id, projectName: 'Beta', projectRoot: b.root, pipeline: 'beta-flow', cli: 'claude-code',
        startedAt: 3, nodeStates: { review: 'blocked' }, status: 'blocked', lastEventAt: 4,
      },
      {
        id: 'shared', projectId: a.id, projectName: 'Alpha', projectRoot: a.root, pipeline: 'alpha-flow', cli: 'claude-code',
        startedAt: 1, nodeStates: { plan: 'running' }, status: 'running', lastEventAt: 2,
      },
    ])

    const ambiguous = await app.inject({ method: 'GET', url: '/api/sessions/shared' })
    expect(ambiguous.statusCode).toBe(400)
    const detail = await app.inject({ method: 'GET', url: `/api/sessions/shared?projectId=${a.id}` })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().events).toHaveLength(2)
    expect(detail.json().pipeline).toBe('alpha-flow')
  })

  it('discovers projects created after startup and receives their events through the projects-root watcher', { timeout: 15_000 }, async () => {
    app = buildServer({ dataRoot })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as AddressInfo).port
    const stream = await openListStream(port)
    await stream.waitFor(1)
    expect(stream.frames[0]).toEqual([])

    const late = seedProject('Late Project', 'late', 'late-session', [start(8, 'late-flow')])
    await poll(async () => stream.frames.length, (count) => count > 1)
    const discovered = stream.frames.at(-1)
    expect(discovered).toContainEqual(expect.objectContaining({
      id: 'late-session', projectId: late.id, projectName: 'Late Project', status: 'running', lastEventAt: 8,
    }))

    appendFileSync(join(late.sessions, 'late-session.jsonl'), event({ ts: 9, event: 'node_start', node: 'review' }) + '\n')
    await poll(
      async () => stream.frames.at(-1),
      (frame) => frame?.some((session) => (session as { lastEventAt?: number }).lastEventAt === 9) === true,
    )
  })

  it('paginates events with an opaque offset cursor while preserving the legacy full detail', async () => {
    const project = seedProject('Alpha', 'alpha', 'paged', [
      start(1, 'alpha'),
      event({ ts: 2, event: 'node_start', node: 'a' }),
      event({ ts: 3, event: 'node_done', node: 'a' }),
    ])
    app = buildServer({ dataRoot })

    const first = await app.inject({ method: 'GET', url: `/api/sessions/paged/events?projectId=${project.id}&limit=2` })
    expect(first.statusCode).toBe(200)
    expect(first.json().events.map((item: { ts: number }) => item.ts)).toEqual([1, 2])
    expect(first.json().nextCursor).toBe('2')
    const second = await app.inject({
      method: 'GET',
      url: `/api/sessions/paged/events?projectId=${project.id}&cursor=${first.json().nextCursor}&limit=2`,
    })
    expect(second.json().events.map((item: { ts: number }) => item.ts)).toEqual([3])
    expect(second.json().nextCursor).toBeNull()
    const full = await app.inject({ method: 'GET', url: `/api/sessions/paged?projectId=${project.id}` })
    expect(full.json().events).toHaveLength(3)
    const bad = await app.inject({ method: 'GET', url: `/api/sessions/paged/events?projectId=${project.id}&cursor=nope` })
    expect(bad.statusCode).toBe(400)
  })

  it('pauses and resumes through REST with atomic project.json updates', async () => {
    const project = seedProject('Alpha', 'alpha', 's', [start(1, 'alpha')])
    app = buildServer({ dataRoot })
    const file = join(project.directory, 'project.json')

    const paused = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/pause` })
    expect(paused.statusCode).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8')).paused).toBe(true)
    const resumed = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/resume` })
    expect(resumed.statusCode).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8')).paused).toBe(false)
    const patched = await app.inject({ method: 'PATCH', url: `/api/projects/${project.id}`, payload: { paused: true } })
    expect(patched.statusCode).toBe(200)
    expect(patched.json()).toMatchObject({ id: project.id, root: project.root, paused: true })
  })
})

describe('adapter capabilities endpoint', () => {
  it('exposes the registry snapshot with target, display name and edge conditions', async () => {
    app = buildServer({ dataRoot })
    const res = await app.inject({ method: 'GET', url: '/api/capabilities' })
    expect(res.statusCode).toBe(200)
    const caps = res.json() as { target: string; displayName: string; nodeTypes: string[]; edgeConditions: string[]; observe: boolean }[]
    // 两个 adapter 全部透传，缺省值不崩
    expect(caps.map(c => c.target).sort()).toEqual(['claude-code', 'opencode'])
    for (const cap of caps) {
      expect(cap.displayName.length).toBeGreaterThan(0)
      expect(cap.nodeTypes).toContain('agent')
      expect(cap.edgeConditions).toEqual(expect.arrayContaining(['always', 'on-success', 'on-failure']))
      expect(cap.observe).toBe(true)
    }
  })
})

describe('central project manifests and global skill library', () => {
  it('scopes same-name manifests by project and never falls back to legacy YAML', async () => {
    const a = seedProject('Alpha', 'shared', 'a', [start(1, 'shared')])
    const b = seedProject('Beta', 'shared', 'b', [start(2, 'shared')])
    const manifestA = seedManifest(a.root, 'shared', 'Alpha definition')
    const manifestB = seedManifest(b.root, 'shared', 'Beta definition')
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })

    expect((await app.inject('/api/pipelines')).json()).toEqual([])
    expect((await app.inject('/api/pipelines/shared')).statusCode).toBe(400)
    for (const [project, manifest] of [[a, manifestA], [b, manifestB]] as const) {
      const query = `?projectId=${project.id}`
      expect((await app.inject(`/api/pipelines${query}`)).json()).toEqual([
        expect.objectContaining({ name: 'shared', valid: true, manifestHash: manifest.manifestHash }),
      ])
      expect((await app.inject(`/api/pipelines/shared${query}`)).json().manifest).toEqual(manifest)
    }
    writeFileSync(join(b.root, 'pipelines/generated/shared.manifest.json'), '{broken')
    expect((await app.inject(`/api/pipelines/shared?projectId=${b.id}`)).statusCode).toBe(422)
    expect((await app.inject(`/api/pipelines/shared?projectId=${a.id}`)).json().manifest).toEqual(manifestA)
    expect((await app.inject('/api/legacy-pipelines')).json()).toEqual([])
  })

  it('imports project-local skills into the library and deploys them to user-level CLI directories', async () => {
    const root = join(dataRoot, 'workspaces', 'Skillful')
    const id = projectIdForRoot(root)
    mkdirSync(join(root, 'skills', 'my-skill'), { recursive: true })
    writeFileSync(join(root, 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: imported\n---\nbody\n')
    mkdirSync(join(dataRoot, 'projects', id), { recursive: true })
    writeFileSync(join(dataRoot, 'projects', id, 'project.json'), JSON.stringify({
      id, name: 'Skillful', root, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', cli: 'claude-code',
    }))
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })

    const list = await app.inject({ method: 'GET', url: '/api/skills' })
    const names = list.json().map((skill: { name: string; source: string }) => skill.name)
    expect(names).toContain('my-skill')
    // 内容预览（去 frontmatter、压平空白）供表格「内容」列与搜索命中
    const imported = list.json().find((skill: { name: string }) => skill.name === 'my-skill')
    expect(imported.preview).toBe('body')

    const deploy = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(deploy.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/my-skill/SKILL.md'))).toBe(true)
    expect(existsSync(join(deployRoot, '.claude/skills/my-skill/SKILL.md'))).toBe(true)
  })

  it('maps project manifest artifacts to user-level paths and excludes bind-managed observer files', async () => {
    const a = seedProject('Alpha', 'alpha', 'a', [start(1, 'alpha')])
    const b = seedProject('Beta', 'alpha', 'b', [start(2, 'alpha')])
    seedManifest(a.root, 'alpha')
    seedManifest(b.root, 'alpha')
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })
    const diff = await app.inject({ method: 'POST', url: `/api/pipelines/alpha/diff?projectId=${a.id}` })
    expect(diff.statusCode).toBe(200)
    const plans = diff.json().plans as Array<{ target: string; files: Array<{ path: string }> }>
    const opencodePaths = planPaths(plans, 'opencode')
    expect(opencodePaths.length).toBeGreaterThan(0)
    for (const path of opencodePaths) expect(path.startsWith('.config/opencode/')).toBe(true)
    expect(opencodePaths).toContain('.config/opencode/agent/review.md')
    const claudePaths = planPaths(plans, 'claude-code')
    expect(claudePaths).toContain('.claude/agents/review.md')
    const paths = [...opencodePaths, ...claudePaths]
    // 托管观察产物被剔除（bind --global 独家管理）
    expect(paths.some((path) => path.includes('plugins/caesarflow.ts'))).toBe(false)
    expect(paths.some((path) => path.startsWith('.claude/settings.json') || path.startsWith('.claude/hooks/'))).toBe(false)

    const payload = { confirm: true, fingerprint: diff.json().fingerprint }
    const wrongProject = await app.inject({ method: 'POST', url: `/api/pipelines/alpha/deploy?projectId=${b.id}`, payload })
    expect(wrongProject.statusCode).toBe(409)
    expect(existsSync(deployRoot)).toBe(false)
    const deploy = await app.inject({ method: 'POST', url: `/api/pipelines/alpha/deploy?projectId=${a.id}`, payload })
    expect(deploy.statusCode).toBe(200)
    // 计划里的每个文件都真实落在 deployRoot 下
    for (const path of paths) expect(existsSync(join(deployRoot, path))).toBe(true)
    expect(existsSync(join(a.root, '.claude'))).toBe(false)
  })

  it('exposes existing global YAML only through the read-only migration API', async () => {
    seedProject('Alpha', 'alpha', 'a', [start(1, 'alpha')])
    const file = join(dataRoot, 'pipelines/alpha.cf.yaml')
    const originalYaml = pipelineYaml('alpha') + '\n# original global content\n'
    mkdirSync(join(dataRoot, 'pipelines'))
    writeFileSync(file, originalYaml)
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })
    expect((await app.inject('/api/pipelines/alpha')).statusCode).toBe(404)
    expect((await app.inject('/api/legacy-pipelines')).json()).toEqual([
      expect.objectContaining({ name: 'alpha', valid: true }),
    ])
    const original = await app.inject('/api/legacy-pipelines/alpha')
    expect(original.json()).toEqual({
      yaml: originalYaml,
      name: 'alpha',
      revision: createHash('sha256').update(originalYaml).digest('hex'),
    })

    for (const url of ['/api/pipelines/alpha', '/api/legacy-pipelines/alpha']) {
      expect((await app.inject({ method: 'PUT', url, payload: { yaml: 'replacement' } })).statusCode).toBe(404)
      expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404)
    }
    expect(readFileSync(file, 'utf8')).toBe(originalYaml)
  })

  it('tombstones deleted skills so project copies do not resurrect them', async () => {
    const root = join(dataRoot, 'workspaces', 'Tombstoned')
    const id = projectIdForRoot(root)
    mkdirSync(join(root, 'skills', 'my-skill'), { recursive: true })
    writeFileSync(join(root, 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: x\n---\nbody\n')
    mkdirSync(join(dataRoot, 'projects', id), { recursive: true })
    writeFileSync(join(dataRoot, 'projects', id, 'project.json'), JSON.stringify({
      id, name: 'Tombstoned', root, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', cli: 'claude-code',
    }))
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })
    await app.inject({ method: 'GET', url: '/api/skills' })
    const skillDeleted = await app.inject({ method: 'DELETE', url: '/api/skills/my-skill' })
    expect(skillDeleted.statusCode).toBe(204)

    // 删除后再列表：项目旧副本在，但导入被墓碑拦住
    const skills = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(skills.json().map((s: { name: string }) => s.name)).not.toContain('my-skill')

    // 同名重建（POST）撤销墓碑：条目恢复且不再被项目副本干扰
    const recreated = await app.inject({ method: 'POST', url: '/api/skills', payload: { name: 'my-skill', body: '---\nname: my-skill\ndescription: recreated\n---\nnew body\n' } })
    expect(recreated.statusCode).toBe(201)
    const skillsAfter = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(skillsAfter.json().map((s: { name: string }) => s.name)).toContain('my-skill')
    expect(readFileSync(join(dataRoot, 'skills/my-skill/SKILL.md'), 'utf8')).toContain('recreated')
  })

  it('toggles skill enabled state via PATCH and reflects it in the list', async () => {
    mkdirSync(join(dataRoot, 'skills', 'toggle-me'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/toggle-me/SKILL.md'), '---\nname: toggle-me\ndescription: togglable\n---\nbody\n')
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })

    // 缺省启用；禁用 → 列表 enabled:false；启用 → true
    const bad = await app.inject({ method: 'PATCH', url: '/api/skills/toggle-me', payload: { enabled: 'yes' } })
    expect(bad.statusCode).toBe(400)
    const unknown = await app.inject({ method: 'PATCH', url: '/api/skills/nope', payload: { enabled: false } })
    expect(unknown.statusCode).toBe(404)

    const disabled = await app.inject({ method: 'PATCH', url: '/api/skills/toggle-me', payload: { enabled: false } })
    expect(disabled.statusCode).toBe(200)
    expect(disabled.json()).toEqual({ ok: true, name: 'toggle-me', enabled: false })
    const listAfterDisable = await app.inject({ method: 'GET', url: '/api/skills' })
    const entry = listAfterDisable.json().find((s: { name: string }) => s.name === 'toggle-me')
    expect(entry.enabled).toBe(false)

    // 内置技能允许切换（仅状态位）
    const builtin = await app.inject({ method: 'PATCH', url: '/api/skills/git-workflow', payload: { enabled: false } })
    expect(builtin.statusCode).toBe(200)
    const builtinList = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(builtinList.json().find((s: { name: string }) => s.name === 'git-workflow').enabled).toBe(false)

    const enabled = await app.inject({ method: 'PATCH', url: '/api/skills/toggle-me', payload: { enabled: true } })
    expect(enabled.json().enabled).toBe(true)
  })

  it('skips disabled skills on deploy and removes their already-deployed artifacts (converge)', async () => {
    mkdirSync(join(dataRoot, 'skills', 'retired'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/retired/SKILL.md'), '---\nname: retired\ndescription: will be disabled\n---\nbody\n')
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })

    // 首次部署：retired 落盘到两个 target
    const first = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(first.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/retired/SKILL.md'))).toBe(true)
    expect(existsSync(join(deployRoot, '.claude/skills/retired/SKILL.md'))).toBe(true)

    // 禁用后再部署：不参与编译（无写入）+ 已落盘产物被回收（removed 逐 target 列出）
    await app.inject({ method: 'PATCH', url: '/api/skills/retired', payload: { enabled: false } })
    const second = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(second.statusCode).toBe(200)
    expect(second.json().results).toEqual([])
    expect(second.json().unchanged).toBe(true)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/retired'))).toBe(false)
    expect(existsSync(join(deployRoot, '.claude/skills/retired'))).toBe(false)
    const removed = second.json().removed as Array<{ target: string; skills: string[] }>
    expect(removed.map((r) => r.target)).toEqual(['opencode', 'claude-code'])
    expect(removed.map((r) => r.skills)).toEqual([['retired'], ['retired']])

    // 重新启用再部署：产物恢复
    await app.inject({ method: 'PATCH', url: '/api/skills/retired', payload: { enabled: true } })
    const third = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(third.json().unchanged).toBeUndefined()
    expect(existsSync(join(deployRoot, '.config/opencode/skills/retired/SKILL.md'))).toBe(true)
  })

  it('reclaims deleted-skill artifacts on deploy too (tombstones converge like disabled)', async () => {
    mkdirSync(join(dataRoot, 'skills', 'gone'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/gone/SKILL.md'), '---\nname: gone\ndescription: will be deleted\n---\nbody\n')
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })

    // 首次部署：gone 落盘两个 target
    const first = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(first.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/gone/SKILL.md'))).toBe(true)

    // 删除后部署：库中已无源（墓碑在案）→ 残留产物一并回收
    const del = await app.inject({ method: 'DELETE', url: '/api/skills/gone' })
    expect(del.statusCode).toBe(204)
    const second = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(second.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/gone'))).toBe(false)
    expect(existsSync(join(deployRoot, '.claude/skills/gone'))).toBe(false)
    const removed = second.json().removed as Array<{ target: string; skills: string[] }>
    expect(removed.map((r) => r.target)).toEqual(['opencode', 'claude-code'])
    expect(removed.map((r) => r.skills)).toEqual([['gone'], ['gone']])

    // 再次部署：干净收敛（removed 为空、unchanged；removed 空时省略字段）
    const again = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(again.json().unchanged).toBe(true)
    expect(again.json().removed ?? []).toEqual([])

    // 同名重建：墓碑撤销 → 重新参与编译，产物恢复
    const recreated = await app.inject({ method: 'POST', url: '/api/skills', payload: { name: 'gone', body: '---\nname: gone\ndescription: back\n---\nbody\n' } })
    expect(recreated.statusCode).toBe(201)
    const third = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(third.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/gone/SKILL.md'))).toBe(true)
    expect(third.json().removed ?? []).toEqual([])
  })

  it('deploys a single skill via /api/skills/:name/deploy without touching other skills', async () => {
    mkdirSync(join(dataRoot, 'skills', 'solo'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/solo/SKILL.md'), '---\nname: solo\ndescription: solo skill\n---\nsolo body\n')
    mkdirSync(join(dataRoot, 'skills', ' bystander'.trim()), { recursive: true })
    writeFileSync(join(dataRoot, `skills/${' bystander'.trim()}/SKILL.md`), '---\nname: bystander\ndescription: bystander\n---\nbody\n')
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })

    // 未知技能 404 / 内置技能 400
    const unknown = await app.inject({ method: 'POST', url: '/api/skills/nope/deploy', payload: {} })
    expect(unknown.statusCode).toBe(404)
    const builtin = await app.inject({ method: 'POST', url: '/api/skills/git-workflow/deploy', payload: {} })
    expect(builtin.statusCode).toBe(400)
    expect(builtin.json().error).toContain('not deployable')

    // 单技能部署：只写 solo 的产物，bystander 不落盘
    const deployed = await app.inject({ method: 'POST', url: '/api/skills/solo/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(deployed.statusCode).toBe(200)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/solo/SKILL.md'))).toBe(true)
    expect(existsSync(join(deployRoot, '.claude/skills/solo/SKILL.md'))).toBe(true)
    expect(existsSync(join(deployRoot, '.config/opencode/skills/bystander'))).toBe(false)
    expect(existsSync(join(deployRoot, '.claude/skills/bystander'))).toBe(false)

    // 幂等：重跑 unchanged
    const again = await app.inject({ method: 'POST', url: '/api/skills/solo/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(again.json().unchanged).toBe(true)

    // 禁用技能显式拒绝（启停与部署语义互斥）
    await app.inject({ method: 'PATCH', url: '/api/skills/solo', payload: { enabled: false } })
    const disabled = await app.inject({ method: 'POST', url: '/api/skills/solo/deploy', payload: {} })
    expect(disabled.statusCode).toBe(400)
    expect(disabled.json().error).toContain('disabled')
  })

  it('deploys an explicit selection without writing or cleaning up other skills', async () => {
    for (const name of ['first', 'second', 'other', 'retired']) {
      mkdirSync(join(dataRoot, 'skills', name), { recursive: true })
      writeFileSync(join(dataRoot, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\nbody\n`)
    }
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })
    const path = (name: string) => join(deployRoot, '.claude/skills', name, 'SKILL.md')
    await app.inject({ method: 'POST', url: '/api/skills/retired/deploy', payload: { targets: ['claude-code'] } })
    await app.inject({ method: 'PATCH', url: '/api/skills/retired', payload: { enabled: false } })
    const deploy = (skills: string[]) => app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['claude-code'], skills } })
    expect((await deploy([])).statusCode).toBe(400)
    expect((await deploy(['first', 'retired'])).statusCode).toBe(400)
    expect((await deploy(['first', 'missing'])).statusCode).toBe(404)
    expect(existsSync(path('first'))).toBe(false)
    expect((await deploy(['first', 'second', 'first'])).statusCode).toBe(200)
    expect(existsSync(path('first'))).toBe(true)
    expect(existsSync(path('second'))).toBe(true)
    expect(existsSync(path('other'))).toBe(false)
    expect(existsSync(path('retired'))).toBe(true)
    expect((await deploy(['first', 'second'])).json().unchanged).toBe(true)
  })

  it('recreating a disabled skill re-enables it', async () => {
    mkdirSync(join(dataRoot, 'skills', 'reborn'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/reborn/SKILL.md'), '---\nname: reborn\ndescription: v1\n---\nbody\n')
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })
    await app.inject({ method: 'PATCH', url: '/api/skills/reborn', payload: { enabled: false } })
    const list1 = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(list1.json().find((s: { name: string }) => s.name === 'reborn').enabled).toBe(false)

    // 删除后同名重建 → 墓碑与禁用状态一并撤销，恢复启用
    await app.inject({ method: 'DELETE', url: '/api/skills/reborn' })
    const created = await app.inject({ method: 'POST', url: '/api/skills', payload: { name: 'reborn', body: '---\nname: reborn\ndescription: v2\n---\nbody\n' } })
    expect(created.statusCode).toBe(201)
    const list2 = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(list2.json().find((s: { name: string }) => s.name === 'reborn').enabled).toBe(true)
  })

  it('ignores per-skill legacy policy and rejects row-level changes', async () => {
    mkdirSync(join(dataRoot, 'skills', 'intense'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/intense/SKILL.md'), '---\nname: intense\ndescription: intense\n---\nbody\n')
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })

    const file = join(dataRoot, 'library.intensity.json')
    const legacy = JSON.stringify({ default: 'normal', skills: { intense: 'strict' } })
    writeFileSync(file, legacy)
    const list = await app.inject('/api/skills')
    expect(list.json().find((s: { name: string }) => s.name === 'intense')).not.toHaveProperty('intensity')
    expect((await app.inject('/api/bootstrap')).json()).toEqual({ default: 'normal' })
    const row = await app.inject({ method: 'PATCH', url: '/api/skills/intense', payload: { intensity: 'strict' } })
    expect(row.statusCode).toBe(400)
    expect(readFileSync(file, 'utf8')).toBe(legacy)
    const global = await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'strict' } })
    expect(global.statusCode).toBe(200)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2, intensity: 'strict' })
  })

  it('manages the global bootstrap default via /api/bootstrap', async () => {
    app = buildServer({ dataRoot, deployRoot: join(dataRoot, 'deploy-home') })

    const initial = await app.inject({ method: 'GET', url: '/api/bootstrap' })
    expect(initial.json()).toEqual({ default: 'normal' })
    const bad = await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'weird' } })
    expect(bad.statusCode).toBe(400)
    const off = await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'off' } })
    expect(off.json()).toEqual({ ok: true, default: 'off' })
    const after = await app.inject({ method: 'GET', url: '/api/bootstrap' })
    expect(after.json()).toEqual({ default: 'off' })
  })

  it('upgrades an installed legacy Claude hook before saving off', async () => {
    const home = join(dataRoot, 'deploy-home')
    const script = join(dataRoot, 'runtime', 'bootstrap.mjs')
    mkdirSync(join(dataRoot, 'runtime'))
    mkdirSync(join(home, '.claude', 'skills', 'local-test'), { recursive: true })
    writeFileSync(join(home, '.claude', 'skills', 'local-test', 'SKILL.md'), '# Local test')
    writeFileSync(script, '// caesarflow:bootstrap\nconsole.log("legacy injection")\n')
    const settings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: process.execPath,
      args: [script, '--caesarflow:bootstrap'],
    }] }] } })
    const settingsFile = join(home, '.claude', 'settings.json')
    writeFileSync(settingsFile, settings)
    app = buildServer({ dataRoot, deployRoot: home })
    const response = await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'off' } })
    expect(response.statusCode).toBe(200)
    const output = execFileSync(process.execPath, [script], { encoding: 'utf8', env: {
      ...process.env, HOME: home, USERPROFILE: home, CAESARFLOW_HOME: dataRoot,
    } })
    expect(output).toBe('')
    expect(readFileSync(settingsFile, 'utf8')).toBe(settings)
  })

  it('deploy routes keep the opencode AGENTS.md bootstrap block in sync', async () => {
    mkdirSync(join(dataRoot, 'skills', 'sample-update'), { recursive: true })
    writeFileSync(join(dataRoot, 'skills/sample-update/SKILL.md'), '---\nname: sample-update\ndescription: sample update flow\n---\nbody\n')
    const deployRoot = join(dataRoot, 'deploy-home')
    app = buildServer({ dataRoot, deployRoot })
    const agents = join(deployRoot, '.config/opencode/AGENTS.md')

    // bind 语义之外的首次部署也应初始化托管段（含部署技能）
    const deployed = await app.inject({ method: 'POST', url: '/api/skills/sample-update/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(deployed.statusCode).toBe(200)
    expect(readFileSync(agents, 'utf8')).toContain('- sample-update: sample update flow')

    // 强度 strict → MUST 措辞出现在托管段
    await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'strict' } })
    expect(readFileSync(agents, 'utf8')).toContain('MUST invoke')

    const state = async () => (await app!.inject('/api/skills')).json().find((s: { name: string }) => s.name === 'sample-update')
    expect((await state()).deployment).toEqual(expect.arrayContaining([
      { target: 'claude-code', artifact: 'current', injection: 'channel-unavailable' },
      { target: 'opencode', artifact: 'current', injection: 'configured' },
    ]))
    writeFileSync(agents, 'User instructions\n\n' + readFileSync(agents, 'utf8').replace('MUST invoke', 'stale policy'))
    expect((await state()).deployment).toContainEqual({ target: 'opencode', artifact: 'current', injection: 'stale' })
    const repaired = await app.inject({ method: 'POST', url: '/api/skills/sample-update/deploy', payload: { targets: ['opencode'] } })
    expect(repaired.json().unchanged).toBe(true)
    expect(readFileSync(agents, 'utf8')).toMatch(/^User instructions/)
    expect((await state()).deployment).toContainEqual({ target: 'opencode', artifact: 'current', injection: 'configured' })

    // 默认档 off → 列表抑制（占位文案）
    await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'off' } })
    const off = readFileSync(agents, 'utf8')
    expect(off).not.toContain('- sample-update:')
    expect(off).toContain('disabled or no skills are deployed yet')

    // 禁用 + 整库部署（回收产物）→ 托管段不再列出该技能
    await app.inject({ method: 'PATCH', url: '/api/bootstrap', payload: { default: 'normal' } })
    await app.inject({ method: 'PATCH', url: '/api/skills/sample-update', payload: { enabled: false } })
    const bulk = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode', 'claude-code'] } })
    expect(bulk.json().unchanged).toBe(true)
    expect(readFileSync(agents, 'utf8')).not.toContain('- sample-update:')
  })

  it('imports skills from GitHub via the injected fetchFn (discover enriches conflicts; import writes and revives)', async () => {
    const fetchFn = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/owner/repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1') {
        return new Response(JSON.stringify({
          tree: [
            { path: 'skills/new-one/SKILL.md', type: 'blob' },
            { path: 'skills/git-workflow/SKILL.md', type: 'blob' },
          ],
        }), { status: 200 })
      }
      if (url === 'https://raw.githubusercontent.com/owner/repo/main/skills/new-one/SKILL.md') {
        return new Response('---\nname: new-one\ndescription: imported from github\n---\nbody\n', { status: 200 })
      }
      if (url === 'https://raw.githubusercontent.com/owner/repo/main/skills/git-workflow/SKILL.md') {
        return new Response('---\nname: git-workflow\ndescription: shadows builtin\n---\nbody\n', { status: 200 })
      }
      throw new Error(`no route for ${url}`)
    }) as typeof fetch
    app = buildServer({ dataRoot, fetchFn })

    // discover：conflict/valid 标注（git-workflow 与内置同名 → builtin）
    const discover = await app.inject({ method: 'POST', url: '/api/skills/import/discover', payload: { repo: 'owner/repo' } })
    expect(discover.statusCode).toBe(200)
    const discovered = discover.json()
    expect(discovered.repo).toEqual({ owner: 'owner', repo: 'repo' })
    expect(discovered.ref).toBe('main')
    expect(discovered.skills).toEqual([
      { name: 'new-one', path: 'skills/new-one/SKILL.md', description: 'imported from github', conflict: null, valid: true },
      { name: 'git-workflow', path: 'skills/git-workflow/SKILL.md', description: 'shadows builtin', conflict: 'builtin', valid: true },
    ])

    // 非法 repo 字段 400；非法名字段 400（guardSkillName）
    const badRepo = await app.inject({ method: 'POST', url: '/api/skills/import/discover', payload: { repo: 'https://gitlab.com/a/b' } })
    expect(badRepo.statusCode).toBe(400)
    const badName = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['../evil'] } })
    expect(badName.statusCode).toBe(400)

    // import：new-one 落盘 + 列表可见；git-workflow 跳过（builtin）
    const imported = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['new-one', 'git-workflow'] } })
    expect(imported.statusCode).toBe(200)
    expect(imported.json()).toEqual({ imported: ['new-one'], skipped: [{ name: 'git-workflow', reason: 'builtin' }], warnings: [], ref: 'main' })
    expect(readFileSync(join(dataRoot, 'skills/new-one/SKILL.md'), 'utf8')).toContain('imported from github')
    const list = await app.inject({ method: 'GET', url: '/api/skills' })
    expect(list.json().map((s: { name: string }) => s.name)).toContain('new-one')

    // 本地同名冲突：无 overwrite 跳过；overwrite=true 覆盖
    const again = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['new-one'] } })
    expect(again.json()).toEqual({ imported: [], skipped: [{ name: 'new-one', reason: 'exists' }], warnings: [], ref: 'main' })
    const overwritten = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['new-one'], overwrite: true } })
    expect(overwritten.json().imported).toEqual(['new-one'])

    // 墓碑复活：删除（墓碑）→ 导入同名 → 复活且启用
    await app.inject({ method: 'DELETE', url: '/api/skills/new-one' })
    expect(readFileSync(join(dataRoot, 'library.tombstones.json'), 'utf8')).toContain('new-one')
    const revive = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['new-one'] } })
    expect(revive.json().imported).toEqual(['new-one'])
    // 墓碑清空即删文件（untombstone 的既有纪律）
    expect(existsSync(join(dataRoot, 'library.tombstones.json'))).toBe(false)
  })

  it('surfaces GitHub errors through the import routes with status semantics', async () => {
    const fetchFn = (async (): Promise<Response> => new Response('{"message":"Not Found"}', { status: 404 })) as typeof fetch
    app = buildServer({ dataRoot, fetchFn })
    const discover = await app.inject({ method: 'POST', url: '/api/skills/import/discover', payload: { repo: 'owner/missing' } })
    expect(discover.statusCode).toBe(404)
    expect(discover.json().error).toContain('not found')
    const imported = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/missing', skills: ['x'] } })
    expect(imported.statusCode).toBe(404)
  })
})

describe('skill category + origin metadata (library.skills-meta.json)', () => {
  const seedLibrarySkill = (name: string, description: string): void => {
    mkdirSync(join(dataRoot, 'skills', name), { recursive: true })
    writeFileSync(join(dataRoot, `skills/${name}/SKILL.md`), `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`)
  }

  it('PATCH category sets/trims/clears and GET /api/skills enriches items with category/origin', async () => {
    seedLibrarySkill('alpha', 'alpha skill')
    app = buildServer({ dataRoot })

    // 本地技能打标：回执 + 落盘（library.skills-meta.json）
    const set = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: { category: 'testing' } })
    expect(set.statusCode).toBe(200)
    expect(set.json()).toEqual({ ok: true, name: 'alpha', category: 'testing' })
    expect(JSON.parse(readFileSync(join(dataRoot, 'library.skills-meta.json'), 'utf8')).categories).toEqual({ alpha: 'testing' })

    // 内置技能也可打标（仅元数据位，同启停语义）
    const builtin = await app.inject({ method: 'PATCH', url: '/api/skills/git-workflow', payload: { category: 'git' } })
    expect(builtin.json().category).toBe('git')

    // 列表 enrich：已标注的条目携带 category，未标注的省键（无 origin 键）
    const list = await app.inject({ method: 'GET', url: '/api/skills' })
    const items = list.json() as Array<{ name: string; category?: string; origin?: unknown }>
    expect(items.find((s) => s.name === 'alpha')).toMatchObject({ name: 'alpha', category: 'testing' })
    expect(items.find((s) => s.name === 'alpha')).not.toHaveProperty('origin')
    expect(items.find((s) => s.name === 'git-workflow')).toMatchObject({ name: 'git-workflow', category: 'git' })

    // trim：两侧空白剥除后落盘
    const trimmed = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: { category: ' git-flow ' } })
    expect(trimmed.json().category).toBe('git-flow')

    // null 清除：条目删除，其余保留
    const cleared = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: { category: null } })
    expect(cleared.json().category).toBeNull()
    expect(JSON.parse(readFileSync(join(dataRoot, 'library.skills-meta.json'), 'utf8')).categories).toEqual({ 'git-workflow': 'git' })
  })

  it('rejects invalid category payloads (wrong type / over-length / empty body / unknown name)', async () => {
    seedLibrarySkill('alpha', 'alpha skill')
    app = buildServer({ dataRoot })
    const wrongType = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: { category: 42 } })
    expect(wrongType.statusCode).toBe(400)
    const tooLong = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: { category: 'x'.repeat(33) } })
    expect(tooLong.statusCode).toBe(400)
    const emptyBody = await app.inject({ method: 'PATCH', url: '/api/skills/alpha', payload: {} })
    expect(emptyBody.statusCode).toBe(400)
    const unknown = await app.inject({ method: 'PATCH', url: '/api/skills/nope', payload: { category: 'x' } })
    expect(unknown.statusCode).toBe(404)
  })

  it('import records origin (refresh on overwrite); manual create clears stale origin but keeps category; delete clears both', async () => {
    // 盘面预置：同名技能带 stale 手动来源 + 分类 → 覆盖导入应刷新 origin、保留 category
    seedLibrarySkill('new-one', 'stale manual')
    writeFileSync(join(dataRoot, 'library.skills-meta.json'), JSON.stringify({
      categories: { 'new-one': 'testing' },
      origins: { 'new-one': { owner: 'old', repo: 'stale', ref: 'main', path: 'old/SKILL.md', importedAt: '2020-01-01T00:00:00.000Z' } },
    }, null, 2) + '\n')
    const fetchFn = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url === 'https://api.github.com/repos/owner/repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1') {
        return new Response(JSON.stringify({ tree: [{ path: 'skills/new-one/SKILL.md', type: 'blob' }] }), { status: 200 })
      }
      if (url === 'https://raw.githubusercontent.com/owner/repo/main/skills/new-one/SKILL.md') {
        return new Response('---\nname: new-one\ndescription: imported from github\n---\nbody\n', { status: 200 })
      }
      throw new Error(`no route for ${url}`)
    }) as typeof fetch
    app = buildServer({ dataRoot, fetchFn })

    // 覆盖导入：origin 刷新为本次出处（owner/repo/ref/path + importedAt 时间戳）
    const imported = await app.inject({ method: 'POST', url: '/api/skills/import', payload: { repo: 'owner/repo', skills: ['new-one'], overwrite: true } })
    expect(imported.json().imported).toEqual(['new-one'])
    const meta = JSON.parse(readFileSync(join(dataRoot, 'library.skills-meta.json'), 'utf8'))
    expect(meta.origins['new-one']).toMatchObject({ owner: 'owner', repo: 'repo', ref: 'main', path: 'skills/new-one/SKILL.md' })
    expect(meta.origins['new-one'].importedAt).not.toBe('2020-01-01T00:00:00.000Z')
    expect(meta.categories['new-one']).toBe('testing')

    // 列表携带 origin——「手动 / 导入」来源筛选的判别依据
    const list = await app.inject({ method: 'GET', url: '/api/skills' })
    const item = (list.json() as Array<{ name: string; origin?: { owner: string; repo: string } }>).find((s) => s.name === 'new-one')
    expect(item).toMatchObject({ name: 'new-one', origin: { owner: 'owner', repo: 'repo' } })

    // 删除：元数据条目随墓碑一并清除（双表皆空 → 整文件移除）
    await app.inject({ method: 'DELETE', url: '/api/skills/new-one' })
    expect(existsSync(join(dataRoot, 'library.skills-meta.json'))).toBe(false)

    // 手动重建：先放置 stale 盘面（origin + category）——POST 创建后 origin
    // 清除、category 保留（用户策展的归类不随重建丢失）
    writeFileSync(join(dataRoot, 'library.skills-meta.json'), JSON.stringify({
      categories: { 'new-one': 'testing' },
      origins: { 'new-one': { owner: 'old', repo: 'stale', ref: 'main', path: 'old/SKILL.md', importedAt: '2020-01-01T00:00:00.000Z' } },
    }, null, 2) + '\n')
    await app.inject({ method: 'POST', url: '/api/skills', payload: { name: 'new-one', body: '---\nname: new-one\ndescription: recreated\n---\nbody\n' } })
    const afterCreate = JSON.parse(readFileSync(join(dataRoot, 'library.skills-meta.json'), 'utf8'))
    expect(afterCreate.origins).toEqual({})
    expect(afterCreate.categories).toEqual({ 'new-one': 'testing' })
  })
})

/** 取某个 target 的计划文件路径列表（测试辅助）。 */
function planPaths(plans: Array<{ target: string; files: Array<{ path: string }> }>, target: string): string[] {
  return plans.find((plan) => plan.target === target)?.files.map((file) => file.path) ?? []
}
