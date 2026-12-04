/**
 * graph 纯函数单测：DSL ⇄ 图数据的双向转换与 id 去重。
 *
 * 核心断言是 roundtrip——graphToYaml 的产物必须能被 loadPipeline 完整接受
 * （apiVersion 常量、gate/command 的类型特有字段齐全），且语义等价（name/
 * targets/节点字段/edges 逐项一致）。非法图（自环/未知引用）必须被
 * loadPipeline 拒绝（CYCLE / EDGE_UNKNOWN_NODE），因为画布保存走
 * graphToYaml → server loadPipeline 的链路，转换层绝不产出能绕过校验的 DSL。
 */
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import { describe, expect, it } from 'vitest'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'
import type { GraphData } from './graph'
import { graphToPipeline, graphToYaml, renameNodeId, slugifyNewId, yamlToGraph } from './graph'

/** 覆盖四类节点 + 全部可选字段的合法 DSL 对象（yamlToGraph 的输入即 loadPipeline 产物）。 */
const pipeline: Pipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'demo',
  description: 'demo pipeline',
  targets: ['claude-code', 'opencode'],
  nodes: [
    { id: 'agent-a', type: 'agent', template: 'spec-writer', model: 'sonnet', tools: ['Read', 'Grep'] },
    { id: 'skill-a', type: 'skill', template: 'review' },
    { id: 'gate-a', type: 'gate', mode: 'human' },
    { id: 'cmd-a', type: 'command', command: 'git commit' },
    { id: 'agent-b', type: 'agent' },
  ],
  edges: [
    ['agent-a', 'skill-a'],
    ['skill-a', 'gate-a'],
    ['gate-a', 'cmd-a'],
  ],
}

/** 同一 DSL 混用旧边、条件对象边与 label-only 对象边，并覆盖四类节点字段。 */
const conditionalPipeline: Pipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'conditional',
  description: 'conditional demo',
  targets: ['claude-code', 'opencode'],
  nodes: [
    { id: 'verify', type: 'agent', template: 'verifier', model: 'sonnet', tools: ['Read', 'Bash'] },
    { id: 'deploy', type: 'skill', template: 'release' },
    { id: 'repair', type: 'command', command: 'npm run fix' },
    { id: 'approve', type: 'gate', mode: 'auto' },
  ],
  edges: [
    { from: 'verify', to: 'deploy', when: 'on-success', label: 'green' },
    { from: 'verify', to: 'repair', when: 'on-failure', label: 'red' },
    ['deploy', 'approve'],
    { from: 'repair', to: 'approve', label: 'after repair' },
  ],
}

