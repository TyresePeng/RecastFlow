/**
 * @file 纯图校验器：对已通过 schema 校验的 Pipeline 做"图语义"检查，
 * 对应设计文档 §3「校验规则（core）」。schema 管形状，这里管图的合法性：
 * id 唯一、边引用存在、无环、无孤儿。输入是已校验的 Pipeline 对象，
 * 不触碰文件系统。
 */
import { normalizeEdge, type Pipeline, type PipelineEdge } from './schema.js'

/**
 * 单条校验结果。
 *
 * - `level`：error 会阻断 loadPipeline（loader.ts 返回 ok:false）；
 *   warning 不阻断，随 ok:true 透传给调用方（CLI 以 console.warn 展示）
 * - `code` 取值与触发场景：
 *   - DUPLICATE_ID：多个节点共用同一 id（error）。重复 id 会让边引用与
 *     运行时状态记录产生歧义，必须阻断。
 *   - DUPLICATE_EDGE：规范化后的 from/to/when 完全相同（error）。旧二元组
 *     与 when 缺省都视为 always；label 只是说明，不能让重复边合法化。
 *   - INVALID_BRANCH：同一节点混用 always 与条件出边（error）。无条件路径会
 *     让成功/失败分支失去意义；同一条件可流向多个不同节点，仍可表达扇出。
 *   - EDGE_UNKNOWN_NODE：边的 from/to 指向未定义的节点（error）。常见于
 *     手改 YAML 时删了节点却忘了删边。
 *   - CYCLE：图存在环，包括自环（error）。pipeline 必须是 DAG——环意味着
 *     执行顺序无法定义，编译出的指令文本会自相矛盾。
 *   - ORPHAN_NODE：节点既无入边也无出边（warning）。可能是编排遗漏，也可能
 *     是用户刻意保留的草稿节点，故只告警不阻断。
 * - `node`：可选，指向问题涉及的节点 id，供 UI 定位标红
 */
export type ValidationIssue = {
  level: 'error' | 'warning'
  code:
    | 'DUPLICATE_ID'
    | 'DUPLICATE_EDGE'
    | 'INVALID_BRANCH'
    | 'EDGE_UNKNOWN_NODE'
    | 'CYCLE'
    | 'ORPHAN_NODE'
  message: string
  node?: string
}

/**
 * DFS 三色标记环检测；返回形成环的节点（任一）。
 *
 * 三色语义：
 * - WHITE：未访问
 * - GRAY：在当前 DFS 递归路径上（"正在访问"）
 * - BLACK：已完成——其整个子树已探索且确认无环
 *
 * 为何 GRAY 期间重访即环：GRAY 节点仍在当前路径上，若又从别的节点走回到它，
 * 说明当前路径已闭合成环；自环（a->a）同理——v === u 时 u 自身就是 GRAY。
 * 反之访问到 BLACK 节点是安全的：该子树已证明无环，直接跳过
 * （这也是复杂度 O(V+E) 的关键，避免指数级重复探索）。
 *
 * 环路径输出：stack 保存当前 DFS 路径；命中 GRAY 节点 v 时，从 v 在 stack 中
 * 首次出现的位置截取到栈顶，即一条环路径（如 [a, b]，消息展示为 a -> b，
 * 不重复闭合点）。找到第一个环即短路返回。
 */
export function findCycle(nodes: string[], edges: PipelineEdge[]): string[] | null {
  const adj = new Map<string, string[]>(nodes.map(n => [n, []]))
  for (const edge of edges) {
    const { from, to } = normalizeEdge(edge)
    adj.get(from)?.push(to)
  }
  const WHITE = 0, GRAY = 1, BLACK = 2
  const color = new Map(nodes.map(n => [n, WHITE]))

  let cycle: string[] | null = null
  const stack: string[] = []
  function dfs(u: string): void {
    if (cycle) return
    color.set(u, GRAY)
    stack.push(u)
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v)
      if (c === GRAY) {
        cycle = stack.slice(stack.indexOf(v))
        return
      }
      if (c === WHITE) dfs(v)
    }
    stack.pop()
    color.set(u, BLACK)
  }
  // 从每个 WHITE 节点起探（图可能不连通，孤儿节点就是独立分量）
  for (const n of nodes) if (color.get(n) === WHITE) dfs(n)
  return cycle
}

/**
 * 图级校验入口。规则按序执行（顺序只影响 issues 输出次序）：
 * 1. id 唯一性（DUPLICATE_ID，error）
 * 2. 重复边（DUPLICATE_EDGE，error）——按规范化后的 from/to/when 判断
 * 3. 分支关系（INVALID_BRANCH，error）——always 不与条件出边混用
 * 4. 边引用存在性（EDGE_UNKNOWN_NODE，error）
 * 5. 环检测（CYCLE，error）——仅在两端都存在的边上做，未知节点天然断环，
 *    避免同一问题被 CYCLE 与 EDGE_UNKNOWN_NODE 双重报告
 * 6. 孤儿节点（ORPHAN_NODE，warning）——单节点图豁免（ids.length === 1 时
 *    唯一节点无边是合法形态）
 */
