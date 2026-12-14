import { describe, expect, it } from 'vitest'
import { CONTROL_NODE_TYPES, normalizeEdge, pipelineSchema, TARGETS } from '../src/schema.js'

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

// 带 P0 运行时字段的合法形态：顶层 inputs / env / verify，agent 节点带全部七个新字段
const runtimePipeline = {
  apiVersion: 'caesarflow/v1',
  name: 'feature-dev',
  targets: ['claude-code'],
  inputs: [
    { name: 'branch', description: 'target branch', type: 'string', required: true },
    { name: 'services', type: 'list' },
    { name: 'region', default: '' },
  ],
  env: [{ name: 'GH_HOST', description: 'GitHub Enterprise host', required: true }],
  verify: ['echo pipeline-ok'],
  nodes: [
    {
      id: 'spec-writer',
      type: 'agent',
      template: 'spec-writer',
      instructions: 'Write the spec for the requested change',
      verify: ['pnpm test'],
      outputs: [{ name: 'report', description: 'the spec file', type: 'json' }],
      retry: { max: 3, on: 'transient', backoffMs: 5000 },
      timeoutMs: 900000,
      continueOnError: true,
      provider: 'anthropic',
    },
    { id: 'human-review', type: 'gate', mode: 'human' },
  ],
  edges: [['spec-writer', 'human-review']],
}

