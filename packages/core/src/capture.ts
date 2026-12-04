/**
 * @file 观察固化（Plan 6「观察固化闭环」）：把观察会话的事件流反推为 pipeline
 * 草稿 yaml——"图从实际行为生长"的落点。输入通常来自 run.events（观察模式下
 * session_start 携带 pipeline: '' 的会话），输出是可直接 POST /api/pipelines
 * 落草稿、进画布继续编辑的 DSL 文本。
 *
 * 提取规则（锁定决策）：node_start 的 node 名按首现顺序去重 → agent 节点
 * （template 留空——schema.ts 允许 optional，deploy 时 checkTemplates 会拦，
 * 由画布/技能库负责补配）；tool_* 事件与节点提取正交（纯工具流会话不产生
 * subagent 节点）；gate_wait/gate_pass 与 node_done/node_failed 只表达状态、
 * 不表达"存在过哪些步骤"，忽略。节点 id 不满足 ID_PATTERN 时规则化转换
 * （sanitize）并产出 warning，保证草稿始终是合法 DSL。
 */
import { stringify } from 'yaml'
import { ID_PATTERN } from './schema.js'
import { loadPipeline } from './loader.js'
import type { SessionEvent } from './session.js'

/** captureToPipeline 的返回：yaml 文本 + sanitize/dedup 过程的 warning 列表 */
export type CaptureResult = {
  yaml: string
  warnings: string[]
}

/**
 * main 链头节点的占位命令。主对话的直接动作（读文件、跑命令、派发 subagent）
 * 没有对应的事件节点承载——hook 只上报 Task 调用为 node_start——故固定放一个
 * command 节点承接链头，语义是"本次流程从主对话开始"；用户可在画布改写或删除。
 */
const MAIN_COMMAND = "echo 'start'"

/**
 * 节点名 → 合法 node id 的规则化转换：lowercase → 非法字符映射为 '-' →
 * 折叠连续 '-' → 去首尾 '-'。转换结果仍可能不满足 ID_PATTERN（空串，或
 * 数字开头——ID_PATTERN 要求小写字母开头），由调用方回退 agent-N 序号。
 */
function sanitizeNodeId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * 从观察事件流生成 pipeline 草稿。
 *
 * - 图形：固定 main（command）链头 + agent 节点按首现顺序线性成链
 *   （main → n1 → n2 …）。观察到的派发顺序是唯一可确信的执行关系，先固化
 *   为线性链，菱形/分支由用户在画布上人工编辑。
 * - targets：保守取 [claude-code]。观察会话可能来自任一 CLI，无法从事件流
 *   推断该把流程部署给谁；单 target 起步，用户在画布按需增删。
 * - name：opts.name 透传为 DSL name，本函数不校验（调用方保证合法）；最终
 *   由下方 loadPipeline 自校验兜底。
 * - 自校验：生成的 yaml 必须过 loadPipeline，不过即 throw——生成器绝不出产
 *   非法 DSL，下游（POST /api/pipelines → 画布）无需二次防御。
 *
 * sanitize 告警约定：节点名不满足 ID_PATTERN 时报
 * `node "X" sanitized to "Y"`（Y 为转换/回退后的候选 id）；归一后撞已有 id
 * （含与 main 链头冲突）时追加 `-2` 起的序号去重并报
 * `node "X" deduplicated to "Y"`。同一节点两条告警可并存（先转换后撞名）。
 */
export function captureToPipeline(
  events: SessionEvent[],
  opts: { name: string },
): CaptureResult {
  const warnings: string[] = []
  // used 预注册 main：agent 节点 id 与链头撞名时同样走序号去重
  const used = new Set<string>(['main'])
  // seen 记录已提取的 raw 节点名：同一节点的重复 node_start（正常事件——
  // 节点可被多次派发）直接跳过；冲突去重只针对"不同名字归一后相同"
  // （值从未被读取——Set 足矣，Map 会暗示不存在的 raw→id 映射保证）
  const seen = new Set<string>()
  const agentIds: string[] = []

  for (const ev of events) {
    // 只有 node_start 表达"存在过这个步骤"；其余事件不产生节点
    if (ev.event !== 'node_start') continue
    const raw = ev.node
    if (seen.has(raw)) continue
    seen.add(raw)
    const base = sanitizeNodeId(raw)
    // 空串/数字开头等仍不合规的结果回退 agent-N（N 为当前 agent 提取序，
    // 1 起）——不发明 ID_PATTERN 之外的约束（如长度上限），与 session.ts
    // "不硬钉契约值"同理，避免制造第二处规则漂移源
    let id = ID_PATTERN.test(base) ? base : `agent-${agentIds.length + 1}`
    // warning 以「id 与观察名不再一致」为准（而非仅 ID_PATTERN 拒绝）：
    // `a--b` 这类本就合法的名字折叠为 `a-b` 后同样与观察名分歧，画布上
    // 展示的 id 若无告警提示会让人找不到对应——任何 base !== raw 都要有痕
    if (base !== raw) {
      warnings.push(`node "${raw}" sanitized to "${id}"`)
    }
    if (used.has(id)) {
      let n = 2
      while (used.has(`${id}-${n}`)) n++
      id = `${id}-${n}`
      warnings.push(`node "${raw}" deduplicated to "${id}"`)
    }
    used.add(id)
    agentIds.push(id)
  }

  // 首现链：main → n1 → n2 …（零 subagent 时链退化为单 main 节点——
  // 合法 DSL，单节点图豁免孤儿检测）
  const chain = ['main', ...agentIds]
  const nodes: Array<{ id: string; type: 'command' | 'agent'; command?: string }> = [
    { id: 'main', type: 'command', command: MAIN_COMMAND },
    ...agentIds.map(id => ({ id, type: 'agent' as const })),
  ]
  const edges = chain.slice(1).map((to, i) => [chain[i]!, to] as [string, string])

  // 字段顺序与 skeletonYaml 风格一致（apiVersion/name/targets/nodes/edges）；
  // lineWidth: 0 关闭 80 列折行，长 name/命令保持单行，diff 友好
  const yaml = stringify(
    {
      apiVersion: 'caesarflow/v1',
      name: opts.name,
      targets: ['claude-code'],
      nodes,
      edges,
    },
    { lineWidth: 0 },
  )

  const loaded = loadPipeline(yaml)
  if (!loaded.ok) {
    throw new Error(`capture produced invalid pipeline yaml: ${loaded.error}`)
  }
  return { yaml, warnings }
}
