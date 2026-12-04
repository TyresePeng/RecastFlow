import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { applyEvent, emptyRun, type SessionEvent } from '@tyrese_guo_peng/recastflow-core'
import { expect, it, vi } from 'vitest'
import { streamSession } from '../src/session-stream.js'

it('sends deltas after the snapshot, coalesces updates under backpressure, and resyncs on replacement', () => {
  const raw = Object.assign(new EventEmitter(), { write: vi.fn().mockReturnValueOnce(false).mockReturnValue(true) })
  const event = (ts: number): SessionEvent => ({ ts, event: 'tool_start', tool: 'read' })
  let run = applyEvent(emptyRun('s'), event(1))
  const stream = streamSession(raw as unknown as ServerResponse, () => run, true)
  try {
    stream.send()
    for (const ts of [2, 3]) { run = applyEvent(run, event(ts)); stream.send() }
    expect(raw.write).toHaveBeenCalledTimes(1)
    raw.emit('drain')
    const frame = (i: number) => JSON.parse(raw.write.mock.calls[i]![0].slice(6))
    expect(frame(0).events).toEqual([event(1)])
    expect(frame(1)).toMatchObject({ from: 1, events: [event(2), event(3)] })
    run = applyEvent(emptyRun('s'), event(4))
    stream.send()
    expect(frame(2)).toEqual(run)
  } finally { stream.close() }
})
