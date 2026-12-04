import { describe, expect, it } from 'vitest'
import { normalizeEdge, pipelineSchema, TARGETS } from '../src/schema.js'

const validPipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'feature-dev',
  targets: ['claude-code'],
  nodes: [
    { id: 'spec-writer', type: 'agent', template: 'spec-writer' },
    { id: 'human-review', type: 'gate', mode: 'human' },
  ],
  edges: [['spec-writer', 'human-review']],
}

// DSL schema 单测：合法形态被接受 + 每条拒绝规则（apiVersion/命名/空集/
// strict 未知键/gate·command 必填/边元组形状）逐一验证
describe('pipelineSchema', () => {
  it('accepts a valid pipeline', () => {
    const r = pipelineSchema.safeParse(validPipeline)
    expect(r.success).toBe(true)
  })

  it('rejects wrong apiVersion', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, apiVersion: 'v2' })
    expect(r.success).toBe(false)
  })

  it('rejects empty targets', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, targets: [] })
    expect(r.success).toBe(false)
  })

  it('rejects unknown target', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, targets: ['codex'] })
    expect(r.success).toBe(false)
  })

  it('rejects invalid node id (uppercase/leading digit)', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      nodes: [{ id: '1Spec', type: 'agent' }],
    })
    expect(r.success).toBe(false)
  })

  it('rejects empty nodes', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, nodes: [] })
    expect(r.success).toBe(false)
  })

  it('gate node without mode fails refinement', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      nodes: [{ id: 'gate1', type: 'gate' }],
    })
    expect(r.success).toBe(false)
  })

  it('command node without command field fails refinement', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      nodes: [{ id: 'cmd1', type: 'command' }],
    })
    expect(r.success).toBe(false)
  })

  // 回归防护：strict 模式下键拼写错误必须报错，而非被静默忽略后
  // 产生"看起来合法实则不生效"的配置
  it('rejects a node with typo\'d key templte (strict mode)', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      nodes: [{ id: 'spec-writer', type: 'agent', templte: 'spec-writer' }],
    })
    expect(r.success).toBe(false)
  })

  it('rejects a pipeline with unknown top-level key foo', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, foo: 'bar' })
    expect(r.success).toBe(false)
  })

  // edges 可省略并默认 []——支撑单节点 pipeline 的合法形态
  it('defaults edges to [] when omitted', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, edges: undefined })
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.data.edges).toEqual([])
    }
  })

  // 元组形状约束：长度必须恰为 2（单元素/三元素均拒绝）
  it('rejects malformed edge tuples', () => {
    const badEdges: unknown[][] = [['a'], ['a', 'b', 'c'], ['a', 'b']]
    for (const edges of badEdges) {
      const r = pipelineSchema.safeParse({ ...validPipeline, edges })
      expect(r.success, `edges: ${JSON.stringify(edges)}`).toBe(false)
    }
  })

  it('accepts legacy and object edges without migrating their DSL shape', () => {
    const edges = [
      ['spec-writer', 'human-review'],
      { from: 'spec-writer', to: 'human-review' },
      { from: 'spec-writer', to: 'human-review', when: 'always', label: 'next' },
      { from: 'spec-writer', to: 'human-review', when: 'on-success' },
      { from: 'spec-writer', to: 'human-review', when: 'on-failure', label: 'repair' },
    ]
    const r = pipelineSchema.safeParse({ ...validPipeline, edges })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.edges).toEqual(edges)
  })

  it('normalizes legacy and omitted-when edges to always without changing source data', () => {
    const legacy = ['a', 'b'] as [string, string]
    const objectWithoutWhen = { from: 'a', to: 'b', label: 'next' }
    expect(normalizeEdge(legacy)).toEqual({ from: 'a', to: 'b', when: 'always' })
    expect(normalizeEdge(objectWithoutWhen)).toEqual({ from: 'a', to: 'b', when: 'always', label: 'next' })
    expect(legacy).toEqual(['a', 'b'])
    expect(objectWithoutWhen).toEqual({ from: 'a', to: 'b', label: 'next' })
  })

  it('rejects an invalid edge condition', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      edges: [{ from: 'spec-writer', to: 'human-review', when: 'sometimes' }],
    })
    expect(r.success).toBe(false)
  })

  it('rejects unknown keys and non-string labels on object edges', () => {
    for (const edge of [
      { from: 'spec-writer', to: 'human-review', condition: 'on-success' },
      { from: 'spec-writer', to: 'human-review', label: 42 },
    ]) {
      expect(pipelineSchema.safeParse({ ...validPipeline, edges: [edge] }).success).toBe(false)
    }
  })

  it('rejects invalid pipeline name', () => {
    const r = pipelineSchema.safeParse({ ...validPipeline, name: 'Bad_Name' })
    expect(r.success).toBe(false)
  })

  it('accepts a valid command node', () => {
    const r = pipelineSchema.safeParse({
      ...validPipeline,
      nodes: [{ id: 'commit', type: 'command', command: 'git commit -m "x"' }],
    })
    expect(r.success).toBe(true)
  })

  it('exposes TARGETS constant', () => {
    expect(TARGETS).toEqual(['claude-code', 'opencode'])
  })
})
