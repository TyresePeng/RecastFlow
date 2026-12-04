/**
 * useSessionStream 单测：EventSource mock 注入（构造函数参数），覆盖
 * 连接建立/data 帧解析（guarded JSON.parse）/坏帧跳过、指数退避重连
 * （1s/2s/4s/8s/16s、上限 5 次、成功后归零）、sessionId 切换/置空/
 * scope 销毁（unmount）时的连接与 timer 清理。
 */
import { effectScope, ref, type Ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionStream, type EventSourceCtor, type EventSourceLike } from './useSessionStream'

/** EventSource 桩：记录实例与 url，测试手动触发 open/message/error。 */
class MockEventSource implements EventSourceLike {
  static instances: MockEventSource[] = []

  url: string
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  close(): void {
    this.closed = true
  }

  emitOpen(): void {
    this.onopen?.()
  }

  emitFrame(payload: unknown): void {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) } as MessageEvent)
  }

  emitError(): void {
    this.onerror?.()
  }
}

const ctor: EventSourceCtor = MockEventSource

/** 在独立 effectScope 内启动 composable（scope.stop() 等价组件卸载）。 */
function start(id: Ref<string | null>) {
  const scope = effectScope()
  const api = scope.run(() => useSessionStream(id, ctor))
  if (api === undefined) throw new Error('scope.run returned undefined')
  return { scope, ...api }
}

function instance(n: number): MockEventSource {
  const inst = MockEventSource.instances[n]
  if (inst === undefined) throw new Error(`no EventSource instance #${n}`)
  return inst
}

const RUN = { id: 's1', pipeline: 'demo', cli: null, startedAt: 1, nodeStates: {}, events: [] }

