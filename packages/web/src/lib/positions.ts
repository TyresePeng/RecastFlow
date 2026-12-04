/**
 * @file 画布坐标的 localStorage 持久化（Plan 4 锁定决策：坐标不入 DSL，
 * 仅存浏览器侧）。key 为 `caesarflow.pos.<pipelineName>`——pipeline 名即
 * 命名空间，不同 pipeline 的坐标互不串扰。
 *
 * 容错姿态：读取遇到损坏 JSON / 非对象形态一律降级为空对象（用户手工污染
 * localStorage 不该拖垮画布首屏）；保存为整键覆写。SPA 形态无需 SSR 守卫。
 */

/** 图层节点坐标的持久化形态（与 GraphNode.position 同构）。 */
export type NodePosition = { x: number; y: number }

/** 存储键名（pipeline 名即命名空间）。 */
function storageKey(pipelineName: string): string {
  return `caesarflow.pos.${pipelineName}`
}

/** 判定未知形态是否为合法坐标表（键 → {x,y}）。 */
function isPositionMap(value: unknown): value is Record<string, NodePosition> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(
    (p) => typeof p === 'object' && p !== null && typeof (p as NodePosition).x === 'number' && typeof (p as NodePosition).y === 'number',
  )
}

/**
 * 读取 pipeline 的持久化坐标；键缺失 / JSON 损坏 / 形状非法 → {}。
 */
export function loadPositions(pipelineName: string): Record<string, NodePosition> {
  try {
    const raw = localStorage.getItem(storageKey(pipelineName))
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    return isPositionMap(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 保存 pipeline 的坐标表（整键覆写）。keepIds 提供时（当前图节点 id 集合），
 * 遗留条目（已被删除的节点）与不在 keepIds 内的新条目一并裁剪——被删节点
 * 的陈旧坐标不会跨会话残留。
 */
export function savePositions(pipelineName: string, positions: Record<string, NodePosition>, keepIds?: string[]): void {
  const filtered = keepIds === undefined
    ? positions
    : Object.fromEntries(Object.entries(positions).filter(([id]) => keepIds.includes(id)))
  localStorage.setItem(storageKey(pipelineName), JSON.stringify(filtered))
}
