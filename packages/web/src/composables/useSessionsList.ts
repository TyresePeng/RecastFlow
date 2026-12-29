/**
 * 全局会话列表流 composable：/sessions 列表页实时化封装，订阅
 * `GET /api/sessions/stream`（连接即推全量列表快照，任何会话变更重推）。
 *
 * 行为约定（对应 Plan 5 Task 4）：
 * - 先 listSessions() 填充列表，fetch 落地后才开 EventSource——串行而非
 *   并行：慢 fetch 的旧快照若迟到会覆盖流已推送的新帧（快照帧无序号可判
 *   新旧），先 REST 后订阅从时序上杜绝该竞态；fetch 失败也照样订阅（流
 *   快照可独立恢复数据）。
 * - onmessage → guarded JSON.parse：坏 JSON/非数组载荷静默跳过（快照流
 *   容忍脏数据，语义同 useSessionStream）；有效帧整组覆盖列表（server 推
 *   快照而非增量，客户端无状态）。
 * - onerror → live 置 false 并保留现有数据（UI 不闪空），**不做手动重连**
 *   ——列表流 url 恒定，EventSource 原生自动重连（浏览器内建退避）足够，
 *   再叠 useSessionStream 式手动退避会双重建流互相打架（详情流需要手动
 *   重连是因为换会话必须关旧开新，列表流无此需求）。重连成功后 onopen
 *   再次触发，live 恢复 true。
 * - EventSource 构造函数注入（缺省 window.EventSource）便于测试 mock；
 *   scope 销毁（组件卸载）关连接；fetch 未决时销毁则放弃建流，无泄漏。
 *   项目切换走 App 的 epoch remount：视图整棵卸载重建，本 composable 随
 *   之重跑挂载链（重新 fetch + 建流指向新激活根），无需额外处理。
 */
import { onScopeDispose, ref } from 'vue'
import { listSessions, type SessionSummary } from '../lib/api'
import type { EventSourceCtor, EventSourceLike } from './useSessionStream'

// 类型面再导出：本模块是 EventSource 消费方，注入参数的形状随用随取
export type { EventSourceCtor, EventSourceLike }

export function useSessionsList(eventSourceImpl: EventSourceCtor = window.EventSource) {
  /** 会话列表（快照整组覆盖：REST 初始填充与流帧共用同一事实源）。 */
  const sessions = ref<SessionSummary[]>([])
  /** 流连接是否处于打开状态（onopen 置真，onerror 置假）。 */
  const live = ref(false)
  const loading = ref(true)
  /** 初始 fetch 的失败原因（原始错误，视图层 describeError 归一展示）；有效帧到达即清除。 */
  const error = ref<unknown>(null)

  let source: EventSourceLike | null = null
  let disposed = false

  /** data 帧 → guarded 解析：坏 JSON/非数组载荷静默丢弃，不中断订阅。 */
  function onFrame(e: MessageEvent): void {
    if (typeof e.data !== 'string') return
    try {
      const parsed: unknown = JSON.parse(e.data)
      if (Array.isArray(parsed)) {
        sessions.value = parsed as SessionSummary[]
        error.value = null
      }
    } catch {
      // 坏帧跳过——SSE 快照流容忍脏数据
    }
  }

  function connect(): void {
    if (disposed || source !== null) return
    const es = new eventSourceImpl('/api/sessions/stream')
    source = es
    es.onopen = () => {
      live.value = true
    }
    es.onmessage = (e: MessageEvent) => {
      onFrame(e)
    }
    es.onerror = () => {
      // 保留现有数据；原生自动重连，这里只标记状态位
      live.value = false
    }
  }

  function stop(): void {
    disposed = true
    if (source !== null) {
      source.close()
      source = null
    }
  }
  onScopeDispose(stop)

  async function refreshAndConnect(): Promise<void> {
    try {
      sessions.value = await listSessions()
    } catch (e) {
      error.value = e
    } finally {
      loading.value = false
    }
    connect()
  }
  void refreshAndConnect()

  return { sessions, live, loading, error, stop }
}
