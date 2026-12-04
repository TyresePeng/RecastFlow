/**
 * useSessionsList 单测：listSessions mock（vi.mock）+ EventSource mock 注入
 * （构造函数参数，同 useSessionStream.test 的桩模式）。覆盖：初始 fetch
 * 填充、连接建立在 fetch 之后（避免旧 fetch 迟到覆盖新帧的竞态）、推送帧
 * 整组覆盖列表、坏帧/非数组载荷跳过、onerror 保留数据仅置 live:false
 * （EventSource 原生自动重连，不做手动退避）、重连后 live 恢复、fetch
 * 失败记录 error 且首帧到达后清除、scope 销毁清理（含 fetch 未决时销毁
 * 不再建流）。
 */
import { flushPromises } from '@vue/test-utils'
import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listSessions, type SessionSummary } from '../lib/api'
import { useSessionsList, type EventSourceCtor, type EventSourceLike } from './useSessionsList'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  listSessions: vi.fn(),
}))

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
function start() {
  const scope = effectScope()
  const api = scope.run(() => useSessionsList(ctor))
  if (api === undefined) throw new Error('scope.run returned undefined')
  return { scope, ...api }
}

function instance(n: number): MockEventSource {
  const inst = MockEventSource.instances[n]
  if (inst === undefined) throw new Error(`no EventSource instance #${n}`)
  return inst
}

const LIST: SessionSummary[] = [
  { id: 'run-2', pipeline: 'demo', cli: 'claude-code', startedAt: 2, nodeStates: { a: 'done' } },
  { id: 'run-1', pipeline: 'other', cli: null, startedAt: 1, nodeStates: { b: 'failed' } },
]

const FRESHER: SessionSummary[] = [
  { id: 'run-3', pipeline: 'demo', cli: 'opencode', startedAt: 3, nodeStates: { a: 'running' } },
  ...LIST,
]

beforeEach(() => {
  MockEventSource.instances = []
  vi.mocked(listSessions).mockReset().mockResolvedValue(LIST)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useSessionsList', () => {
  it('fetches the initial list and opens the global stream after the fetch resolves', async () => {
    let resolveFetch!: (v: SessionSummary[]) => void
    vi.mocked(listSessions).mockImplementation(
      () => new Promise<SessionSummary[]>((resolve) => { resolveFetch = resolve }),
    )
    const { sessions, live } = start()
    await flushPromises()
    // fetch 在前：未决时不建流——先 REST 填充再订阅，杜绝慢 fetch 迟到
    // 用旧快照覆盖流已推送的新帧（快照流无序号，晚到的 REST 响应无法判新）
    expect(MockEventSource.instances).toHaveLength(0)
    resolveFetch(LIST)
    await flushPromises()
    expect(sessions.value).toEqual(LIST)
    expect(MockEventSource.instances).toHaveLength(1)
    expect(instance(0).url).toBe('/api/sessions/stream')
    expect(live.value).toBe(false) // onopen 前不算实时
  })

  it('overwrites the list with each pushed snapshot frame', async () => {
    const { sessions } = start()
    await flushPromises()
    instance(0).emitFrame(FRESHER)
    expect(sessions.value).toEqual(FRESHER)
  })

  it('ignores malformed and non-array frames without losing the current list', async () => {
    const { sessions } = start()
    await flushPromises()
    instance(0).emitFrame('not json{')
    instance(0).emitFrame({ id: 'run-2' }) // 快照流只收数组载荷
    expect(sessions.value).toEqual(LIST)
    instance(0).emitFrame(FRESHER)
    expect(sessions.value).toEqual(FRESHER)
  })

  it('marks live on open and keeps data with live:false on error (native reconnect)', async () => {
    const { sessions, live } = start()
    await flushPromises()
    instance(0).emitOpen()
    expect(live.value).toBe(true)
    instance(0).emitError()
    expect(live.value).toBe(false)
    expect(sessions.value).toEqual(LIST) // 断流不清数据，UI 不闪空
    // EventSource 原生重连成功 → onopen 再次触发 → live 恢复
    instance(0).emitOpen()
    expect(live.value).toBe(true)
    expect(MockEventSource.instances).toHaveLength(1) // 无手动重连建新流
  })

  it('records a fetch failure as error, still opens the stream, and clears the error on the first frame', async () => {
    const boom = new Error('network down')
    vi.mocked(listSessions).mockRejectedValue(boom)
    const { sessions, error } = start()
    await flushPromises()
    expect(error.value).toBe(boom)
    // fetch 失败不阻断流订阅：快照帧到达即恢复数据并清除错误
    expect(MockEventSource.instances).toHaveLength(1)
    instance(0).emitFrame(FRESHER)
    expect(sessions.value).toEqual(FRESHER)
    expect(error.value).toBeNull()
  })

  it('closes the stream on scope disposal', async () => {
    const { scope } = start()
    await flushPromises()
    scope.stop()
    expect(instance(0).closed).toBe(true)
  })

  it('does not open the stream when disposed before the fetch resolves', async () => {
    let resolveFetch!: (v: SessionSummary[]) => void
    vi.mocked(listSessions).mockImplementation(
      () => new Promise<SessionSummary[]>((resolve) => { resolveFetch = resolve }),
    )
    const { scope } = start()
    // fetch 未决时卸载：之后 fetch 落地也不得再建流（无泄漏）
    scope.stop()
    resolveFetch(LIST)
    await flushPromises()
    expect(MockEventSource.instances).toHaveLength(0)
  })
})
