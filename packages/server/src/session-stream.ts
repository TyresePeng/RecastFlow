import type { ServerResponse } from 'node:http'
import type { SessionEvent, SessionRun } from '@tyrese_guo_peng/recastflow-core'

/** Use one cursor per connection; a new connection or rewritten log starts with a snapshot. */
export function streamSession(raw: ServerResponse, getRun: () => SessionRun | undefined, delta: boolean) {
  let cursor = 0
  let last: SessionEvent | undefined
  let blocked = false
  let pending = false
  const write = (frame: string): void => { blocked = !raw.write(frame) }
  function send(): void {
    if (raw.writableEnded || raw.destroyed) return
    if (blocked) { pending = true; return }
    const run = getRun()
    if (!run) {
      cursor = 0
      last = undefined
      if (delta) write('data: {"removed":true}\n\n')
      return
    }
    const { events, ...summary } = run
    const frame = delta && cursor > 0 && events[cursor - 1] === last
      ? { ...summary, from: cursor, events: events.slice(cursor) }
      : run
    cursor = events.length
    last = events.at(-1)
    write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  const drain = (): void => {
    blocked = false
    if (pending) { pending = false; send() }
  }
  raw.on('drain', drain)
  const heartbeat = setInterval(() => {
    if (!blocked && !raw.writableEnded && !raw.destroyed) write(': ping\n\n')
  }, 15_000)
  return { send, close: () => { clearInterval(heartbeat); raw.off('drain', drain) } }
}
