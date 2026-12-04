/**
 * 会话/节点状态工具：BadgeStatus（五态徽章值域）与列表级状态近似。
 * 精确五态派生（含 done/unknown，需要全量 events）在 core 的
 * deriveSessionStatus——本模块只服务列表/概览的分组计数场景。
 */
import type { SessionSummary } from '../lib/api'

export type BadgeStatus = 'done' | 'failed' | 'running' | 'blocked' | 'unknown'

/**
 * 无活动判定阈值：列表上「运行中」的会话若 lastEventAt 距今超过该时长，
 * 降级为 unknown（空闲/可疑）——进程被 kill -9 等收不到终态事件的退出
 * 方式不会留下 session_end，没有这个降级它们会永远显示运行中。30 分钟：
 * 远大于单次工具调用的正常间隔，又足够快让用户察觉会话已停。
 */
export const STALE_RUNNING_MS = 30 * 60 * 1000

/**
 * 列表级状态：central 模式 server 已派生精确终态（SessionSummary.status，
 * 含 session_end/session_active 生命周期语义）→ 非运行态直接采信；running
 * 再过 lastEventAt 空闲降级（kill -9 等无终态退出的兜底）。status 缺位
 * （单项目旧 server）回退节点状态近似 failed > blocked > running。
 */
export function listStatus(
  s: Pick<SessionSummary, 'nodeStates' | 'status' | 'lastEventAt'>,
  now = Date.now(),
): BadgeStatus {
  if (s.status !== undefined) {
    if (s.status !== 'running') return s.status
    if (s.lastEventAt !== null && s.lastEventAt !== undefined && now - s.lastEventAt > STALE_RUNNING_MS) return 'unknown'
    return 'running'
  }
  const states = Object.values(s.nodeStates)
  if (states.includes('failed')) return 'failed'
  if (states.includes('blocked')) return 'blocked'
  return 'running'
}
