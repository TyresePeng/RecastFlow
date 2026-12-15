/**
 * graph 纯函数单测：DSL ⇄ 图数据的双向转换与 id 去重。
 *
 * 核心断言是 roundtrip——graphToYaml 的产物必须能被 loadPipeline 完整接受
 * （apiVersion 常量、gate/command 的类型特有字段齐全），且语义等价（name/
 * targets/节点字段/edges 逐项一致）。非法图（自环/未知引用）必须被
 * loadPipeline 拒绝（CYCLE / EDGE_UNKNOWN_NODE），因为画布保存走
 * graphToYaml → server loadPipeline 的链路，转换层绝不产出能绕过校验的 DSL。
 */
import { loadPipeline } from '@recastflow/core'
import { describe, expect, it } from 'vitest'
import type { Pipeline } from '@recastflow/core'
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

const runtimePipeline: Pipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'runtime-demo',
  targets: ['claude-code'],
  inputs: [
    { name: 'branch', default: 'feature/dev' },
    { name: 'services', type: 'list', required: true },
  ],
  env: [{ name: 'GH_HOST', required: true }],
  verify: ['echo pipeline-ok'],
  nodes: [
    {
      id: 'agent-a',
      type: 'agent',
      template: 'spec-writer',
      instructions: '审查 ${input.branch}',
      verify: ['pnpm test'],
      outputs: [{ name: 'report', type: 'json' }],
      retry: { max: 3, on: 'transient', backoffMs: 5000 },
      timeoutMs: 900000,
      continueOnError: true,
      provider: 'anthropic',
    },
    {
      id: 'cmd-a',
      type: 'command',
      command: 'git checkout ${input.branch}',
      verify: ['pnpm test'],
      retry: { max: 2 },
    },
  ],
  edges: [['agent-a', 'cmd-a']],
}

const controlPipeline: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'control-demo', targets: ['claude-code'], maxParallel: 4,
  inputs: [{ name: 'services', type: 'list' }],
  nodes: [
    { id: 'each', type: 'foreach', over: 'services', as: 'service', maxParallel: 2, body: 'deploy-one' },
    { id: 'again', type: 'loop', max: 3, until: { node: 'verify-inner', verify: 'pass' }, body: 'upgrade-one' },
  ],
  edges: [['each', 'again']],
  groups: [
    { id: 'deploy-one', nodes: [{ id: 'deploy-inner', type: 'agent', template: 'implementer' }], edges: [] },
    { id: 'upgrade-one', nodes: [{ id: 'verify-inner', type: 'command', command: 'pnpm test', verify: ['pnpm test'] }], edges: [] },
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

  it('yamlToGraph carries top-level and node runtime fields', () => {
    const graph = yamlToGraph(runtimePipeline)
    expect(graph.inputs).toEqual(runtimePipeline.inputs)
    expect(graph.env).toEqual(runtimePipeline.env)
    expect(graph.verify).toEqual(runtimePipeline.verify)
    expect(graph.nodes[0]?.retry).toEqual(runtimePipeline.nodes[0]?.retry)
    expect(graph.nodes[0]?.outputs).toEqual(runtimePipeline.nodes[0]?.outputs)
    expect(graph.nodes[0]?.provider).toBe('anthropic')
  })

  it('runtime fields round-trip without data loss', () => {
    const graph = yamlToGraph(runtimePipeline)
    expect(graphToPipeline(graph)).toEqual(runtimePipeline)
    const result = loadPipeline(graphToYaml(graph))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pipeline).toEqual(runtimePipeline)
  })

  it('control nodes, groups and maxParallel round-trip without data loss', () => {
    const graph = yamlToGraph(controlPipeline)
    expect(graphToPipeline(graph)).toEqual(controlPipeline)
    const result = loadPipeline(graphToYaml(graph))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pipeline).toEqual(controlPipeline)
  })

  it('graph copies do not alias the loaded pipeline', () => {
    const graph = yamlToGraph(runtimePipeline)
    graph.inputs![0]!.name = 'changed'
    graph.nodes[0]!.retry!.max = 7
    graph.nodes[0]!.outputs![0]!.name = 'changed-output'

    expect(runtimePipeline.inputs?.[0]?.name).toBe('branch')
    expect(runtimePipeline.nodes[0]?.retry?.max).toBe(3)
    expect(runtimePipeline.nodes[0]?.outputs?.[0]?.name).toBe('report')
  })

  it('control graph copies do not alias groups, edges or until values', () => {
    const graph = yamlToGraph(controlPipeline)
    graph.nodes[1]!.until!.node = 'changed'
    graph.groups![0]!.nodes[0]!.id = 'changed-inner'
    graph.groups![0]!.edges!.push(['changed-inner', 'changed-inner'])

    expect(controlPipeline.nodes[1]?.until?.node).toBe('verify-inner')
    expect(controlPipeline.groups?.[0]?.nodes[0]?.id).toBe('deploy-inner')
    expect(controlPipeline.groups?.[0]?.edges).toEqual([])
  })

  it('deep-copies existing group edge values in both directions', () => {
    const source: Pipeline = {
      ...controlPipeline,
      groups: [{
        id: 'deploy-one',
        nodes: [
          { id: 'build-inner', type: 'command', command: 'pnpm build' },
          { id: 'deploy-inner', type: 'agent' },
          { id: 'repair-inner', type: 'agent' },
        ],
        edges: [
          ['build-inner', 'deploy-inner'],
          { from: 'build-inner', to: 'repair-inner', when: 'on-failure', label: 'red' },
        ],
      }, controlPipeline.groups![1]!],
    }
    const graph = yamlToGraph(source)
    const graphTuple = graph.groups![0]!.edges![0] as [string, string]
    const graphObject = graph.groups![0]!.edges![1] as { from: string; to: string; when: 'always' | 'on-success' | 'on-failure'; label?: string }
    graphTuple[1] = 'repair-inner'
    graphObject.when = 'on-success'
    expect(source.groups![0]!.edges).toEqual([
      ['build-inner', 'deploy-inner'],
      { from: 'build-inner', to: 'repair-inner', when: 'on-failure', label: 'red' },
    ])

    const pipelineCopy = graphToPipeline(yamlToGraph(source))
    const copiedTuple = pipelineCopy.groups![0]!.edges![0] as [string, string]
    const copiedObject = pipelineCopy.groups![0]!.edges![1] as { from: string; to: string; when: 'always' | 'on-success' | 'on-failure'; label?: string }
    copiedTuple[1] = 'repair-inner'
    copiedObject.when = 'on-success'
    const freshGraph = yamlToGraph(source)
    expect(freshGraph.groups![0]!.edges).toEqual([
      ['build-inner', 'deploy-inner'],
      { from: 'build-inner', to: 'repair-inner', when: 'on-failure', label: 'red' },
    ])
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
          instructions: undefined,
          verify: undefined,
          outputs: undefined,
          retry: undefined,
          timeoutMs: undefined,
          continueOnError: undefined,
          provider: undefined,
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
    }
    const out = graphToPipeline(minimal)
    // schema .strict() 拒绝未知键——undefined 值的字段绝不能产出键
    expect(Object.keys(out.nodes[0] as object).sort()).toEqual(['id', 'type'])
    expect('description' in out).toBe(false)
    expect('inputs' in out).toBe(false)
    expect('env' in out).toBe(false)
    expect('verify' in out).toBe(false)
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
