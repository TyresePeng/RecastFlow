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

  // 占位符规则（运行时设计文档 §4「校验规则」9）：先看合法位置（command、
  // verify、instructions）上的三种结果，再看不允许出现的位置，最后确认
  // 其余 `${...}` 写法不受影响
  it('accepts declared string inputs in command, verify and instructions', () => {
    const issues = validateGraph(build({
      inputs: [{ name: 'branch', default: 'feature/dev' }],
      verify: ['git diff origin/${input.branch}'],
      nodes: [
        { id: 'a', type: 'command', command: 'git checkout ${input.branch}' },
        {
          id: 'b',
          type: 'agent',
          template: 't-b',
          verify: ['git rev-parse --abbrev-ref ${input.branch}'],
          instructions: 'Merge the changes into ${input.branch}',
        },
      ],
    }))
    expect(issues).toEqual([])
  })

  it('reports an undeclared input once per name', () => {
    const issues = validateGraph(build({
      nodes: [
        { id: 'a', type: 'command', command: 'echo ${input.noise} ${input.noise}' },
        { id: 'b', type: 'agent', template: 't-b' },
      ],
    }))
    expect(issues).toEqual([{
      level: 'error',
      code: 'UNKNOWN_INPUT',
      message: 'unknown input "noise" in node "a" command',
      node: 'a',
    }])
  })

  it('rejects a list input used as a placeholder', () => {
    const issues = validateGraph(build({
      inputs: [{ name: 'services', type: 'list' }],
      nodes: [
        { id: 'a', type: 'command', command: 'echo ${input.services}' },
        { id: 'b', type: 'agent', template: 't-b', instructions: 'Deploy ${input.services}' },
      ],
    }))
    expect(issues).toEqual([
      {
        level: 'error',
        code: 'LIST_INPUT_PLACEHOLDER',
        message: 'list input "services" cannot be used as a placeholder in node "a" command',
        node: 'a',
      },
      {
        level: 'error',
        code: 'LIST_INPUT_PLACEHOLDER',
        message: 'list input "services" cannot be used as a placeholder in node "b" instructions',
        node: 'b',
      },
    ])
  })

  // 写坏的占位符每个位置只报一条 MALFORMED_PLACEHOLDER，不另报 UNKNOWN_INPUT。
  // 这三段文本里没有写法完整的占位符，写坏后是否停止检查由下一个用例固定
  it('rejects malformed placeholders', () => {
    const issues = validateGraph(build({
      nodes: [
        { id: 'a', type: 'command', command: 'git checkout ${input.branch', verify: ['${input.}'] },
        { id: 'b', type: 'agent', template: 't-b', instructions: '${input.a.b}' },
      ],
    }))
    expect(issues).toEqual([
      {
        level: 'error',
        code: 'MALFORMED_PLACEHOLDER',
        message: 'malformed input placeholder in node "a" command',
        node: 'a',
      },
      {
        level: 'error',
        code: 'MALFORMED_PLACEHOLDER',
        message: 'malformed input placeholder in node "a" verify',
        node: 'a',
      },
      {
        level: 'error',
        code: 'MALFORMED_PLACEHOLDER',
        message: 'malformed input placeholder in node "b" instructions',
        node: 'b',
      },
    ])
  })

  // 写坏的占位符终止对同一段文本的检查：branch 写法完整但没有声明，
  // 检查若没有停下，这里还会多报一条 UNKNOWN_INPUT
  it('reports only the malformed placeholder when a text also has a well-formed one', () => {
    const issues = validateGraph(build({
      nodes: [
        { id: 'a', type: 'command', command: 'echo ${input.branch} ${input.noise' },
        { id: 'b', type: 'agent', template: 't-b' },
      ],
    }))
    expect(issues).toEqual([{
      level: 'error',
      code: 'MALFORMED_PLACEHOLDER',
      message: 'malformed input placeholder in node "a" command',
      node: 'a',
    }])
  })

  // toStrictEqual：节点上的条目必须带 node，顶层与输入、env、边上的条目
  // 不能带值为 undefined 的 node 属性。env 的说明故意不闭合：不允许的
  // 位置只看是否出现 `${input.`，不另报 MALFORMED_PLACEHOLDER
  it('rejects placeholders outside command, verify and instructions', () => {
    const issues = validateGraph(build({
      description: 'Deploy ${input.branch} to production',
      inputs: [{
        name: 'branch',
        description: 'the branch ${input.target} is cut from',
        default: '${input.main}',
      }],
      env: [{ name: 'GH_HOST', description: 'host for ${input.branch' }],
      nodes: [
        {
          id: 'a',
          type: 'agent',
          template: '${input.branch}',
          model: '${input.model}',
          provider: '${input.provider}',
          tools: ['Read', '${input.tool}'],
          outputs: [{ name: 'report', description: 'covers ${input.branch}' }],
        },
        { id: 'b', type: 'agent', template: 't-b' },
      ],
      edges: [{ from: 'a', to: 'b', label: 'deploy ${input.branch}' }],
    }))
    expect(issues).toStrictEqual([
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in the pipeline description',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in input "branch" description',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in input "branch" default',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in env "GH_HOST" description',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in the label of edge a -> b',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in node "a" template',
        node: 'a',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in node "a" model',
        node: 'a',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in node "a" provider',
        node: 'a',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in node "a" tools',
        node: 'a',
      },
      {
        level: 'error',
        code: 'PLACEHOLDER_NOT_ALLOWED',
        message: 'input placeholders are not allowed in node "a" output "report" description',
        node: 'a',
      },
    ])
  })

  // 第一条命令不含占位符，第二条才是第 2 条：序号从 1 起、按命令计
  it('checks top-level verify without attaching a node', () => {
    const issues = validateGraph(build({ verify: ['echo pipeline-ok', 'git diff origin/${input.branch}'] }))
    expect(issues).toStrictEqual([{
      level: 'error',
      code: 'UNKNOWN_INPUT',
      message: 'unknown input "branch" in pipeline verify command 2',
    }])
  })

  it('keeps other dollar-brace syntax untouched', () => {
    const issues = validateGraph(build({
      nodes: [
        { id: 'a', type: 'command', command: 'echo ${HOME}' },
        { id: 'b', type: 'agent', template: 't-b' },
      ],
    }))
    expect(issues).toEqual([])
  })

  it('validates group scope edges and global node ids', () => {
    const issues = validateGraph(build({
      groups: [
        { id: 'one', nodes: [{ id: 'inner', type: 'agent' }], edges: [['inner', 'a']] },
        { id: 'two', nodes: [{ id: 'a', type: 'command', command: 'echo duplicate' }] },
      ],
    }))
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DUPLICATE_ID', node: 'a' }),
      expect.objectContaining({ code: 'EDGE_UNKNOWN_NODE', message: expect.stringContaining('group "one"') }),
    ]))
  })

  it('rejects duplicate groups, missing bodies and control nodes inside groups', () => {
    const issues = validateGraph(build({
      inputs: [{ name: 'services', type: 'list' }],
      nodes: [
        { id: 'each', type: 'foreach', over: 'services', body: 'missing' },
        { id: 'again', type: 'loop', max: 3, body: 'one' },
      ],
      edges: [['each', 'again']],
      groups: [
        { id: 'one', nodes: [{ id: 'nested', type: 'loop', max: 2, body: 'one' }] },
        { id: 'one', nodes: [{ id: 'work', type: 'agent' }] },
      ],
    }))
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DUPLICATE_GROUP' }),
      expect.objectContaining({ code: 'UNKNOWN_GROUP', node: 'each' }),
      expect.objectContaining({ code: 'CONTROL_IN_GROUP', node: 'nested' }),
    ]))
  })

  it('validates foreach input and upstream output sources', () => {
    const valid = build({
      inputs: [{ name: 'services', type: 'list' }],
      nodes: [
        { id: 'discover', type: 'command', command: 'echo []', outputs: [{ name: 'items', type: 'json' }] },
        { id: 'each-input', type: 'foreach', over: 'services', body: 'body' },
        { id: 'each-output', type: 'foreach', over: 'output:discover.items', body: 'body' },
      ],
      edges: [['discover', 'each-input'], ['each-input', 'each-output']],
      groups: [{ id: 'body', nodes: [{ id: 'work', type: 'agent' }] }],
    })
    expect(validateGraph(valid).filter(issue => issue.level === 'error')).toEqual([])

    const invalid = validateGraph(build({
      inputs: [{ name: 'branch' }, { name: 'services', type: 'list' }],
      nodes: [
        { id: 'each-string', type: 'foreach', over: 'branch', body: 'body' },
        { id: 'producer', type: 'command', command: 'echo []', outputs: [{ name: 'items' }] },
        { id: 'each-late', type: 'foreach', over: 'output:producer.items', body: 'body' },
        { id: 'each-missing', type: 'foreach', over: 'output:producer.unknown', body: 'body' },
      ],
      edges: [['each-string', 'each-late'], ['each-late', 'producer'], ['producer', 'each-missing']],
      groups: [{ id: 'body', nodes: [{ id: 'work', type: 'agent' }] }],
    }))
    expect(invalid.filter(issue => issue.code === 'INVALID_FOREACH_SOURCE')).toHaveLength(3)
  })

  it('requires loop until to name a verified node in its body', () => {
    const issues = validateGraph(build({
      nodes: [
        { id: 'missing', type: 'loop', max: 3, body: 'body', until: { node: 'ghost', verify: 'pass' } },
        { id: 'unverified', type: 'loop', max: 3, body: 'body', until: { node: 'work', verify: 'pass' } },
      ],
      edges: [['missing', 'unverified']],
      groups: [{ id: 'body', nodes: [{ id: 'work', type: 'command', command: 'echo ok' }] }],
    }))
    expect(issues.filter(issue => issue.code === 'INVALID_LOOP_UNTIL')).toHaveLength(2)
  })

  it('detects cycles inside groups', () => {
    const issues = validateGraph(build({
      groups: [{
        id: 'body',
        nodes: [{ id: 'first', type: 'agent' }, { id: 'second', type: 'agent' }],
        edges: [['first', 'second'], ['second', 'first']],
      }],
    }))
    expect(issues).toContainEqual(expect.objectContaining({ code: 'CYCLE', message: expect.stringContaining('group "body"') }))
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
