import { describe, expect, it } from 'vitest'
import {
  applyEvent,
  emptyRun,
  parseSessionFile,
  sessionEventSchema,
} from '../src/session.js'

// 事件 schema 白名单行为：已知六个变体接受、未知 event 值拒绝
describe('sessionEventSchema', () => {
  it('accepts known events', () => {
    const r = sessionEventSchema.safeParse({
      ts: 1, event: 'node_start', node: 'a',
    })
    expect(r.success).toBe(true)
  })

  it('rejects unknown event types', () => {
    const r = sessionEventSchema.safeParse({ ts: 1, event: 'boom' })
    expect(r.success).toBe(false)
  })

  // Plan 6 观察模式工具流事件（锁定决策：只含工具名+元数据，无对话/文件内容）
  it('accepts tool_start with full metadata (path + command)', () => {
    const r = sessionEventSchema.safeParse({
      ts: 1, event: 'tool_start', tool: 'Write', path: 'src/a.ts', command: 'echo hi',
    })
    expect(r.success).toBe(true)
  })

  it('accepts minimal tool_start (tool only)', () => {
    const r = sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: 'Grep' })
    expect(r.success).toBe(true)
  })

  // tool 名是 web 时间线徽标与「正在做什么」摘要的展示键，空串会让配对失效
  it('rejects tool_start with empty tool name', () => {
    const r = sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: '' })
    expect(r.success).toBe(false)
  })

  it('accepts tool_done', () => {
    const r = sessionEventSchema.safeParse({ ts: 2, event: 'tool_done', tool: 'Write' })
    expect(r.success).toBe(true)
  })

  // observer 会话没有 pipeline 归属：空串是合法值（行为钉住，防止未来误加 min(1)）
  it('accepts session_start with empty pipeline (observer session)', () => {
    const r = sessionEventSchema.safeParse({
      ts: 1, event: 'session_start', pipeline: '', cli: 'opencode',
    })
    expect(r.success).toBe(true)
  })

  it('rejects tool_start with empty path/command', () => {
    expect(sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: 'Write', path: '' }).success).toBe(false)
    expect(sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: 'Bash', command: '' }).success).toBe(false)
  })

  it('rejects tool_start with metadata over the defensive limit (4096)', () => {
    const huge = 'x'.repeat(4097)
    expect(sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: 'Bash', command: huge }).success).toBe(false)
    expect(sessionEventSchema.safeParse({ ts: 1, event: 'tool_start', tool: 'Write', path: huge }).success).toBe(false)
  })

  it('rejects tool_done with empty tool name', () => {
    const r = sessionEventSchema.safeParse({ ts: 2, event: 'tool_done', tool: '' })
    expect(r.success).toBe(false)
  })

  // 写入方违反截断契约（超长 command 落盘）时，宽容解析整行丢弃该事件——
  // 阻断全量命令经内存/SSE/UI 放大隐私边界失效的影响面
  it('parseSessionFile drops an over-limit tool_start line entirely', () => {
    const huge = 'y'.repeat(5000)
    const events = parseSessionFile([
      JSON.stringify({ ts: 1, event: 'tool_start', tool: 'Bash', command: 'ls' }),
      JSON.stringify({ ts: 2, event: 'tool_start', tool: 'Bash', command: huge }),
    ].join('\n'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ ts: 1, tool: 'Bash' })
  })
})

