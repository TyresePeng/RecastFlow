import { describe, expect, it } from 'vitest'
import { captureToPipeline } from '../src/capture.js'
import { loadPipeline } from '../src/loader.js'
import type { SessionEvent } from '../src/session.js'

// 事件构造助手：capture 只关心 event 种类 / node 名 / 首现顺序，ts 递增即可
let seq = 0
const start = (node: string): SessionEvent => ({ ts: ++seq, event: 'node_start', node })
const tool = (name: string): SessionEvent => ({ ts: ++seq, event: 'tool_start', tool: name })
const sessionStart = (): SessionEvent => ({
  ts: ++seq, event: 'session_start', pipeline: '', cli: 'opencode',
})

describe('captureToPipeline', () => {
  it('builds main -> first-appearance agent chain from node_start events', () => {
    seq = 0
    const r = captureToPipeline(
      [sessionStart(), tool('Write'), start('specify'), tool('Bash'), start('implement')],
      { name: 'observed' },
    )
    expect(r.warnings).toEqual([])
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.name).toBe('observed')
    expect(loaded.pipeline.targets).toEqual(['claude-code'])
    expect(loaded.pipeline.nodes).toEqual([
      { id: 'main', type: 'command', command: "echo 'start'" },
      { id: 'specify', type: 'agent' },
      { id: 'implement', type: 'agent' },
    ])
    expect(loaded.pipeline.edges).toEqual([['main', 'specify'], ['specify', 'implement']])
  })

  it('emits yaml with trailing newline and skeleton field order', () => {
    seq = 0
    const r = captureToPipeline([start('a')], { name: 'order-check' })
    expect(r.yaml.endsWith('\n')).toBe(true)
    const order = ['apiVersion:', 'name:', 'targets:', 'nodes:', 'edges:']
      .map(k => r.yaml.indexOf(k))
    expect(order).toEqual([...order].sort((x, y) => x - y))
    expect(order.every(i => i >= 0)).toBe(true)
  })

  it('produces a single main skeleton for pure tool-flow sessions', () => {
    seq = 0
    const r = captureToPipeline(
      [tool('Read'), tool('Write'), { ts: ++seq, event: 'tool_done', tool: 'Write' }],
      { name: 'tools-only' },
    )
    expect(r.warnings).toEqual([])
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes).toEqual([
      { id: 'main', type: 'command', command: "echo 'start'" },
    ])
    expect(loaded.pipeline.edges).toEqual([])
  })

  it('deduplicates repeated node_start events keeping first-appearance order', () => {
    seq = 0
    const r = captureToPipeline(
      [start('a'), start('b'), start('a'), start('b'), start('c')],
      { name: 'dup' },
    )
    expect(r.warnings).toEqual([])
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'a', 'b', 'c'])
    expect(loaded.pipeline.edges).toEqual([
      ['main', 'a'], ['a', 'b'], ['b', 'c'],
    ])
  })

  it('ignores gate, node_done and node_failed events', () => {
    seq = 0
    const r = captureToPipeline(
      [
        start('a'),
        { ts: ++seq, event: 'node_done', node: 'a' },
        { ts: ++seq, event: 'gate_wait', node: 'approval' },
        { ts: ++seq, event: 'gate_pass', node: 'approval' },
        { ts: ++seq, event: 'node_failed', node: 'broken' },
      ],
      { name: 'gate-ignored' },
    )
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'a'])
  })

  it('sanitizes uppercase and spaces in node names with a warning', () => {
    seq = 0
    const r = captureToPipeline([start('Fix Bug')], { name: 'sanitize-upper' })
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'fix-bug'])
    expect(r.warnings).toEqual(['node "Fix Bug" sanitized to "fix-bug"'])
  })

  it('sanitizes symbols by mapping them to hyphens and collapsing runs', () => {
    seq = 0
    const r = captureToPipeline([start('code/review!!')], { name: 'sanitize-symbols' })
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'code-review'])
    expect(r.warnings).toEqual(['node "code/review!!" sanitized to "code-review"'])
  })

  it('falls back to agent-N when sanitizing yields an empty or digit-leading id', () => {
    seq = 0
    const r = captureToPipeline([start('!!!'), start('3d Render')], { name: 'sanitize-fallback' })
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'agent-1', 'agent-2'])
    expect(r.warnings).toEqual([
      'node "!!!" sanitized to "agent-1"',
      'node "3d Render" sanitized to "agent-2"',
    ])
  })

  it('appends an ordinal when two names normalize to the same id', () => {
    seq = 0
    const r = captureToPipeline([start('Fix Bug'), start('fix bug')], { name: 'conflict' })
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'fix-bug', 'fix-bug-2'])
    expect(r.warnings).toEqual([
      'node "Fix Bug" sanitized to "fix-bug"',
      'node "fix bug" sanitized to "fix-bug"',
      'node "fix bug" deduplicated to "fix-bug-2"',
    ])
  })

  it('deduplicates an agent named main against the fixed main node', () => {
    seq = 0
    const r = captureToPipeline([start('main')], { name: 'main-collision' })
    const loaded = loadPipeline(r.yaml)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.pipeline.nodes.map(n => n.id)).toEqual(['main', 'main-2'])
    expect(loaded.pipeline.edges).toEqual([['main', 'main-2']])
    expect(r.warnings).toEqual(['node "main" deduplicated to "main-2"'])
  })

  it('throws when the generated yaml fails loadPipeline self-check', () => {
    // name 由调用方保证合法；本函数不单独校验，但自校验兜底绝不放行非法 DSL
    expect(() => captureToPipeline([], { name: 'BAD NAME' }))
      .toThrowError(/invalid pipeline/)
  })
})