beforeEach(() => {
  MockEventSource.instances = []
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useSessionStream', () => {
  it('does not connect while sessionId is null', () => {
    const id = ref<string | null>(null)
    const { connected } = start(id)
    expect(MockEventSource.instances).toHaveLength(0)
    expect(connected.value).toBe(false)
  })

  it('opens the stream for the session and applies data frames', () => {
    const id = ref<string | null>('s1')
    const { run, connected } = start(id)
    expect(MockEventSource.instances).toHaveLength(1)
    expect(instance(0).url).toBe('/api/sessions/s1/stream?delta=1')
    expect(run.value).toBeNull()
    instance(0).emitOpen()
    expect(connected.value).toBe(true)
    instance(0).emitFrame(RUN)
    expect(run.value).toEqual(RUN)
    expect(run.value?.id).toBe('s1')
  })

  it('ignores malformed and non-object frames without throwing', () => {
    const id = ref<string | null>('s1')
    const { run } = start(id)
    instance(0).emitFrame('not json{')
    expect(run.value).toBeNull()
    instance(0).emitFrame(42)
    expect(run.value).toBeNull()
    instance(0).emitFrame(RUN)
    expect(run.value).toEqual(RUN)
  })

  it('highlights live additions only, clearing after a second and skipping reconnect history', () => {
    const { recentEvents, scope } = start(ref('s1'))
    const frame = (length: number) => ({ ...RUN, events: Array.from({ length }, (_, ts) => ({ event: 'tool_start', ts })) })
    instance(0).emitOpen()
    instance(0).emitFrame(frame(2))
    expect(recentEvents.value).toEqual([])
    instance(0).emitFrame(frame(4))
    expect(recentEvents.value).toEqual([{ start: 2, end: 4 }])
    vi.advanceTimersByTime(500)
    instance(0).emitFrame(frame(5))
    vi.advanceTimersByTime(500)
    expect(recentEvents.value).toEqual([{ start: 4, end: 5 }])
    instance(0).emitError()
    expect(recentEvents.value).toEqual([])
    vi.advanceTimersByTime(1000)
    instance(1).emitOpen()
    instance(1).emitFrame(frame(6))
    expect(recentEvents.value).toEqual([])
    scope.stop()
  })

  it('closes the previous stream and opens a new one when the session changes', () => {
    const id = ref<string | null>('s1')
    start(id)
    id.value = 's2'
    expect(instance(0).closed).toBe(true)
    expect(MockEventSource.instances).toHaveLength(2)
    expect(instance(1).url).toBe('/api/sessions/s2/stream?delta=1')
    // 旧实例迟到的 error 不再为旧会话安排重连
    instance(0).emitError()
    vi.advanceTimersByTime(60_000)
    expect(MockEventSource.instances).toHaveLength(2)
  })

  it('ignores stale frames and errors from a previous session connection', () => {
    const id = ref<string | null>('s1')
    const { run, connected } = start(id)
    instance(0).emitOpen()
    instance(0).emitFrame(RUN)
    id.value = 's2'
    instance(1).emitOpen()
    expect(connected.value).toBe(true)
    // 旧连接迟到的帧：不得写入新会话的 run
    instance(0).emitFrame({ ...RUN, id: 's1-stale' })
    expect(run.value).toBeNull()
    // 旧连接迟到的 error：不动 connected / attempts（无重连实例产生）
    instance(0).emitError()
    expect(connected.value).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(MockEventSource.instances).toHaveLength(2)
    // 新连接的帧照常生效
    instance(1).emitFrame({ ...RUN, id: 's2' })
    expect(run.value?.id).toBe('s2')
  })

  it('resets state when sessionId becomes null', () => {
    const id = ref<string | null>('s1')
    const { run, connected } = start(id)
    instance(0).emitOpen()
    instance(0).emitFrame(RUN)
    id.value = null
    expect(instance(0).closed).toBe(true)
    expect(connected.value).toBe(false)
    expect(run.value).toBeNull()
  })

  it('reconnects with exponential backoff 1s/2s/4s/8s/16s after errors', () => {
    const id = ref<string | null>('s1')
    const { connected } = start(id)
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000]
    let elapsed = 0
    for (const delay of delays) {
      const before = MockEventSource.instances.length
      instance(before - 1).emitError()
      expect(connected.value).toBe(false)
      expect(instance(before - 1).closed).toBe(true)
      vi.advanceTimersByTime(delay - 1)
      expect(MockEventSource.instances).toHaveLength(before)
      vi.advanceTimersByTime(1)
      elapsed += delay
      expect(MockEventSource.instances).toHaveLength(before + 1)
    }
    expect(elapsed).toBe(31_000)
  })

  it('stops reconnecting after five failed attempts', () => {
    const id = ref<string | null>('s1')
    start(id)
    // 初始连接 + 5 次重连 = 6 个实例；第 6 个再错即放弃
    for (let i = 0; i < 5; i++) {
      const before = MockEventSource.instances.length
      instance(before - 1).emitError()
      vi.advanceTimersByTime(16_000)
      expect(MockEventSource.instances).toHaveLength(before + 1)
    }
    instance(5).emitError()
    vi.advanceTimersByTime(60_000)
    expect(MockEventSource.instances).toHaveLength(6)
  })

  it('resets the backoff counter after a successful (re)connect', () => {
    const id = ref<string | null>('s1')
    start(id)
    instance(0).emitError()
    vi.advanceTimersByTime(1_000)
    instance(1).emitOpen()
    instance(1).emitError()
    // 成功连接后重试计数归零 → 下一次退避重回 1s
    vi.advanceTimersByTime(1_000)
    expect(MockEventSource.instances).toHaveLength(3)
  })

  it('closes the stream and clears pending reconnect timers on scope disposal', () => {
    const id = ref<string | null>('s1')
    const { scope } = start(id)
    instance(0).emitError()
    scope.stop()
    expect(instance(0).closed).toBe(true)
    vi.advanceTimersByTime(60_000)
    expect(MockEventSource.instances).toHaveLength(1)
  })
})
