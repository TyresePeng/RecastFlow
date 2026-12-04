/**
 * observe 纯函数单测（Plan 6 Task 6）：观察会话事件流 → 观察流画布图 /
 * 工具徽标分类 / 文件面板收集 / 「正在做什么」摘要。观察会话没有 pipeline
 * 归属（session_start 携带 pipeline: ''），DSL 画布不可用——观察流画布从
 * 实际事件"生长"出节点链。本模块只做数据转换：不 import Vue、不触碰组件
 * 与网络层，组件行为由 Sessions.test.ts 覆盖。
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@tyrese_guo_peng/recastflow-core'
import { collectTouchedFiles, currentActivity, observeToGraph, toolEventKind } from './observe'

/** 典型观察会话：tool 事件噪音 + 两个 subagent 节点首现。 */
const CHAIN: SessionEvent[] = [
  { ts: 1, event: 'session_start', pipeline: '', cli: 'claude-code' },
  { ts: 2, event: 'tool_start', tool: 'Bash', command: 'pnpm test' },
  { ts: 3, event: 'node_start', node: 'research' },
  { ts: 4, event: 'tool_start', tool: 'Write', path: 'src/a.ts' },
  { ts: 5, event: 'node_start', node: 'implement' },
  { ts: 6, event: 'node_done', node: 'research' },
]

describe('observeToGraph', () => {
  it('builds a main-first linear chain from node_start first occurrences', () => {
    const g = observeToGraph(CHAIN)
    expect(g.name).toBe('observed')
    expect(g.targets).toEqual([])
    expect(g.nodes.map(n => [n.id, n.type])).toEqual([
      ['main', 'command'],
      ['research', 'agent'],
      ['implement', 'agent'],
    ])
    // main 是主对话占位（command 型摘要行说明语义），agent 节点不带 DSL 配置
    expect(g.nodes[0]?.command).toBe('主对话')
    expect(g.nodes[1]?.template).toBeUndefined()
    // 线性布局：x 随链序递增（间距同网格布局的 220），y 恒定
    expect(g.nodes.map(n => n.position)).toEqual([
      { x: 80, y: 80 },
      { x: 300, y: 80 },
      { x: 520, y: 80 },
    ])
    // 首现链：main → research → implement
    expect(g.edges).toEqual([
      { from: 'main', to: 'research' },
      { from: 'research', to: 'implement' },
    ])
  })

  it('yields a single main node for a pure tool-flow session (no node_start)', () => {
    const g = observeToGraph([
      { ts: 1, event: 'session_start', pipeline: '', cli: 'opencode' },
      { ts: 2, event: 'tool_start', tool: 'Read', path: 'README.md' },
    ])
    expect(g.nodes).toHaveLength(1)
    expect(g.nodes[0]?.id).toBe('main')
    expect(g.edges).toEqual([])
  })

  it('ignores tool noise, node status events, and dedups repeated node_start', () => {
    const g = observeToGraph([
      { ts: 1, event: 'tool_start', tool: 'Grep' },
      { ts: 2, event: 'node_start', node: 'a' },
      { ts: 3, event: 'node_done', node: 'a' },
      { ts: 4, event: 'tool_done', tool: 'Grep' },
      { ts: 5, event: 'gate_wait', node: 'b' },
      { ts: 6, event: 'node_start', node: 'a' },
      { ts: 7, event: 'node_start', node: 'b' },
    ])
    // gate_wait 不产生节点；node_done/重复 node_start 不重复计入；顺序按首现
    expect(g.nodes.map(n => n.id)).toEqual(['main', 'a', 'b'])
    expect(g.edges).toEqual([
      { from: 'main', to: 'a' },
      { from: 'a', to: 'b' },
    ])
  })

  it('merges a subagent literally named main into the conversation node', () => {
    // 已知边界：Task 派发的子代理名与主对话占位撞名时合并为同一节点，
    // 避免 VueFlow 重复 id 导致渲染异常
    const g = observeToGraph([
      { ts: 1, event: 'node_start', node: 'main' },
      { ts: 2, event: 'node_start', node: 'b' },
    ])
    expect(g.nodes.map(n => n.id)).toEqual(['main', 'b'])
    expect(g.edges).toEqual([{ from: 'main', to: 'b' }])
  })
})