export function validateGraph(pipeline: Pipeline): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const ids = pipeline.nodes.map(n => n.id)
  const edges = pipeline.edges.map(edge => normalizeEdge(edge))

  // 规则 1：id 唯一性——顺序扫描 + Set 去重，每个重复出现额外报告一次
  //（[a, a, a] 会报两条 DUPLICATE_ID，逐处提示比汇总一次更利于定位）
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) {
      issues.push({
        level: 'error', code: 'DUPLICATE_ID',
        message: `duplicate node id "${id}"`, node: id,
      })
    }
    seen.add(id)
  }

  // 规则 2：重复边。JSON 元组编码避免 from/to 中分隔符造成键碰撞；
  // label 刻意不入键，同一条件换文案仍是同一条边。
  const seenEdges = new Set<string>()
  for (const edge of edges) {
    const key = JSON.stringify([edge.from, edge.to, edge.when])
    if (seenEdges.has(key)) {
      issues.push({
        level: 'error', code: 'DUPLICATE_EDGE',
        message: `duplicate edge ${edge.from} -> ${edge.to} (${edge.when})`,
        node: edge.from,
      })
    }
    seenEdges.add(key)
  }

  // 规则 3：同一节点的无条件出边与条件出边不能并存。always 会在任何结果下
  // 执行，与 on-success/on-failure 同时存在会产生互相矛盾的 prompt 指令。
  const outgoingConditions = new Map<string, Set<string>>()
  for (const edge of edges) {
    const conditions = outgoingConditions.get(edge.from) ?? new Set<string>()
    conditions.add(edge.when)
    outgoingConditions.set(edge.from, conditions)
  }
  for (const [node, conditions] of outgoingConditions) {
    if (conditions.has('always') && conditions.size > 1) {
      issues.push({
        level: 'error', code: 'INVALID_BRANCH',
        message: `node "${node}" mixes always and conditional outgoing edges`,
        node,
      })
    }
  }

  // 规则 4：edge 引用存在性
  const idSet = new Set(ids)
  for (const { from, to } of edges) {
    if (!idSet.has(from) || !idSet.has(to)) {
      issues.push({
        level: 'error', code: 'EDGE_UNKNOWN_NODE',
        message: `edge [${from}, ${to}] references unknown node`,
      })
    }
  }

  // 规则 5：环检测（跳过引用未知节点的边——已有独立报告；自环保留，由 DFS 报为 CYCLE）
  const knownEdges = edges.filter(
    ({ from, to }) => idSet.has(from) && idSet.has(to),
  )
  const cycle = findCycle(ids, knownEdges)
  if (cycle) {
    issues.push({
      level: 'error', code: 'CYCLE',
      message: `pipeline contains a cycle: ${cycle.join(' -> ')}`,
    })
  }

  // 规则 6：孤儿节点——把所有边端点摊平成"被边接触过的节点"集合，
  // 不在集合内即孤儿；单节点图（ids.length > 1 不满足）豁免
  const connected = new Set(edges.flatMap(({ from, to }) => [from, to]))
  for (const id of ids) {
    if (!connected.has(id) && ids.length > 1) {
      issues.push({
        level: 'warning', code: 'ORPHAN_NODE',
        message: `node "${id}" has no edges`, node: id,
      })
    }
  }

  return issues
}

/**
 * Kahn 算法拓扑排序，入度 0 先出队；输入必须已通过 validateGraph（无环），
 * 否则返回部分序（环内节点永不入队，被静默截断）。排序结果与节点声明顺序
 * 无关，仅由边方向决定；同为入度 0 的节点按声明顺序出队（稳定序）。
 *
 * 多入边正确性：节点入度 > 1 时，每条上游边出队各减 1，仅在恰好减到 0 的
 * 那一刻入队一次——菱形图（a->c, b->c）中 c 只出现一次。
 */
export function topoOrder(pipeline: Pipeline): string[] {
  const edges = pipeline.edges.map(edge => normalizeEdge(edge))
  const indeg = new Map<string, number>()
  for (const n of pipeline.nodes) indeg.set(n.id, 0)
  for (const { to } of edges) indeg.set(to, (indeg.get(to) ?? 0) + 1)
  const queue = pipeline.nodes.filter(n => (indeg.get(n.id) ?? 0) === 0).map(n => n.id)
  const order: string[] = []
  while (queue.length > 0) {
    const id = queue.shift() as string
    order.push(id)
    for (const { from, to } of edges) {
      if (from !== id) continue
      const d = (indeg.get(to) ?? 1) - 1
      indeg.set(to, d)
      if (d === 0) queue.push(to)
    }
  }
  return order
}