/** schema 拒绝 pipeline 时的全部 issue；解析成功时为空数组。 */
function schemaIssues(pipeline: unknown) {
  const r = pipelineSchema.safeParse(pipeline)
  return r.success ? [] : r.error.issues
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

  // P0 运行时字段（设计文档 §4）全部可选：声明了才出现在解析结果里
  it('accepts every P0 runtime field', () => {
    const r = pipelineSchema.safeParse(runtimePipeline)
    expect(r.success).toBe(true)
    if (r.success) expect(r.data).toStrictEqual(runtimePipeline)
  })

  it('keeps runtime fields absent when they are not declared', () => {
    const r = pipelineSchema.safeParse(validPipeline)
    expect(r.success).toBe(true)
    if (r.success) {
      expect(r.data).not.toHaveProperty('inputs')
      expect(r.data).not.toHaveProperty('env')
      expect(r.data).not.toHaveProperty('verify')
      for (const field of [
        'instructions', 'verify', 'outputs', 'retry', 'timeoutMs', 'continueOnError', 'provider',
      ]) {
        expect(r.data.nodes[0]).not.toHaveProperty(field)
      }
    }
  })

  it('rejects empty inputs, env, verify and outputs arrays', () => {
    const cases = [
      ['inputs', { ...validPipeline, inputs: [] }],
      ['env', { ...validPipeline, env: [] }],
      ['verify', { ...validPipeline, verify: [] }],
      ['nodes.0.outputs', { ...validPipeline, nodes: [{ id: 'spec-writer', type: 'agent', outputs: [] }] }],
    ] as const
    for (const [path, pipeline] of cases) {
      expect(schemaIssues(pipeline).map(i => i.path.join('.')), path).toContain(path)
    }
  })

  it('rejects blank strings in verify and instructions', () => {
    const cases = [
      ['nodes.0.verify.0', { ...validPipeline, nodes: [{ id: 'spec-writer', type: 'agent', verify: [''] }] }],
      ['verify.0', { ...validPipeline, verify: [''] }],
      ['nodes.0.instructions', { ...validPipeline, nodes: [{ id: 'spec-writer', type: 'agent', instructions: '' }] }],
    ] as const
    for (const [path, pipeline] of cases) {
      expect(schemaIssues(pipeline).map(i => i.path.join('.')), path).toContain(path)
    }
  })

  it('rejects invalid and duplicate input names', () => {
    for (const name of ['Branch', '1x']) {
      const issues = schemaIssues({ ...validPipeline, inputs: [{ name }] })
      expect(issues.map(i => i.path.join('.')), name).toContain('inputs.0.name')
    }
    const issues = schemaIssues({
      ...validPipeline,
      inputs: [{ name: 'branch' }, { name: 'branch' }],
    })
    expect(issues).toEqual([
      expect.objectContaining({ message: 'duplicate input name "branch"', path: ['inputs', 1, 'name'] }),
    ])
  })

  it('rejects required together with default, and a list input with default', () => {
    const both = schemaIssues({
      ...validPipeline,
      inputs: [{ name: 'branch', required: true, default: 'main' }],
    })
    expect(both).toEqual([
      expect.objectContaining({
        message: 'input cannot have both "required" and "default"',
        path: ['inputs', 0, 'default'],
      }),
    ])
    const list = schemaIssues({
      ...validPipeline,
      inputs: [{ name: 'services', type: 'list', default: 'a,b' }],
    })
    expect(list).toEqual([
      expect.objectContaining({ message: 'list inputs cannot have "default"', path: ['inputs', 0, 'default'] }),
    ])
  })

  it('rejects invalid and duplicate env names', () => {
    for (const name of ['gh_host', 'A'.repeat(65)]) {
      const issues = schemaIssues({ ...validPipeline, env: [{ name }] })
      expect(issues.map(i => i.path.join('.')), name).toContain('env.0.name')
    }
    const issues = schemaIssues({ ...validPipeline, env: [{ name: 'GH_HOST' }, { name: 'GH_HOST' }] })
    expect(issues).toEqual([
      expect.objectContaining({ message: 'duplicate env name "GH_HOST"', path: ['env', 1, 'name'] }),
    ])
  })

  it('rejects retry.max outside 1..10 and negative backoffMs', () => {
    const cases = [
      [{ max: 0 }, 'nodes.0.retry.max'],
      [{ max: 11 }, 'nodes.0.retry.max'],
      [{ max: 1.5 }, 'nodes.0.retry.max'],
      [{ max: 3, backoffMs: -1 }, 'nodes.0.retry.backoffMs'],
    ] as const
    for (const [retry, path] of cases) {
      const pipeline = { ...validPipeline, nodes: [{ id: 'build', type: 'command', command: 'echo ok', retry }] }
      expect(schemaIssues(pipeline).map(i => i.path.join('.')), path).toContain(path)
    }
    // 下界包含 0；on 与 backoffMs 都可以省略
    for (const retry of [{ max: 3, backoffMs: 0 }, { max: 3 }]) {
      const r = pipelineSchema.safeParse({
        ...validPipeline,
        nodes: [{ id: 'build', type: 'command', command: 'echo ok', retry }],
      })
      expect(r.success, JSON.stringify(retry)).toBe(true)
    }
  })

  it('rejects timeoutMs that is not a positive integer', () => {
    for (const timeoutMs of [0, -5, 1.5]) {
      const pipeline = { ...validPipeline, nodes: [{ id: 'build', type: 'command', command: 'echo ok', timeoutMs }] }
      expect(schemaIssues(pipeline).map(i => i.path.join('.')), String(timeoutMs)).toContain('nodes.0.timeoutMs')
    }
  })

  it('rejects duplicate output names in one node', () => {
    const issues = schemaIssues({
      ...validPipeline,
      nodes: [{ id: 'spec-writer', type: 'agent', outputs: [{ name: 'report' }, { name: 'report' }] }],
    })
    expect(issues).toEqual([
      expect.objectContaining({ message: 'duplicate output name "report"', path: ['nodes', 0, 'outputs', 1, 'name'] }),
    ])
  })

  it('rejects unknown keys inside nested runtime objects', () => {
    const cases = [
      ['inputs.0', { ...validPipeline, inputs: [{ name: 'branch', defalt: 'main' }] }],
      ['env.0', { ...validPipeline, env: [{ name: 'GH_HOST', value: 'github.com' }] }],
      ['nodes.0.outputs.0', {
        ...validPipeline,
        nodes: [{ id: 'spec-writer', type: 'agent', outputs: [{ name: 'report', value: 'x' }] }],
      }],
      ['nodes.0.retry', {
        ...validPipeline,
        nodes: [{ id: 'spec-writer', type: 'agent', retry: { max: 3, delay: 1 } }],
      }],
    ] as const
    for (const [path, pipeline] of cases) {
      expect(schemaIssues(pipeline).map(i => i.path.join('.')), path).toContain(path)
    }
  })

  // 类型限制：运行时字段出现在不适用的节点类型上时报错
  it('rejects runtime fields on node types that do not allow them', () => {
    const nodeByType = {
      skill: { id: 'n1', type: 'skill' },
      gate: { id: 'n1', type: 'gate', mode: 'human' },
      command: { id: 'n1', type: 'command', command: 'echo ok' },
    } as const
    const cases: [field: string, value: unknown, type: 'command' | 'gate' | 'skill'][] = [
      ['instructions', 'Write the spec', 'command'],
      ['provider', 'anthropic', 'command'],
      ['instructions', 'Write the spec', 'gate'],
      ['provider', 'anthropic', 'gate'],
      ['provider', 'anthropic', 'skill'],
      ['verify', ['pnpm test'], 'gate'],
      ['outputs', [{ name: 'report' }], 'gate'],
      ['retry', { max: 3 }, 'gate'],
      ['timeoutMs', 900000, 'gate'],
      ['continueOnError', true, 'gate'],
    ]
    for (const [field, value, type] of cases) {
      const issues = schemaIssues({ ...validPipeline, nodes: [{ ...nodeByType[type], [field]: value }] })
      expect(issues, `${field} on ${type}`).toEqual([
        expect.objectContaining({ message: `"${field}" is not allowed on ${type} nodes`, path: ['nodes', 0, field] }),
      ])
    }
  })

  it('accepts groups and foreach/loop control nodes', () => {
    const result = pipelineSchema.safeParse({
      ...validPipeline,
      maxParallel: 8,
      inputs: [{ name: 'services', type: 'list' }],
      nodes: [
        { id: 'deploy-each', type: 'foreach', over: 'services', as: 'service', maxParallel: 2, body: 'deploy-one' },
        { id: 'upgrade', type: 'loop', max: 8, until: { node: 'compile', verify: 'pass' }, body: 'upgrade-one' },
      ],
      edges: [['deploy-each', 'upgrade']],
      groups: [
        { id: 'deploy-one', description: 'deploy one service', nodes: [{ id: 'build', type: 'command', command: 'pnpm build' }] },
        { id: 'upgrade-one', nodes: [{ id: 'compile', type: 'command', command: 'pnpm build', verify: ['pnpm test'] }], edges: [] },
      ],
    })
    expect(result.success).toBe(true)
    expect(CONTROL_NODE_TYPES).toEqual(['foreach', 'loop'])
  })

  it('rejects invalid control ranges and missing required fields', () => {
    const cases = [
      [{ ...validPipeline, maxParallel: 0 }, 'maxParallel'],
      [{ ...validPipeline, maxParallel: 65 }, 'maxParallel'],
      [{ ...validPipeline, nodes: [{ id: 'each', type: 'foreach', over: 'items', body: 'body', maxParallel: 0 }] }, 'nodes.0.maxParallel'],
      [{ ...validPipeline, nodes: [{ id: 'each', type: 'foreach', body: 'body' }] }, 'nodes.0'],
      [{ ...validPipeline, nodes: [{ id: 'again', type: 'loop', max: 0, body: 'body' }] }, 'nodes.0.max'],
      [{ ...validPipeline, nodes: [{ id: 'again', type: 'loop', max: 101, body: 'body' }] }, 'nodes.0.max'],
    ] as const
    for (const [pipeline, path] of cases) {
      expect(schemaIssues(pipeline).map(issue => issue.path.join('.')), path).toContain(path)
    }
  })

  it('rejects fields outside their normal or control node type', () => {
    const cases = [
      [{ id: 'gate-a', type: 'gate', mode: 'human', body: 'group-a' }, 'body'],
      [{ id: 'agent-a', type: 'agent', over: 'services' }, 'over'],
      [{ id: 'each', type: 'foreach', over: 'services', body: 'group-a', verify: ['pnpm test'] }, 'verify'],
      [{ id: 'again', type: 'loop', max: 3, body: 'group-a', command: 'echo bad' }, 'command'],
    ] as const
    for (const [node, field] of cases) {
      expect(schemaIssues({ ...validPipeline, nodes: [node] }).map(issue => issue.path.join('.'))).toContain(`nodes.0.${field}`)
    }
  })
})
