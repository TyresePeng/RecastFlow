/**
 * SSE 会话流 composable：/sessions 详情页实时订阅
 * `/api/sessions/:id/stream` 的封装（首帧快照，后续追加事件）。
 *
 * 行为约定（对应 Plan 4 Task 5）：
 * - watch sessionId（sync）→ 关旧连接开新连接；null = 未选中会话，不连接
 *   并清空 run；会话切换时 run 置空等待首帧。
 * - onopen → connected 置真、重试计数归零；onmessage → guarded
 *   JSON.parse（坏帧/非对象帧静默跳过——追加日志前向兼容语义）。
 * - onerror → 立即关闭并指数退避重连（1s/2s/4s/8s/16s，上限 5 次），
 *   超限停止（connected 保持 false）；重连保留最后已知 run（UI 不闪空）。
 * - EventSource 构造函数注入（缺省 window.EventSource）便于测试 mock；
 *   sessionId 变更/scope 销毁（组件卸载）→ 关连接 + 清 pending timer，
 *   无泄漏。
 */
import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { SessionRun } from '@tyrese_guo_peng/recastflow-core'

/**
 * composable 依赖的最小 EventSource 面：handler 签名与 DOM lib 的
 * EventSource 对齐（this + 事件参数），使真实 window.EventSource 无需
 * 断言即可注入，mock 类实现同面即可替换。
 */
export type EventSourceLike = {
  onopen: ((this: EventSource, ev: Event) => unknown) | null
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null
  onerror: ((this: EventSource, ev: Event) => unknown) | null
  close(): void
}

export type EventSourceCtor = new (url: string) => EventSourceLike

/** 重连退避基数与上限：1s 起步翻倍，最多 5 次重连尝试。 */
const RECONNECT_BASE_MS = 1_000
const MAX_RECONNECTS = 5

export function useSessionStream(
  sessionId: Ref<string | null>,
  eventSourceImpl: EventSourceCtor = window.EventSource,
  projectId?: Ref<string | undefined>,
) {
  /** 最近一帧快照（SessionRun）；未连接/坏帧时保持上次已知值或 null。 */
  const run = ref<SessionRun | null>(null)
  /** 连接是否处于打开状态（onopen 置真，onerror/切换置假）。 */
  const connected = ref(false)
  const recentEvents = ref<{ start: number; end: number }[]>([])
  const highlightTimers = new Set<ReturnType<typeof setTimeout>>()

  function clearHighlight(): void {
    highlightTimers.forEach(timer => clearTimeout(timer))
    highlightTimers.clear()
    recentEvents.value = []
  }

  let source: EventSourceLike | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let attempts = 0

  /** 关闭当前连接并清掉 pending 重连 timer（幂等）。 */
  function closeCurrent(): void {
    clearHighlight()
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (source !== null) {
      source.close()
      source = null
    }
  }

  /** data 帧 → guarded 解析：坏 JSON/非对象载荷静默丢弃，不中断订阅。 */
  function onFrame(e: MessageEvent, isLiveUpdate: boolean): boolean {
    if (typeof e.data !== 'string') return false
    try {
      const parsed: unknown = JSON.parse(e.data)
      if (typeof parsed === 'object' && parsed !== null && 'removed' in parsed && parsed.removed === true) {
        run.value = null
        clearHighlight()
        return false
      }
      if (typeof parsed !== 'object' || parsed === null || !('events' in parsed) || !Array.isArray(parsed.events)) return false
      const start = run.value?.events.length ?? 0
      const { from, ...next } = parsed as SessionRun & { from?: number }
      if (from !== undefined && (!run.value || start !== from || next.id !== run.value.id)) return false
      if (from !== undefined) next.events = [...run.value!.events, ...next.events]
      const end = next.events.length
      if (end < start) clearHighlight()
      if (isLiveUpdate && end > start) {
        recentEvents.value.push({ start, end })
        const timer = setTimeout(() => {
          highlightTimers.delete(timer)
          recentEvents.value.shift()
        }, 1000)
        highlightTimers.add(timer)
      }
      run.value = next
      return true
    } catch {
      // 坏帧跳过——SSE 快照流容忍脏数据
      return false
    }
  }

  /** 建立连接（新会话与重连共用；重连不清 run，保留最后已知快照）。 */
  function connect(id: string): void {
    closeCurrent()
    connected.value = false
    const project = projectId?.value
    const query = project === undefined ? '?delta=1' : `?projectId=${encodeURIComponent(project)}&delta=1`
    const es = new eventSourceImpl(`/api/sessions/${encodeURIComponent(id)}/stream${query}`)
    source = es
    // 会话归属守卫：切换后旧连接的迟到回调（帧/open/error）一律丢弃，
    // 不得触碰 connected/attempts/run——尤其 id 可能切回旧值（s1→s2→s1），
    // 仅靠 sessionId 判等会让旧连接冒充新连接的状态。
    const owned = (): boolean => sessionId.value === id && projectId?.value === project && source === es
    es.onopen = () => {
      if (!owned()) return
      connected.value = true
      attempts = 0
    }
    let receivedSnapshot = false
    es.onmessage = (e: MessageEvent) => {
      if (!owned()) return
      if (onFrame(e, receivedSnapshot && connected.value)) receivedSnapshot = true
    }
    es.onerror = () => {
      if (!owned()) return
      clearHighlight()
      connected.value = false
      es.close()
      if (source === es) source = null
      attempts++
      if (attempts > MAX_RECONNECTS) return // 超限放弃，停止重连
      timer = setTimeout(() => {
        timer = null
        // 会话可能已切换：只为仍在订阅中的会话重连
        if (sessionId.value === id) connect(id)
      }, RECONNECT_BASE_MS * 2 ** (attempts - 1))
    }
  }

  watch(
    () => [sessionId.value, projectId?.value] as const,
    ([id]) => {
      closeCurrent()
      if (id === null) {
        run.value = null
        connected.value = false
        return
      }
      run.value = null // 新会话：等首帧，不展示旧会话残留
      attempts = 0
      connect(id)
    },
    { immediate: true, flush: 'sync' },
  )

  /** 手动停止（组件卸载由 onScopeDispose 自动触发，同一清理逻辑）。 */
  function stop(): void {
    closeCurrent()
    connected.value = false
  }
  onScopeDispose(stop)

  return { run, connected, recentEvents, stop }
}
