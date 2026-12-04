import { describe, expect, it } from 'vitest'
import { topoOrder, validateGraph } from '../src/validate.js'
import type { Pipeline } from '../src/schema.js'

function build(overrides: Partial<Pipeline>): Pipeline {
  return {
    apiVersion: 'caesarflow/v1',
    name: 'test',
    targets: ['claude-code'],
    nodes: [
      { id: 'a', type: 'agent', template: 't-a' },
      { id: 'b', type: 'agent', template: 't-b' },
    ],
    edges: [['a', 'b']],
    ...overrides,
  } as Pipeline
}

// 纯图校验器的规则级单测：每条规则（重复 id/边引用/环/孤儿）独立用例，
// 外加规则间交互（未知节点不参与环检测）与豁免（单节点图不报孤儿）
describe('validateGraph', () => {
  it('clean graph returns no issues', () => {
    expect(validateGraph(build({}))).toEqual([])
  })

  it('detects duplicate node ids as error', () => {
    const issues = validateGraph(
      build({ nodes: [
        { id: 'a', type: 'agent' }, { id: 'a', type: 'agent' },
      ] } as never),
    )
    expect(issues.some(i => i.code === 'DUPLICATE_ID' && i.level === 'error')).toBe(true)
  })

  it('detects edge referencing unknown node as error', () => {
    const issues = validateGraph(build({ edges: [['a', 'ghost']] }))
    expect(issues.some(i => i.code === 'EDGE_UNKNOWN_NODE' && i.level === 'error')).toBe(true)
  })

  it('detects cycles as error', () => {
    const issues = validateGraph(
      build({ nodes: [
        { id: 'a', type: 'agent' }, { id: 'b', type: 'agent' },
      ], edges: [['a', 'b'], ['b', 'a']] }),
    )
    expect(issues.some(i => i.code === 'CYCLE' && i.level === 'error')).toBe(true)
    expect(issues.find(i => i.code === 'CYCLE')?.message).toContain('a -> b')
  })

  // 自环是长度为 1 的环：u 的邻居 v === u 时 v 处于 GRAY，DFS 直接命中
  it('detects self-loop as cycle', () => {
    const issues = validateGraph(build({ edges: [['a', 'a']] }))
    expect(issues.some(i => i.code === 'CYCLE')).toBe(true)
  })

  // 回归防护：引用未知节点的边在环检测前被过滤，ghost 天然断开任何环——
  // 这类输入应只报 EDGE_UNKNOWN_NODE，不得同时误报 CYCLE（双重报告）
  it('does not report CYCLE when a cycle passes through unknown nodes', () => {
    const issues = validateGraph(
      build({ nodes: [
        { id: 'a', type: 'agent' }, { id: 'b', type: 'agent' },
      ], edges: [['a', 'ghost'], ['ghost', 'b'], ['b', 'a']] }),
    )
    expect(issues.filter(i => i.code === 'EDGE_UNKNOWN_NODE').length).toBe(2)
    expect(issues.some(i => i.code === 'CYCLE')).toBe(false)
  })

  // 豁免规则：单节点 pipeline 无边是合法形态，不触发孤儿告警
  it('does not warn ORPHAN_NODE for single-node graph', () => {
    const issues = validateGraph(
      build({ nodes: [{ id: 'solo', type: 'agent' }], edges: [] }),
    )
    expect(issues).toEqual([])
  })

  it('warns on orphan node', () => {
    const issues = validateGraph(
      build({ nodes: [
        { id: 'a', type: 'agent' }, { id: 'b', type: 'agent' },
        { id: 'lonely', type: 'agent' },
      ] }),
    )
    expect(issues.some(i => i.code === 'ORPHAN_NODE' && i.level === 'warning')).toBe(true)
  })

  it('detects duplicate edges after normalizing legacy/always forms and ignoring labels', () => {
    const cases: Pipeline['edges'][] = [
      [['a', 'b'], ['a', 'b']],
      [['a', 'b'], { from: 'a', to: 'b', when: 'always', label: 'same edge' }],
      [
        { from: 'a', to: 'b', when: 'on-success', label: 'one' },
        { from: 'a', to: 'b', when: 'on-success', label: 'two' },
      ],
    ]
    for (const edges of cases) {
      const issues = validateGraph(build({ edges }))
      expect(issues.filter(i => i.code === 'DUPLICATE_EDGE' && i.level === 'error')).toHaveLength(1)
    }
  })

  it('rejects mixing always and conditional outgoing edges from one node', () => {
    const issues = validateGraph(build({
      nodes: [{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }, { id: 'c', type: 'agent' }],
      edges: [['a', 'b'], { from: 'a', to: 'c', when: 'on-failure' }],
    }))
    expect(issues.some(i => i.code === 'INVALID_BRANCH' && i.node === 'a' && i.level === 'error')).toBe(true)
  })

  it('accepts success/failure fan-out without an always edge', () => {
    const issues = validateGraph(build({
      nodes: [{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }, { id: 'c', type: 'agent' }],
      edges: [
        { from: 'a', to: 'b', when: 'on-success', label: 'ship' },
        { from: 'a', to: 'c', when: 'on-failure', label: 'repair' },
      ],
    }))
    expect(issues).toEqual([])
  })

  it('checks references in object edges', () => {
    const issues = validateGraph(build({
      edges: [{ from: 'a', to: 'ghost', when: 'on-failure' }],
    }))
    expect(issues.some(i => i.code === 'EDGE_UNKNOWN_NODE' && i.level === 'error')).toBe(true)
  })

  it('detects cycles made from object edges', () => {
    const issues = validateGraph(build({
      edges: [
        { from: 'a', to: 'b', when: 'on-success' },
        { from: 'b', to: 'a', when: 'on-failure' },
      ],
    }))
    expect(issues.some(i => i.code === 'CYCLE' && i.level === 'error')).toBe(true)
  })
})

// 拓扑排序（Kahn 算法）：deploy/编译前确定执行顺序用。
// 节点声明顺序故意打乱（c, a, b），断言结果只依赖边方向而非声明顺序
describe('topoOrder', () => {
  it('returns nodes in dependency order (upstream first)', () => {
    const p = build({
      nodes: [
        { id: 'c', type: 'agent', template: 'x' },
        { id: 'a', type: 'agent', template: 'x' },
        { id: 'b', type: 'gate', mode: 'auto' },
      ],
      edges: [['a', 'b'], ['b', 'c']],
    })
    expect(topoOrder(p)).toEqual(['a', 'b', 'c'])
  })

  // 多入边场景（菱形 a->c, b->c）：c 入度 2，必须减到 0 才入队且只入队一次
  it('enqueues a node with multiple upstreams exactly once', () => {
    const p = build({
      nodes: [{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }, { id: 'c', type: 'agent' }],
      edges: [['a', 'c'], ['b', 'c']],
    })
    expect(topoOrder(p)).toEqual(['a', 'b', 'c'])
  })

  it('keeps stable dependency order for mixed legacy and conditional object edges', () => {
    const p = build({
      nodes: [
        { id: 'repair', type: 'agent' },
        { id: 'deploy', type: 'agent' },
        { id: 'test', type: 'command', command: 'npm test' },
        { id: 'start', type: 'agent' },
      ],
      edges: [
        ['start', 'test'],
        { from: 'test', to: 'deploy', when: 'on-success', label: 'green' },
        { from: 'test', to: 'repair', when: 'on-failure', label: 'red' },
      ],
    })
    expect(topoOrder(p)).toEqual(['start', 'test', 'deploy', 'repair'])
  })
})