describe('graph transforms', () => {
  it('yamlToGraph maps nodes/edges and applies saved positions', () => {
    const graph = yamlToGraph(pipeline, { 'agent-a': { x: 11, y: 22 } })
    expect(graph.name).toBe('demo')
    expect(graph.description).toBe('demo pipeline')
    expect(graph.targets).toEqual(['claude-code', 'opencode'])
    expect(graph.edges).toEqual([
      { from: 'agent-a', to: 'skill-a' },
      { from: 'skill-a', to: 'gate-a' },
      { from: 'gate-a', to: 'cmd-a' },
    ])
    const agent = graph.nodes.find(n => n.id === 'agent-a')
    expect(agent?.position).toEqual({ x: 11, y: 22 })
    expect(agent?.template).toBe('spec-writer')
    expect(agent?.model).toBe('sonnet')
    expect(agent?.tools).toEqual(['Read', 'Grep'])
    expect(graph.nodes.find(n => n.id === 'gate-a')?.mode).toBe('human')
    expect(graph.nodes.find(n => n.id === 'cmd-a')?.command).toBe('git commit')
  })

  it('yamlToGraph grids nodes without positions', () => {
    const graph = yamlToGraph(pipeline)
    // 网格：每行 4 个，间距 220×140，从 (80, 80) 起
    expect(graph.nodes[0]?.position).toEqual({ x: 80, y: 80 })
    expect(graph.nodes[1]?.position).toEqual({ x: 300, y: 80 })
    expect(graph.nodes[2]?.position).toEqual({ x: 520, y: 80 })
    expect(graph.nodes[3]?.position).toEqual({ x: 740, y: 80 })
    expect(graph.nodes[4]?.position).toEqual({ x: 80, y: 220 })
  })

  it('graphToYaml roundtrip: 4-type pipeline → yaml → loadPipeline ok → semantic equality', () => {
    expect(graphToPipeline(yamlToGraph(pipeline))).toEqual(pipeline)
    const yaml = graphToYaml(yamlToGraph(pipeline))
    const result = loadPipeline(yaml)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const out = result.pipeline
    expect(out.apiVersion).toBe('caesarflow/v1')
    expect(out.name).toBe('demo')
    expect(out.description).toBe('demo pipeline')
    expect(out.targets).toEqual(pipeline.targets)
    expect(out.nodes.map(n => [n.id, n.type, n.template, n.model, n.tools, n.mode, n.command])).toEqual(
      pipeline.nodes.map(n => [n.id, n.type, n.template, n.model, n.tools, n.mode, n.command]),
    )
    expect(out.edges).toEqual(pipeline.edges)
  })

  it('roundtrips mixed legacy/object edges and all node optional fields without data loss', () => {
    const graph = yamlToGraph(conditionalPipeline)
    expect(graph.edges).toEqual([
      { from: 'verify', to: 'deploy', when: 'on-success', label: 'green' },
      { from: 'verify', to: 'repair', when: 'on-failure', label: 'red' },
      { from: 'deploy', to: 'approve' },
      { from: 'repair', to: 'approve', label: 'after repair' },
    ])
    expect(graphToPipeline(graph)).toEqual(conditionalPipeline)

    const yaml = graphToYaml(graph)
    expect(yaml).toContain('when: on-success')
    expect(yaml).toContain('when: on-failure')
    const result = loadPipeline(yaml)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pipeline).toEqual(conditionalPipeline)
  })

  it('graphToYaml output rejects invalid graph', () => {
    const base = yamlToGraph(pipeline)
    const selfLoop: GraphData = {
      ...base,
      name: 'selfloop',
      edges: [{ from: 'agent-a', to: 'agent-a' }],
    }
    expect(loadPipeline(graphToYaml(selfLoop)).ok).toBe(false)
    const unknownRef: GraphData = {
      ...base,
      name: 'unknown-ref',
      edges: [{ from: 'agent-a', to: 'ghost' }],
    }
    expect(loadPipeline(graphToYaml(unknownRef)).ok).toBe(false)
  })

  it('graphToPipeline omits undefined optional fields', () => {
    const minimal: GraphData = {
      name: 'minimal',
      targets: ['claude-code'],
      nodes: [
        {
          id: 'only',
          type: 'agent',
          template: undefined,
          model: undefined,
          tools: undefined,
          mode: undefined,
          command: undefined,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
    }
    const out = graphToPipeline(minimal)
    // schema .strict() 拒绝未知键——undefined 值的字段绝不能产出键
    expect(Object.keys(out.nodes[0] as object).sort()).toEqual(['id', 'type'])
    expect('description' in out).toBe(false)
    expect(out.apiVersion).toBe('caesarflow/v1')
    expect(out.edges).toEqual([])
  })

  it('preserves defined empty node fields and empty edge labels', () => {
    const data: GraphData = {
      name: 'empty-values',
      targets: ['claude-code'],
      nodes: [
        { id: 'agent', type: 'agent', template: '', model: '', tools: [], position: { x: 0, y: 0 } },
        { id: 'command', type: 'command', command: '', position: { x: 1, y: 1 } },
      ],
      edges: [{ from: 'agent', to: 'command', when: 'always', label: '' }],
    }
    const out = graphToPipeline(data)
    expect(out.nodes).toEqual([
      { id: 'agent', type: 'agent', template: '', model: '', tools: [] },
      { id: 'command', type: 'command', command: '' },
    ])
    expect(out.edges).toEqual([{ from: 'agent', to: 'command', when: 'always', label: '' }])
    const loaded = loadPipeline(graphToYaml(data))
    expect(loaded.ok).toBe(true)
    if (loaded.ok) expect(loaded.pipeline).toEqual(out)
  })

  it('slugifyNewId dedupes', () => {
    expect(slugifyNewId([], 'agent')).toBe('agent')
    expect(slugifyNewId(['agent'], 'agent')).toBe('agent-2')
    expect(slugifyNewId(['agent', 'agent-2'], 'agent')).toBe('agent-3')
    expect(slugifyNewId(['agent', 'agent-3'], 'agent')).toBe('agent-2')
    expect(slugifyNewId(['other'], 'agent')).toBe('agent')
  })

  it('renameNodeId cascades to connected edges', () => {
    const base = yamlToGraph(pipeline)
    const out = renameNodeId(base, 'skill-a', 'skill-renamed')
    expect(out.nodes.find(n => n.id === 'skill-renamed')?.template).toBe('review')
    expect(out.nodes.find(n => n.id === 'skill-a')).toBeUndefined()
    // 入边与出边都级联改写，其余边不动
    expect(out.edges).toEqual([
      { from: 'agent-a', to: 'skill-renamed' },
      { from: 'skill-renamed', to: 'gate-a' },
      { from: 'gate-a', to: 'cmd-a' },
    ])
    // 纯函数：不改动输入
    expect(base.edges).toContainEqual({ from: 'agent-a', to: 'skill-a' })
  })

  it('renameNodeId preserves edge conditions and labels', () => {
    const base = yamlToGraph(conditionalPipeline)
    const out = renameNodeId(base, 'verify', 'check')
    expect(out.edges).toEqual([
      { from: 'check', to: 'deploy', when: 'on-success', label: 'green' },
      { from: 'check', to: 'repair', when: 'on-failure', label: 'red' },
      { from: 'deploy', to: 'approve' },
      { from: 'repair', to: 'approve', label: 'after repair' },
    ])
    expect(base.edges[0]?.from).toBe('verify')
    const loaded = loadPipeline(graphToYaml(out))
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.pipeline.edges).toEqual([
        { from: 'check', to: 'deploy', when: 'on-success', label: 'green' },
        { from: 'check', to: 'repair', when: 'on-failure', label: 'red' },
        ['deploy', 'approve'],
        { from: 'repair', to: 'approve', label: 'after repair' },
      ])
    }
  })

  it('renameNodeId is a no-op for same id and for nonexistent oldId', () => {
    const base = yamlToGraph(pipeline)
    expect(renameNodeId(base, 'agent-a', 'agent-a')).toBe(base)
    expect(renameNodeId(base, 'ghost', 'renamed')).toBe(base)
  })

  it('renameNodeId output still roundtrips through loadPipeline', () => {
    const out = renameNodeId(yamlToGraph(pipeline), 'gate-a', 'approval')
    const result = loadPipeline(graphToYaml(out))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pipeline.edges).toEqual([
      ['agent-a', 'skill-a'],
      ['skill-a', 'approval'],
      ['approval', 'cmd-a'],
    ])
  })
})