// reducer 状态机迁移（node/gate 事件 → NodeState）与纯度（immutable 追加）
describe('applyEvent reducer', () => {
  const pid = 'feature-dev'

  it('session_start sets pipeline and cli', () => {
    let run = emptyRun('s1')
    run = applyEvent(run, { ts: 1, event: 'session_start', pipeline: pid, cli: 'claude-code' })
    expect(run.pipeline).toBe(pid)
    expect(run.cli).toBe('claude-code')
    expect(run.startedAt).toBe(1)
  })

  it('node_start -> running, node_done -> done', () => {
    let run = emptyRun('s1')
    run = applyEvent(run, { ts: 2, event: 'node_start', node: 'spec' })
    expect(run.nodeStates['spec']).toBe('running')
    run = applyEvent(run, { ts: 3, event: 'node_done', node: 'spec' })
    expect(run.nodeStates['spec']).toBe('done')
  })

  it('gate_wait -> blocked, gate_pass -> done', () => {
    let run = emptyRun('s1')
    run = applyEvent(run, { ts: 1, event: 'gate_wait', node: 'review' })
    expect(run.nodeStates['review']).toBe('blocked')
    run = applyEvent(run, { ts: 2, event: 'gate_pass', node: 'review' })
    expect(run.nodeStates['review']).toBe('done')
  })

  it('node_failed -> failed', () => {
    let run = emptyRun('s1')
    run = applyEvent(run, { ts: 1, event: 'node_start', node: 'x' })
    run = applyEvent(run, { ts: 2, event: 'node_failed', node: 'x' })
    expect(run.nodeStates['x']).toBe('failed')
  })

  it('events appended immutably (reducer purity)', () => {
    const run = emptyRun('s1')
    const next = applyEvent(run, { ts: 1, event: 'node_start', node: 'a' })
    expect(run.events.length).toBe(0)
    expect(run.nodeStates).toEqual({})
    expect(next.events.length).toBe(1)
  })

  // 工具流与节点状态完全正交：节点状态机只由节点级事件驱动，
  // tool 事件只追加进时间线，且不影响后续节点事件的折叠
  it('tool events leave nodeStates untouched, events appended', () => {
    let run = emptyRun('s1')
    run = applyEvent(run, { ts: 1, event: 'session_start', pipeline: pid, cli: 'claude-code' })
    run = applyEvent(run, { ts: 2, event: 'tool_start', tool: 'Bash', command: 'ls -la' })
    run = applyEvent(run, { ts: 3, event: 'tool_done', tool: 'Bash' })
    expect(run.nodeStates).toEqual({})
    expect(run.pipeline).toBe(pid)
    expect(run.cli).toBe('claude-code')
    expect(run.startedAt).toBe(1)
    expect(run.events.length).toBe(3)
    run = applyEvent(run, { ts: 4, event: 'node_start', node: 'impl' })
    expect(run.nodeStates['impl']).toBe('running')
  })
})

// JSONL 宽容解析：坏行（空白/非 JSON/shape 不符）逐行丢弃，不中断整份文件
describe('parseSessionFile', () => {
  it('parses jsonl skipping blank/corrupt lines', () => {
    const text = [
      JSON.stringify({ ts: 1, event: 'session_start', pipeline: 'p', cli: 'claude-code' }),
      '',
      'not json',
      JSON.stringify({ ts: 2, event: 'node_start', node: 'a' }),
    ].join('\n')
    const events = parseSessionFile(text)
    expect(events.length).toBe(2)
  })

  // 回归防护：CRLF 文件按 \n 切分后行尾残留 \r，trim 必须清除，
  // 否则跨平台（Windows 产生）的会话文件会被整份解析失败
  it('handles CRLF line endings', () => {
    const text = [
      JSON.stringify({ ts: 1, event: 'node_start', node: 'a' }),
      JSON.stringify({ ts: 2, event: 'node_done', node: 'a' }),
    ].join('\r\n')
    expect(parseSessionFile(text).length).toBe(2)
  })

  // 回归防护：JSON 合法但 shape 不符（缺 node 字段）必须由 zod schema
  // 过滤，而非 JSON.parse——事件白名单靠 schema 而非 JSON 语法
  it('filters lines that are valid JSON but wrong shape', () => {
    const text = [
      JSON.stringify({ ts: 1, event: 'node_start' }), // missing node
      JSON.stringify({ ts: 2, event: 'node_start', node: 'a' }),
    ].join('\n')
    expect(parseSessionFile(text).length).toBe(1)
  })

  // 观察会话端到端：空 pipeline 的 session_start + 工具事件全量过宽容解析；
  // 200 字符 command 原样透传（契约：截断只发生在写入方，reader 不动）
  it('parses observer session (empty pipeline + tool events) verbatim', () => {
    const command = 'n'.repeat(200)
    const text = [
      JSON.stringify({ ts: 1, event: 'session_start', pipeline: '', cli: 'opencode' }),
      JSON.stringify({ ts: 2, event: 'tool_start', tool: 'Bash', command, description: 'Check the directory' }),
      JSON.stringify({ ts: 3, event: 'tool_done', tool: 'Bash' }),
    ].join('\n')
    const events = parseSessionFile(text)
    expect(events.length).toBe(3)
    expect(events[1]).toEqual({
      ts: 2, event: 'tool_start', tool: 'Bash', command, description: 'Check the directory',
    })
  })
})
