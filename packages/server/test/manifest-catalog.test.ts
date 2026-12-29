import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'
import { expect, it } from 'vitest'
import { buildServer } from '../src/server.js'

it('serves generated project manifests without reading TypeScript or accepting source writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-catalog-'))
  const server = buildServer({ projectRoot: root })
  try {
    const directory = join(root, 'pipelines', 'generated')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(root, 'pipelines', 'uncompiled.pipeline.ts'), `throw new Error('must not load')`)
    const manifest = compilePipelineManifest({
      apiVersion: 'caesarflow/v1', name: 'example', targets: ['claude-code'],
      nodes: [{ id: 'check', type: 'command', command: 'node --version' }], edges: [],
    })
    writeFileSync(join(directory, 'example.manifest.json'), formatPipelineManifest(manifest))
    writeFileSync(join(directory, 'renamed.manifest.json'), formatPipelineManifest(manifest))
    const listing = await server.inject('/api/pipelines')
    expect(listing.json()).toEqual([
      expect.objectContaining({ name: 'example', valid: true, manifestHash: manifest.manifestHash }),
      expect.objectContaining({ name: 'renamed', valid: false }),
    ])
    const detail = await server.inject('/api/pipelines/example')
    expect(detail.json()).toMatchObject({ name: 'example', manifest: { manifestHash: manifest.manifestHash } })
    expect((await server.inject('/api/pipelines/renamed')).statusCode).toBe(422)
    expect((await server.inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'draft' } })).statusCode).toBe(404)
    expect((await server.inject({ method: 'PUT', url: '/api/pipelines/example', payload: { yaml: 'invalid' } })).statusCode).toBe(404)
    expect((await server.inject({ method: 'DELETE', url: '/api/pipelines/example' })).statusCode).toBe(404)
    expect(existsSync(join(root, 'pipelines', 'draft.cf.yaml'))).toBe(false)
  } finally {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('runs a project-owned command, persists approval, and keeps the original graph after source changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-run-api-'))
  const app = buildServer({ projectRoot: root })
  try {
    const directory = join(root, 'pipelines', 'generated')
    mkdirSync(directory, { recursive: true })
    const manifest = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
      nodes: [{ id: 'check', type: 'command', command: 'node --version' }, { id: 'review', type: 'gate', mode: 'human' },
        { id: 'final-review', type: 'gate', mode: 'human' }], edges: [['check', 'review'], ['review', 'final-review']] })
    const file = join(directory, 'demo.manifest.json')
    writeFileSync(file, formatPipelineManifest(manifest))
    const url = '/api/pipelines/demo/runs'
    expect((await app.inject({ method: 'POST', url, payload: { manifestHash: 'stale' } })).statusCode).toBe(409)
    const result = await app.inject({ method: 'POST', url, payload: { manifestHash: manifest.manifestHash } })
    expect(result.statusCode).toBe(201)
    const id: string = result.json().id
    const detail = `/api/runs/${id}`
    await expect.poll(async () => (await app.inject(detail)).json().status, { timeout: 5000 }).toBe('waiting_approval')
    rmSync(file)
    const approve = (taskId: string) => app.inject({ method: 'POST', url: `${detail}/approval`, payload: { approved: true, taskId } })
    expect((await approve('review')).json()).toMatchObject({ status: 'waiting_approval' })
    expect((await approve('review')).statusCode).toBe(409)
    const approval = await approve('final-review')
    expect(approval.json()).toMatchObject({ status: 'succeeded', manifest: { manifestHash: manifest.manifestHash },
      tasks: [{ id: 'check', status: 'succeeded' }, { id: 'review', status: 'succeeded' }, { id: 'final-review', status: 'succeeded' }] })
    expect((await app.inject(`${detail}/events`)).json()).toContainEqual(expect.objectContaining({ kind: 'stdout' }))
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not expose the retired run demo endpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-demo-api-'))
  const app = buildServer({ projectRoot: root })
  try {
    expect((await app.inject({ method: 'POST', url: '/api/demo/runs' })).statusCode).toBe(404)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})
