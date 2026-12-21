import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@recastflow/core'
import { collectTouchedFiles, currentActivity, toolEventKind } from './observe'

/** 典型观察会话：tool 事件噪音 + 两个 subagent 节点首现。 */
const CHAIN: SessionEvent[] = [
  { ts: 1, event: 'session_start', pipeline: '', cli: 'claude-code' },
  { ts: 2, event: 'tool_start', tool: 'Bash', command: 'pnpm test' },
  { ts: 3, event: 'node_start', node: 'research' },
  { ts: 4, event: 'tool_start', tool: 'Write', path: 'src/a.ts' },
  { ts: 5, event: 'node_start', node: 'implement' },
  { ts: 6, event: 'node_done', node: 'research' },
]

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
      title: '写入文件',
      detail: 'src/a.ts',
    })
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Bash', command: 'pnpm test' }])).toEqual({
      title: '执行命令',
      detail: 'pnpm test',
    })
    // 没有参数摘要的工具仍显示动作名称。
    expect(currentActivity([{ ts: 1, event: 'tool_start', tool: 'Grep' }])).toEqual({
      title: '搜索内容',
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
