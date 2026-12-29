import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { compilePipelineManifest, loadPipeline } from '@recastflow/core'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildServer } from '../src/server.js'

let base: string
let root: string
let other: string
let app: ReturnType<typeof buildServer>

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'rf-pipeline-templates-'))
  root = join(base, 'first')
  other = join(base, 'second')
  mkdirSync(root)
  mkdirSync(other)
  app = buildServer({ projectRoot: root, projects: [other] })
})

afterEach(async () => {
  await app.close()
  rmSync(base, { force: true, recursive: true })
})

function apply(projectId?: string, name = 'bugfix') {
  const query = projectId === undefined ? '' : `?projectId=${encodeURIComponent(projectId)}`
  return app.inject({ method: 'POST', url: `/api/pipeline-templates/${name}/apply${query}`, payload: { confirm: true } })
}

it('previews a shipped definition without writing project files', async () => {
  const response = await app.inject('/api/pipeline-templates/bugfix')
  expect(response.statusCode).toBe(200)
  expect(response.json()).toMatchObject({ name: 'bugfix', nodes: [{ id: 'reproduce' }, { id: 'fix' }, { id: 'verify' }, { id: 'review' }] })
  expect((await app.inject('/api/pipeline-templates/constructor')).statusCode).toBe(404)
  expect(existsSync(join(root, 'pipelines'))).toBe(false)
})

it('compiles only the chosen template into the explicit project without deploying CLI files', async () => {
  mkdirSync(join(other, 'pipelines'))
  writeFileSync(join(other, 'pipelines', 'custom.pipeline.ts'), 'throw new Error("must not run")')
  expect((await apply()).statusCode).toBe(400)
  expect((await apply('missing')).statusCode).toBe(404)
  expect((await app.inject({ method: 'POST', url: '/api/pipeline-templates/bugfix/apply?projectId=second', payload: {} })).statusCode).toBe(400)
  const result = await apply(basename(other))
  expect(result.statusCode).toBe(201)
  expect(result.json()).toEqual({ name: 'bugfix', projectId: basename(other) })
  const source = loadPipeline(readFileSync(join(other, 'pipelines', 'bugfix.cf.yaml'), 'utf8'))
  expect(source.ok).toBe(true)
  if (!source.ok) throw new Error(source.error)
  const detail = await app.inject(`/api/pipelines/bugfix?projectId=${basename(other)}`)
  expect(detail.json().manifest).toEqual(compilePipelineManifest(source.pipeline))
  expect(existsSync(join(root, 'pipelines'))).toBe(false)
  expect(existsSync(join(other, '.claude'))).toBe(false)
  expect(existsSync(join(other, '.opencode'))).toBe(false)
})

it.each(['bugfix.cf.yaml', 'bugfix.pipeline.ts', 'generated/bugfix.manifest.json'])('preserves an existing %s and creates no counterpart', async filename => {
  mkdirSync(join(root, 'pipelines', 'generated'), { recursive: true })
  const file = join(root, 'pipelines', filename)
  writeFileSync(file, 'owner content')
  const response = await apply('first')
  expect(response.statusCode).toBe(409)
  expect(readFileSync(file, 'utf8')).toBe('owner content')
  const counterpart = filename.endsWith('.manifest.json') ? 'bugfix.cf.yaml' : 'generated/bugfix.manifest.json'
  expect(existsSync(join(root, 'pipelines', counterpart))).toBe(false)
})

it('rejects a linked pipeline directory without writing through it', async () => {
  symlinkSync(other, join(root, 'pipelines'), process.platform === 'win32' ? 'junction' : 'dir')
  expect((await apply('first')).statusCode).toBe(409)
  expect(existsSync(join(other, 'bugfix.cf.yaml'))).toBe(false)
})

it('rejects an existing YAML source with the same declared name under a different filename', async () => {
  const dir = join(root, 'pipelines')
  mkdirSync(dir)
  const file = join(dir, 'review.cf.yaml')
  const original = 'apiVersion: caesarflow/v1\nname: bugfix\ntargets: [opencode]\nnodes: [{id: check, type: command, command: echo ok}]\n'
  writeFileSync(file, original)
  expect((await apply('first')).statusCode).toBe(409)
  expect(readFileSync(file, 'utf8')).toBe(original)
  expect(existsSync(join(dir, 'bugfix.cf.yaml'))).toBe(false)
  expect(existsSync(join(dir, 'generated'))).toBe(false)
})

it('keeps global history roots outside a preview write boundary out of the apply picker and endpoint', async () => {
  const dataRoot = join(base, 'data')
  const sandbox = join(base, 'sandbox')
  const allowed = join(sandbox, 'allowed')
  mkdirSync(allowed, { recursive: true })
  for (const [id, projectRoot] of [['allowed', allowed], ['outside', other], ['missing', join(sandbox, 'missing')]] as const) {
    const dir = join(dataRoot, 'projects', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ id, root: projectRoot, name: id, cli: 'opencode', createdAt: 0, updatedAt: 0 }))
  }
  const central = buildServer({ dataRoot, pipelineTemplateWriteRoot: sandbox })
  try {
    expect((await central.inject('/api/projects')).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'allowed', templateWritable: true }),
      expect.objectContaining({ id: 'outside', templateWritable: false }),
      expect.objectContaining({ id: 'missing', templateWritable: false }),
    ]))
    const request = (id: string) => central.inject({ method: 'POST', url: `/api/pipeline-templates/bugfix/apply?projectId=${id}`, payload: { confirm: true } })
    expect((await request('outside')).statusCode).toBe(403)
    expect((await request('missing')).statusCode).toBe(409)
    expect((await request('allowed')).statusCode).toBe(201)
    expect(existsSync(join(other, 'pipelines'))).toBe(false)
    expect(existsSync(join(allowed, 'pipelines', 'generated', 'bugfix.manifest.json'))).toBe(true)
  } finally {
    await central.close()
  }
})
