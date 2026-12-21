import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildServer } from '../src/server.js'

let root: string
let generated: string
let server: FastifyInstance

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rf-pipelines-api-'))
  generated = join(root, 'pipelines', 'generated')
  mkdirSync(generated, { recursive: true })
  for (const name of ['feature-dev', 'branching-example']) {
    const file = `${name}.manifest.json`
    copyFileSync(new URL(`../../../pipelines/generated/${file}`, import.meta.url), join(generated, file))
  }
  server = buildServer({ projectRoot: root })
})

afterEach(async () => {
  await server.close()
  rmSync(root, { recursive: true, force: true })
})

const post = (action: 'diff' | 'deploy', payload = {}, name = 'feature-dev') =>
  server.inject({ method: 'POST', url: `/api/pipelines/${name}/${action}`, payload })

function seed(definition: unknown) {
  const manifest = compilePipelineManifest(definition)
  writeFileSync(join(generated, `${manifest.pipeline.name}.manifest.json`), formatPipelineManifest(manifest))
  return manifest
}

describe('project pipeline catalog', () => {
  it('lists generated files in name order and ignores same-suffix directories', async () => {
    mkdirSync(join(generated, 'directory.manifest.json'))
    writeFileSync(join(generated, 'broken.manifest.json'), 'invalid JSON')
    const result = await server.inject('/api/pipelines')
    expect(result.statusCode).toBe(200)
    expect(result.json()).toEqual([
      expect.objectContaining({ name: 'branching-example', valid: true }),
      expect.objectContaining({ name: 'broken', valid: false, error: expect.any(String) }),
      expect.objectContaining({ name: 'feature-dev', valid: true, nodes: 4, targets: ['claude-code', 'opencode'] }),
    ])
    expect(result.json()[2]).not.toHaveProperty('manifest')
    const manifest = JSON.parse(readFileSync(join(generated, 'feature-dev.manifest.json'), 'utf8'))
    expect((await server.inject('/api/pipelines/feature-dev')).json().manifest).toEqual(manifest)
  })

  it('reports a missing directory as an empty catalog and missing details as 404', async () => {
    rmSync(generated, { recursive: true })
    expect((await server.inject('/api/pipelines')).json()).toEqual([])
    expect((await server.inject('/api/pipelines/feature-dev')).statusCode).toBe(404)
  })

  it('rejects invalid logical names and offers no draft validation endpoint', async () => {
    expect((await server.inject('/api/pipelines/Feature_Dev')).statusCode).toBe(400)
    expect((await server.inject({ method: 'POST', url: '/api/pipelines/feature-dev/validate', payload: { yaml: 'draft' } })).statusCode).toBe(404)
  })
})

describe('manifest deployment', () => {
  it('previews each target without writing the planned files', async () => {
    const res = await post('diff')
    expect(res.statusCode).toBe(200)
    const { plans, fingerprint } = res.json()
    expect(plans.map((plan) => plan.target)).toEqual(['claude-code', 'opencode'])
    expect(fingerprint).toEqual(expect.any(String))
    for (const plan of plans) {
      expect(Object.keys(plan).sort()).toEqual(['counts', 'diffs', 'files', 'target'])
      expect(plan.files.length).toBeGreaterThan(0)
      expect(plan.diffs).toHaveLength(plan.files.length)
    }
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.opencode'))).toBe(false)
  })

  it('rejects targets outside the manifest target set', async () => {
    const res = await post('diff', { targets: ['not-a-target'] })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toContain('not in pipeline targets')
  })

  it('preserves graph warnings in deployment previews', async () => {
    seed({
      apiVersion: 'caesarflow/v1', name: 'orphan', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }, { id: 'b', type: 'agent', template: 'planner' }],
    })
    const res = await post('diff', {}, 'orphan')
    expect(res.statusCode).toBe(200)
    expect(res.json().warnings).toEqual([
      expect.objectContaining({ code: 'ORPHAN_NODE' }), expect.objectContaining({ code: 'ORPHAN_NODE' }),
    ])
  })

  it('invalidates confirmation when the compiled manifest changes after preview', async () => {
    const preview = await post('diff')
    const file = join(generated, 'feature-dev.manifest.json')
    const { pipeline } = JSON.parse(readFileSync(file, 'utf8'))
    seed({ ...pipeline, description: 'Changed in project code' })
    const deploy = await post('deploy', { confirm: true, fingerprint: preview.json().fingerprint })
    expect(deploy.statusCode).toBe(409)
    expect(existsSync(join(root, '.claude'))).toBe(false)
  })

  it('writes only after a matching confirmation and reports unchanged on a fresh repeat', async () => {
    expect((await post('deploy', { confirm: false })).statusCode).toBe(400)
    expect((await post('deploy', { confirm: true })).statusCode).toBe(409)
    expect(existsSync(join(root, '.claude'))).toBe(false)

    const preview = await post('diff')
    const payload = { confirm: true, fingerprint: preview.json().fingerprint }
    const result = await post('deploy', payload)
    expect(result.statusCode).toBe(200)
    expect(result.json().results).toEqual([
      expect.objectContaining({ target: 'claude-code', written: expect.any(Number) }),
      expect.objectContaining({ target: 'opencode', written: expect.any(Number) }),
    ])
    expect(existsSync(join(root, '.claude/agents/specify.md'))).toBe(true)
    expect((await post('deploy', payload)).statusCode).toBe(409)
    const next = await post('diff')
    expect((await post('deploy', { confirm: true, fingerprint: next.json().fingerprint })).json())
      .toEqual({ results: [], unchanged: true, warnings: [] })
  })
})

it('returns builtin template metadata without inserting templates in the project catalog', async () => {
  const res = await server.inject('/api/templates')
  expect(res.statusCode).toBe(200)
  expect(res.json().pipelines.map((p: { name: string }) => p.name).sort()).toEqual(['bugfix', 'feature-dev', 'refactor', 'role-pack'])
  expect(res.json().agents.length).toBeGreaterThanOrEqual(13)
  expect(res.json().skills.map((s: { name: string }) => s.name)).toContain('git-workflow')
  expect((await server.inject('/api/pipelines/role-pack')).statusCode).toBe(404)
})

it('serves an SPA fallback only for non-API paths when the Web build is present', async () => {
  expect((await server.inject('/')).json()).toEqual({ error: 'web ui not built' })
  expect((await server.inject('/api/unknown')).json()).toEqual({ error: 'not found' })
  const dist = join(root, 'web-dist')
  mkdirSync(dist)
  writeFileSync(join(dist, 'index.html'), '<html>recastflow ui</html>')
  const served = buildServer({ projectRoot: root, webDist: dist })
  try {
    for (const url of ['/', '/some/spa/route']) {
      const result = await served.inject(url)
      expect(result.statusCode).toBe(200)
      expect(result.body).toContain('recastflow ui')
    }
    expect((await served.inject('/api/unknown')).statusCode).toBe(404)
  } finally {
    await served.close()
  }
})
