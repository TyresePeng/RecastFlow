import { describe, expect, it } from 'vitest'
import {
  applyEvent,
  deriveSessionStatus,
  emptyRun,
  parseSessionFile,
  sessionLastEventAt,
} from '../src/session.js'

describe('derived session summary', () => {
  it('is unknown without valid events and exposes no fabricated event time', () => {
    const run = emptyRun('empty')
    expect(deriveSessionStatus(run)).toBe('unknown')
    expect(sessionLastEventAt(run)).toBeNull()
  })

  it('derives running, blocked and failed from actual activity', () => {
    let run = applyEvent(emptyRun('s'), { ts: 1, event: 'session_start', pipeline: 'p', cli: 'claude-code' })
    expect(deriveSessionStatus(run)).toBe('running')
    run = applyEvent(run, { ts: 2, event: 'gate_wait', node: 'review' })
    expect(deriveSessionStatus(run)).toBe('blocked')
    run = applyEvent(run, { ts: 3, event: 'node_failed', node: 'review' })
    expect(deriveSessionStatus(run)).toBe('failed')
    expect(sessionLastEventAt(run)).toBe(3)
  })

  it('never guesses done merely because every known node is done', () => {
    let run = applyEvent(emptyRun('s'), { ts: 1, event: 'node_start', node: 'a' })
    run = applyEvent(run, { ts: 2, event: 'node_done', node: 'a' })
    expect(deriveSessionStatus(run)).toBe('running')
  })

  it('requires and honors an explicit session terminal event', () => {
    let run = applyEvent(emptyRun('s'), { ts: 1, event: 'node_start', node: 'a' })
    run = applyEvent(run, { ts: 2, event: 'node_done', node: 'a' })
    run = applyEvent(run, { ts: 3, event: 'session_end' })
    expect(deriveSessionStatus(run)).toBe('done')
    expect(sessionLastEventAt(run)).toBe(3)

    const failed = applyEvent(emptyRun('f'), { ts: 4, event: 'session_end', status: 'failed' })
    expect(deriveSessionStatus(failed)).toBe('failed')
  })

  it('parses terminal events through the normal tolerant JSONL path', () => {
    const events = parseSessionFile([
      JSON.stringify({ ts: 1, event: 'session_done' }),
      JSON.stringify({ ts: 2, event: 'session_failed', error: 'boom' }),
    ].join('\n'))
    expect(events.map((event) => event.event)).toEqual(['session_done', 'session_failed'])
  })

  it('session_active after a terminal event revives the run back to running', () => {
    // 观察模式生命周期：session_end（回合结束）后用户继续提问 → busy 复活
    const ended = applyEvent(emptyRun('r'), { ts: 1, event: 'session_end', status: 'done' })
    expect(deriveSessionStatus(ended)).toBe('done')
    const revived = applyEvent(ended, { ts: 2, event: 'session_active' })
    expect(deriveSessionStatus(revived)).toBe('running')
    // 再次结束则回到终态；session_active 之前的旧终态不再影响
    const reended = applyEvent(revived, { ts: 3, event: 'session_end', status: 'done' })
    expect(deriveSessionStatus(reended)).toBe('done')
  })

  it('session_active survives the tolerant JSONL round-trip (forward-compat readers accept it)', () => {
    const events = parseSessionFile([
      JSON.stringify({ ts: 1, event: 'session_end', status: 'done' }),
      JSON.stringify({ ts: 2, event: 'session_active' }),
    ].join('\n'))
    expect(events.map((event) => event.event)).toEqual(['session_end', 'session_active'])
    let run = emptyRun('x')
    for (const event of events) run = applyEvent(run, event)
    expect(deriveSessionStatus(run)).toBe('running')
  })
})
