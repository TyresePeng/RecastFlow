import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, compilePipelineIR } from '../src/ir.js'
import type { Pipeline } from '../src/schema.js'

const pipeline: Pipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'runtime-plan',
  targets: ['claude-code'],
  maxParallel: 4,
  inputs: [{ name: 'services', type: 'list', required: true }, { name: 'branch', default: 'main' }],
  env: [{ name: 'GH_HOST', required: true }],
  verify: ['echo ok'],
  nodes: [
    { id: 'checkout', type: 'command', command: 'git checkout ${input.branch}', outputs: [{ name: 'sha' }] },
    { id: 'deploy', type: 'foreach', over: 'services', as: 'service', maxParallel: 2, body: 'deploy-one' },
    { id: 'upgrade', type: 'loop', max: 3, until: { node: 'compile', verify: 'pass' }, body: 'upgrade-one' },
  ],
  edges: [['checkout', 'deploy'], ['deploy', 'upgrade']],
  groups: [
    { id: 'deploy-one', nodes: [{ id: 'build', type: 'agent', instructions: 'Build it', retry: { max: 2 } }] },
    { id: 'upgrade-one', nodes: [{ id: 'compile', type: 'command', command: 'pnpm build', verify: ['pnpm test'] }] },
  ],
}

describe('PipelineIR', () => {
  it('normalizes defaults, dependencies and all executor specs', () => {
    const ir = compilePipelineIR(pipeline)
    expect(ir.inputs).toEqual([
      { name: 'services', type: 'list', required: true },
      { name: 'branch', type: 'string', required: false, default: 'main' },
    ])
    expect(ir.env).toEqual([{ name: 'GH_HOST', required: true }])
    expect(ir.maxParallel).toBe(4)
    expect(ir.top.nodes.map(node => [node.id, node.executor, node.deps])).toEqual([
      ['checkout', 'command', []],
      ['deploy', 'foreach', ['checkout']],
      ['upgrade', 'loop', ['deploy']],
    ])
    expect(ir.top.nodes[0]).toMatchObject({ outputs: ['sha'], retry: { max: 0, on: 'always', backoffMs: 0 } })
    expect(ir.top.nodes[1]?.spec).toEqual({ over: 'services', as: 'service', maxParallel: 2, body: 'deploy-one' })
    expect(ir.top.nodes[2]?.spec).toEqual({ max: 3, until: { node: 'compile', verify: 'pass' }, body: 'upgrade-one' })
    expect(ir.scopes['deploy-one']?.nodes[0]).toMatchObject({
      id: 'build', executor: 'agent', spec: { instructions: 'Build it' }, retry: { max: 2, on: 'always', backoffMs: 0 },
    })
    expect(ir.scopes['upgrade-one']?.nodes[0]?.verify).toEqual(['pnpm test'])
  })

  it('uses deterministic canonical JSON and sha256 without hashing irHash', () => {
    expect(canonicalJson({ z: 1, a: { y: 2, x: 3 }, list: [{ b: 2, a: 1 }] }))
      .toBe('{"a":{"x":3,"y":2},"list":[{"a":1,"b":2}],"z":1}')
    expect(canonicalJson({ ab: 1, 'a-b': 2 })).toBe('{"a-b":2,"ab":1}')
    const first = compilePipelineIR(pipeline)
    const second = compilePipelineIR(structuredClone(pipeline))
    expect(first.irHash).toBe(second.irHash)
    expect(first.irHash).toMatch(/^[a-f0-9]{64}$/)
    const { irHash: _hash, ...body } = first
    expect(first.irHash).toBe(createHash('sha256').update(canonicalJson(body)).digest('hex'))
    expect(compilePipelineIR({ ...pipeline, maxParallel: 5 }).irHash).not.toBe(first.irHash)
  })

  it('pins the normalized control-flow IR shape', () => {
    const { irHash: _hash, ...ir } = compilePipelineIR(pipeline)
    expect(ir).toMatchSnapshot()
  })
})
