/**
 * @file 纯图校验器：对已通过 schema 校验的 Pipeline 做"图语义"检查，
 * 对应设计文档 §3「校验规则（core）」。schema 管形状，这里管图的合法性：
 * id 唯一、边引用存在、无环、无孤儿，以及输入占位符的用法
 * （运行时设计文档 §4）。输入是已校验的 Pipeline 对象，不触碰文件系统。
 */
import { CONTROL_NODE_TYPES, normalizeEdge, type Pipeline, type PipelineEdge, type PipelineInput } from './schema.js'
import { findInputPlaceholders, hasMalformedInputPlaceholder } from './placeholders.js'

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
 *   - UNKNOWN_INPUT：占位符引用了没有声明的输入（error）。运行时无从
 *     取值，必须在加载时拦下。
 *   - LIST_INPUT_PLACEHOLDER：占位符引用了 `type: list` 的输入（error）。
 *     列表不能拼成一段文本，只经 RF_INPUTS_FILE 传入。
 *   - MALFORMED_PLACEHOLDER：`${input.` 之后没有正确闭合，或名字不符合
 *     ID_PATTERN（error）。它不是合法的占位符语法，运行时无法按名字取值。
 *   - PLACEHOLDER_NOT_ALLOWED：`${input.` 出现在 command、verify 和
 *     instructions 之外的位置（error）。这些字段不是会被替换的命令文本。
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
    | 'UNKNOWN_INPUT'
    | 'LIST_INPUT_PLACEHOLDER'
    | 'MALFORMED_PLACEHOLDER'
    | 'PLACEHOLDER_NOT_ALLOWED'
    | 'DUPLICATE_GROUP'
    | 'UNKNOWN_GROUP'
    | 'CONTROL_IN_GROUP'
    | 'INVALID_FOREACH_SOURCE'
    | 'INVALID_LOOP_UNTIL'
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

/** 占位符的固定前缀；不含它的文本不做任何扫描。 */
const PLACEHOLDER_PREFIX = '${input.'

/**
 * 检查一段允许占位符的文本（command、verify、instructions），问题追加到 issues。
 *
 * 写坏的占位符只报一条 MALFORMED_PLACEHOLDER 就停止，同一段文本里的其余
 * 占位符不再检查。写法完整的占位符按名字去重（按首次出现的顺序），
 * 同一段文本里重复引用同一个输入只报一次。
 *
 * node 存在时随 issue 输出，供 UI 定位；顶层 verify 的问题没有 node，
 * issue 上也不带这个键。
 */
function checkPlaceholders(
  text: string,
  location: string,
  inputTypes: ReadonlyMap<string, PipelineInput['type']>,
  node: string | undefined,
  issues: ValidationIssue[],
): void {
  if (!text.includes(PLACEHOLDER_PREFIX)) return
  const anchor = node === undefined ? {} : { node }
  if (hasMalformedInputPlaceholder(text)) {
    issues.push({
      level: 'error', code: 'MALFORMED_PLACEHOLDER',
      message: `malformed input placeholder in ${location}`, ...anchor,
    })
    return
  }
  const seen = new Set<string>()
  for (const name of findInputPlaceholders(text)) {
    if (seen.has(name)) continue
    seen.add(name)
    if (!inputTypes.has(name)) {
      issues.push({
        level: 'error', code: 'UNKNOWN_INPUT',
        message: `unknown input "${name}" in ${location}`, ...anchor,
      })
    } else if (inputTypes.get(name) === 'list') {
      issues.push({
        level: 'error', code: 'LIST_INPUT_PLACEHOLDER',
        message: `list input "${name}" cannot be used as a placeholder in ${location}`, ...anchor,
      })
    }
  }
}

/**
 * 占位符不允许出现的位置：只要出现 `${input.` 就报一条
 * PLACEHOLDER_NOT_ALLOWED，不区分写法是否完整——这些字段本来就不该有
 * 占位符，按哪种写法写都是错的。
 */
