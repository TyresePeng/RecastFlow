import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { definePipeline } from '../src/authoring.js'
import {
  compilePipelineManifest,
  formatPipelineManifest,
  loadPipelineManifest,
} from '../src/manifest.js'
import { canonicalJson } from '../src/ir.js'
import type { Pipeline } from '../src/schema.js'

const pipeline: Pipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'release-flow',
  description: 'Preserve this source declaration',
  targets: ['claude-code'],
  inputs: [{ name: 'branch', description: 'Release branch', default: 'main' }],
  nodes: [
    { id: 'prepare', type: 'agent', instructions: 'Prepare ${input.branch}' },
    { id: 'publish', type: 'command', command: 'pnpm publish' },
  ],
  edges: [['prepare', 'publish']],
}

type MutableManifest = Record<string, unknown> & {
  pipeline: Pipeline
  ir: Record<string, unknown>
  manifestHash: string
}

function rewriteManifest(mutate: (value: MutableManifest) => void): string {
  const value = JSON.parse(formatPipelineManifest(compilePipelineManifest(pipeline)))
  mutate(value)
  return JSON.stringify(value)
}

describe('pipeline manifest contract', () => {
  it('definePipeline returns the same object reference', () => {
    expect(definePipeline(pipeline)).toBe(pipeline)
  })

  it('compiles source declarations, normalized IR defaults, and semantic hashes', () => {
    const manifest = compilePipelineManifest(pipeline)
    expect(Object.keys(manifest)).toEqual(['manifestVersion', 'pipeline', 'ir', 'manifestHash'])
    expect(manifest.manifestVersion).toBe('recastflow.pipeline/v1')
    expect(manifest.pipeline).toEqual(pipeline)
    expect(manifest.pipeline.description).toBe('Preserve this source declaration')
    expect(manifest.ir.inputs).toEqual([
      { name: 'branch', type: 'string', required: false, default: 'main', description: 'Release branch' },
    ])
    expect(manifest.ir.maxParallel).toBe(1)
    expect(manifest.ir.top.nodes[0]).toMatchObject({
      deps: [],
      verify: [],
      outputs: [],
      retry: { max: 0, on: 'always', backoffMs: 0 },
      continueOnError: false,
    })
    const { irHash: _irHash, ...irBody } = manifest.ir
    expect(manifest.ir.irHash).toBe(createHash('sha256').update(canonicalJson(irBody)).digest('hex'))
    const { manifestHash: _manifestHash, ...manifestBody } = manifest
    expect(manifest.manifestHash).toBe(createHash('sha256').update(canonicalJson(manifestBody)).digest('hex'))
  })

  it('rejects schema-invalid pipeline values during compilation', () => {
    expect(() => compilePipelineManifest({ ...pipeline, name: 'INVALID' } as Pipeline))
      .toThrow('pipeline schema validation failed: name:')
  })

  it('rejects graph-invalid pipeline values during compilation', () => {
    const cyclic = {
      ...pipeline,
      edges: [...pipeline.edges, ['publish', 'prepare']],
    } as Pipeline
    expect(() => compilePipelineManifest(cyclic)).toThrow('pipeline graph validation failed: [CYCLE]')
  })

  it('stores the schema-validated pipeline value', () => {
    const withoutEdges = { ...pipeline } as Partial<Pipeline>
    delete withoutEdges.edges
    const manifest = compilePipelineManifest(withoutEdges as Pipeline)
    expect(manifest.pipeline.edges).toEqual([])
    expect(manifest.pipeline).not.toBe(withoutEdges)
  })

  it('compiles and formats byte-identically with one final newline', () => {
    const first = formatPipelineManifest(compilePipelineManifest(pipeline))
    const second = formatPipelineManifest(compilePipelineManifest(structuredClone(pipeline)))
    expect(first).toBe(second)
    expect(first.endsWith('\n')).toBe(true)
    expect(first.endsWith('\n\n')).toBe(false)
    expect(first).toBe(`${JSON.stringify(JSON.parse(first), null, 2)}\n`)
    expect(Object.keys(JSON.parse(first))).toEqual(['ir', 'manifestHash', 'manifestVersion', 'pipeline'])
  })

  it('loads a formatted manifest', () => {
    const expected = compilePipelineManifest(pipeline)
    expect(loadPipelineManifest(formatPipelineManifest(expected))).toEqual({ ok: true, manifest: expected })
  })

  it('rejects unknown top-level keys', () => {
    const result = loadPipelineManifest(rewriteManifest(value => { value.extra = true }))
    expect(result).toEqual({ ok: false, error: 'manifest validation failed: unknown key "extra"' })
  })

  it('rejects a mutated pipeline while retaining hashes', () => {
    const result = loadPipelineManifest(rewriteManifest(value => { value.pipeline.description = 'tampered' }))
    expect(result).toEqual({ ok: false, error: 'manifest validation failed: invalid manifestHash' })
  })

  it('rejects removing defaulted top-level edges while retaining hashes', () => {
    const singleNode = { ...pipeline, nodes: [pipeline.nodes[0]], edges: [] }
    const value = JSON.parse(formatPipelineManifest(compilePipelineManifest(singleNode)))
    delete value.pipeline.edges
    expect(loadPipelineManifest(JSON.stringify(value))).toEqual({
      ok: false,
      error: 'manifest validation failed: pipeline is not canonical',
    })
  })

  it('rejects removing defaulted group edges while retaining hashes', () => {
    const grouped: Pipeline = {
      ...pipeline,
      nodes: [{ id: 'iterate', type: 'foreach', over: 'items', body: 'one-item' }],
      inputs: [{ name: 'items', type: 'list', required: true }],
      edges: [],
      groups: [{ id: 'one-item', nodes: [{ id: 'process', type: 'agent' }], edges: [] }],
    }
    const value = JSON.parse(formatPipelineManifest(compilePipelineManifest(grouped)))
    delete value.pipeline.groups[0].edges
    expect(loadPipelineManifest(JSON.stringify(value))).toEqual({
      ok: false,
      error: 'manifest validation failed: pipeline is not canonical',
    })
  })

  it('rejects mutated serialized IR while retaining hashes', () => {
    const result = loadPipelineManifest(rewriteManifest(value => { value.ir.maxParallel = 2 }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('serialized IR does not match pipeline')
  })

  it('rejects only a mutated IR hash', () => {
    const result = loadPipelineManifest(rewriteManifest(value => { value.ir.irHash = '0'.repeat(64) }))
    expect(result).toEqual({ ok: false, error: 'manifest validation failed: invalid irHash' })
  })

  it('rejects only a mutated manifest hash', () => {
    const result = loadPipelineManifest(rewriteManifest(value => { value.manifestHash = '0'.repeat(64) }))
    expect(result).toEqual({ ok: false, error: 'manifest validation failed: invalid manifestHash' })
  })

  it('returns concise errors without throwing for invalid JSON and graph-invalid pipelines', () => {
    expect(loadPipelineManifest('{nope')).toEqual({ ok: false, error: 'manifest JSON parse error' })

    const cyclic = rewriteManifest(value => {
      value.pipeline.edges.push(['publish', 'prepare'])
    })
    const result = loadPipelineManifest(cyclic)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('[CYCLE]')
  })
})