describe('toolEventKind', () => {
  it('classifies by metadata presence first, then by known tool names', () => {
    expect(toolEventKind({ ts: 1, event: 'tool_start', tool: 'Write', path: 'f.ts' })).toBe('file')
    expect(toolEventKind({ ts: 2, event: 'tool_start', tool: 'Bash', command: 'ls' })).toBe('shell')
    // 无元数据时按工具名分类（hooks v2 契约：file 类给 path、Bash 给 command）
    expect(toolEventKind({ ts: 3, event: 'tool_start', tool: 'Write' })).toBe('file')
    expect(toolEventKind({ ts: 4, event: 'tool_start', tool: 'Read' })).toBe('file')
    expect(toolEventKind({ ts: 5, event: 'tool_start', tool: 'Edit' })).toBe('file')
    expect(toolEventKind({ ts: 6, event: 'tool_start', tool: 'Bash' })).toBe('shell')
    // 其余工具中性
    expect(toolEventKind({ ts: 7, event: 'tool_start', tool: 'Grep' })).toBe('other')
    expect(toolEventKind({ ts: 8, event: 'tool_done', tool: 'Grep' })).toBe('other')
    expect(toolEventKind({ ts: 9, event: 'tool_done', tool: 'Bash' })).toBe('shell')
  })

  it('returns null for non-tool events', () => {
    expect(toolEventKind({ ts: 1, event: 'node_start', node: 'a' })).toBeNull()
    expect(toolEventKind({ ts: 2, event: 'session_start', pipeline: '', cli: 'opencode' })).toBeNull()
  })
})

describe('collectTouchedFiles', () => {
  it('collects tool_start paths deduped in first-occurrence order', () => {
    const files = collectTouchedFiles([
      { ts: 1, event: 'tool_start', tool: 'Read', path: 'src/a.ts' },
      { ts: 2, event: 'tool_start', tool: 'Bash', command: 'ls' },
      { ts: 3, event: 'tool_start', tool: 'Write', path: 'src/b.ts' },
      { ts: 4, event: 'tool_start', tool: 'Read', path: 'src/a.ts' },
      { ts: 5, event: 'tool_done', tool: 'Write' },
    ])
    expect(files).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('returns empty for sessions without file tools', () => {
    expect(collectTouchedFiles(CHAIN.filter(e => e.event === 'session_start'))).toEqual([])
    expect(collectTouchedFiles([{ ts: 1, event: 'tool_start', tool: 'Bash', command: 'ls' }])).toEqual([])
  })
})

describe('currentActivity', () => {
  it('reports the latest event when it is an unpaired tool_start', () => {
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Write', path: 'src/a.ts' }])).toEqual({
      tool: 'Write',
      detail: 'src/a.ts',
    })
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Bash', command: 'pnpm test' }])).toEqual({
      tool: 'Bash',
      detail: 'pnpm test',
    })
    // 既无 path 也无 command 的工具（如 Grep）只报工具名
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Grep' }])).toEqual({
      tool: 'Grep',
      detail: '',
    })
  })

  it('reports idle (null) when the latest event is not a tool_start', () => {
    // 简化判定：最新事件不是 tool_start 即空闲（配对语义见 Sessions.vue 注释）
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Read', path: 'f' }, { ts: 2, event: 'tool_done', tool: 'Read' }])).toBeNull()
    expect(currentActivity([{ ts: 1, event: 'node_start', node: 'a' }])).toBeNull()
    expect(currentActivity([])).toBeNull()
  })
})