function rejectPlaceholders(
  text: string | undefined,
  location: string,
  node: string | undefined,
  issues: ValidationIssue[],
): void {
  if (text === undefined || !text.includes(PLACEHOLDER_PREFIX)) return
  issues.push({
    level: 'error', code: 'PLACEHOLDER_NOT_ALLOWED',
    message: `input placeholders are not allowed in ${location}`,
    ...(node === undefined ? {} : { node }),
  })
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
 * 7. 占位符（UNKNOWN_INPUT / LIST_INPUT_PLACEHOLDER / MALFORMED_PLACEHOLDER /
 *    PLACEHOLDER_NOT_ALLOWED，error）——`${input.<name>}` 只能出现在
 *    command、verify 和 instructions 里，并且必须指向已声明的非 list 输入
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

  // 规则 7：占位符。command、verify、instructions 是会被替换的命令文本，
  // 逐段检查写法和名字；其余位置只要出现 `${input.` 就拒绝。先扫节点上的
  // 命令文本，再扫顶层与输入、env、边，最后扫节点上不允许占位符的字段
  const inputTypes = new Map<string, PipelineInput['type']>()
  for (const input of pipeline.inputs ?? []) inputTypes.set(input.name, input.type)
  const check = (text: string, location: string, node?: string): void => {
    checkPlaceholders(text, location, inputTypes, node, issues)
  }
  const reject = (text: string | undefined, location: string, node?: string): void => {
    rejectPlaceholders(text, location, node, issues)
  }
  for (const node of pipeline.nodes) {
    const at = (field: string): string => `node "${node.id}" ${field}`
    if (node.command !== undefined) check(node.command, at('command'), node.id)
    for (const command of node.verify ?? []) check(command, at('verify'), node.id)
    if (node.instructions !== undefined) check(node.instructions, at('instructions'), node.id)
  }
  pipeline.verify?.forEach((command, index) => {
    check(command, `pipeline verify command ${index + 1}`)
  })
  reject(pipeline.description, 'the pipeline description')
  for (const input of pipeline.inputs ?? []) {
    reject(input.description, `input "${input.name}" description`)
    reject(input.default, `input "${input.name}" default`)
  }
  for (const env of pipeline.env ?? []) {
    reject(env.description, `env "${env.name}" description`)
  }
  for (const { from, to, label } of edges) {
    reject(label, `the label of edge ${from} -> ${to}`)
  }
  for (const node of pipeline.nodes) {
    const at = (field: string): string => `node "${node.id}" ${field}`
    reject(node.template, at('template'), node.id)
    reject(node.model, at('model'), node.id)
    reject(node.provider, at('provider'), node.id)
    for (const tool of node.tools ?? []) reject(tool, at('tools'), node.id)
    for (const output of node.outputs ?? []) {
      reject(output.description, `node "${node.id}" output "${output.name}" description`, node.id)
    }
  }

  // P1 scope 规则追加在既有规则之后，保证不含 groups 的旧流水线问题顺序不变。
  const groups = pipeline.groups ?? []
  const allNodeIds = new Set(ids)
  for (const group of groups) {
    for (const node of group.nodes) {
      if (allNodeIds.has(node.id)) {
        issues.push({ level: 'error', code: 'DUPLICATE_ID', message: `duplicate node id "${node.id}"`, node: node.id })
      }
      allNodeIds.add(node.id)
    }
  }

  const groupIds = new Set<string>()
  for (const group of groups) {
    if (groupIds.has(group.id)) {
      issues.push({ level: 'error', code: 'DUPLICATE_GROUP', message: `duplicate group id "${group.id}"` })
    }
    groupIds.add(group.id)
  }

  for (const node of pipeline.nodes) {
    if ((node.type === 'foreach' || node.type === 'loop') && node.body !== undefined && !groupIds.has(node.body)) {
      issues.push({ level: 'error', code: 'UNKNOWN_GROUP', message: `node "${node.id}" references unknown group "${node.body}"`, node: node.id })
    }
  }

  for (const group of groups) {
    const groupNodeIds = group.nodes.map(node => node.id)
    const groupIdSet = new Set(groupNodeIds)
    const groupEdges = (group.edges ?? []).map(normalizeEdge)
    for (const node of group.nodes) {
      if (CONTROL_NODE_TYPES.includes(node.type as 'foreach' | 'loop')) {
        issues.push({ level: 'error', code: 'CONTROL_IN_GROUP', message: `control node "${node.id}" is not allowed in group "${group.id}"`, node: node.id })
      }
      if (node.command !== undefined) check(node.command, `node "${node.id}" command`, node.id)
      for (const command of node.verify ?? []) check(command, `node "${node.id}" verify`, node.id)
      if (node.instructions !== undefined) check(node.instructions, `node "${node.id}" instructions`, node.id)
      reject(node.template, `node "${node.id}" template`, node.id)
      reject(node.model, `node "${node.id}" model`, node.id)
      reject(node.provider, `node "${node.id}" provider`, node.id)
      for (const tool of node.tools ?? []) reject(tool, `node "${node.id}" tools`, node.id)
      for (const output of node.outputs ?? []) {
        reject(output.description, `node "${node.id}" output "${output.name}" description`, node.id)
      }
    }
    reject(group.description, `group "${group.id}" description`)

    const groupSeenEdges = new Set<string>()
    const groupOutgoing = new Map<string, Set<string>>()
    for (const edge of groupEdges) {
      const key = JSON.stringify([edge.from, edge.to, edge.when])
      if (groupSeenEdges.has(key)) {
        issues.push({ level: 'error', code: 'DUPLICATE_EDGE', message: `duplicate edge ${edge.from} -> ${edge.to} (${edge.when}) in group "${group.id}"`, node: edge.from })
      }
      groupSeenEdges.add(key)
      const conditions = groupOutgoing.get(edge.from) ?? new Set<string>()
      conditions.add(edge.when)
      groupOutgoing.set(edge.from, conditions)
      if (!groupIdSet.has(edge.from) || !groupIdSet.has(edge.to)) {
        issues.push({ level: 'error', code: 'EDGE_UNKNOWN_NODE', message: `edge [${edge.from}, ${edge.to}] in group "${group.id}" references unknown node` })
      }
    }
    for (const [node, conditions] of groupOutgoing) {
      if (conditions.has('always') && conditions.size > 1) {
        issues.push({ level: 'error', code: 'INVALID_BRANCH', message: `node "${node}" in group "${group.id}" mixes always and conditional outgoing edges`, node })
      }
    }
    const knownGroupEdges = groupEdges.filter(edge => groupIdSet.has(edge.from) && groupIdSet.has(edge.to))
    const groupCycle = findCycle(groupNodeIds, knownGroupEdges)
    if (groupCycle !== null) {
      issues.push({ level: 'error', code: 'CYCLE', message: `group "${group.id}" contains a cycle: ${groupCycle.join(' -> ')}` })
    }
    const groupConnected = new Set(groupEdges.flatMap(({ from, to }) => [from, to]))
    for (const id of groupNodeIds) {
      if (!groupConnected.has(id) && groupNodeIds.length > 1) {
        issues.push({ level: 'warning', code: 'ORPHAN_NODE', message: `node "${id}" in group "${group.id}" has no edges`, node: id })
      }
    }
  }

  const topEdges = pipeline.edges.map(normalizeEdge)
  const reachable = (from: string, to: string): boolean => {
    const queue = [from]
    const visited = new Set(queue)
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor]
      if (current === to) return true
      for (const edge of topEdges) {
        if (edge.from !== current || visited.has(edge.to)) continue
        visited.add(edge.to)
        queue.push(edge.to)
      }
    }
    return false
  }
  const inputByName = new Map((pipeline.inputs ?? []).map(input => [input.name, input]))
  const topById = new Map(pipeline.nodes.map(node => [node.id, node]))
  for (const node of pipeline.nodes) {
    if (node.type === 'foreach' && node.over !== undefined) {
      let valid = inputByName.get(node.over)?.type === 'list'
      const output = /^output:([a-z][a-z0-9-]*)\.([a-z][a-z0-9-]*)$/.exec(node.over)
      if (output !== null) {
        const producer = topById.get(output[1]!)
        valid = producer !== undefined
          && producer.outputs?.some(item => item.name === output[2]) === true
          && reachable(producer.id, node.id)
          && producer.id !== node.id
      }
      if (!valid) {
        issues.push({ level: 'error', code: 'INVALID_FOREACH_SOURCE', message: `foreach node "${node.id}" has invalid source "${node.over}"`, node: node.id })
      }
    }
    if (node.type === 'loop' && node.until !== undefined && node.body !== undefined) {
      const body = groups.find(group => group.id === node.body)
      const target = body?.nodes.find(item => item.id === node.until?.node)
      if (target === undefined || target.verify === undefined) {
        issues.push({ level: 'error', code: 'INVALID_LOOP_UNTIL', message: `loop node "${node.id}" until target "${node.until.node}" must be a verified node in group "${node.body}"`, node: node.id })
      }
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
