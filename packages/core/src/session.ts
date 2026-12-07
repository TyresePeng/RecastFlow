/**
 * @file 运行时进度模型：把 CLI hooks/事件源产生的原始事件流（JSONL）
 * 聚合为节点级状态，对应设计文档 §5「运行进度可视化」与 §5.4「会话状态模型」。
 * RecastFlow 定位是"只观察、不执行"（§5）——本模块是纯数据模型，无任何 IO；
 * 事件的真实产生方是 Plan 2 实现的 hooks/插件（§5.1），消费方是 Plan 3 的
 * server 聚合与 web 画布（§5.3/§5.5）。
 */
import { z } from 'zod'
import { CLI_IDS, type CliId } from './cli.js'
import { tokenUsageEventSchema } from './token-usage.js'

// 事件对象刻意不做 .strict()：追加日志需要前向兼容，未来新增字段不破坏旧 reader
//
// 事件变体——各自何时产生（由 Plan 2/3/6 的 hooks/插件/事件源写入
// .caesarflow/sessions/<sessionId>.jsonl，设计文档 §5.1）：
// - session_start：会话开始时上报，声明本次运行属于哪个 pipeline、由哪个 CLI
//   执行；是 SessionRun 的 pipeline/cli/startedAt 三个字段的唯一来源
// - node_start：某节点（agent/skill/command）开始执行——claude 侧由
//   PreToolUse hook 捕获 Task 调用触发，opencode 侧由插件工具事件触发
// - node_done：节点正常完成（对应 §5.1 的 Stop/PostToolUse 上报）
// - node_failed：节点执行失败（agent 出错、command 非零退出等）
// - gate_wait：gate 节点到达、等待人工审批（节点进入 blocked）
// - gate_pass：人工审批通过（节点恢复并最终置为 done）
// - tool_start/tool_done（Plan 6 观察模式）：工具调用开始/结束——与节点事件
//   正交，不参与节点状态机，只进时间线（web 徽标/文件面板/「正在做什么」摘要）
export const sessionEventSchema = z.discriminatedUnion('event', [
  tokenUsageEventSchema,
  z.object({
    ts: z.number(),
    event: z.literal('session_start'),
    // z.string() 天然接受空串——observer 会话（Plan 6 观察模式）没有 pipeline
    // 归属，session_start 以 pipeline: '' 表达"未关联"，无需 .min(1)；
    // 消费方以 pipeline === '' 判定观察会话（测试已钉住此行为）
    pipeline: z.string(),
    cli: z.enum(CLI_IDS),
  }),
  // 显式会话终态：node_done 只表示单个节点结束，不能据此猜整个会话成功。
  z.object({
    ts: z.number(),
    event: z.literal('session_end'),
    status: z.enum(['done', 'failed']).optional(),
  }),
  // 会话恢复活动（观察模式生命周期）：session_end 之后用户继续提问/CLI 重新
  // 开始工作（opencode session.status busy、claude SessionStart source=resume
  // 上报）。时间线可见；deriveSessionStatus 据此把「终态之后的新活动」判回
  // running——没有它，恢复工作的会话会永远显示上一次的 done/failed。
  z.object({ ts: z.number(), event: z.literal('session_active') }),
  // OpenCode may provide a child's identity after its first activity event.
  z.object({ ts: z.number(), event: z.literal('session_parent'), parentId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) }),
  z.object({ ts: z.number(), event: z.literal('session_done') }),
  z.object({
    ts: z.number(),
    event: z.literal('session_failed'),
    error: z.string().optional(),
  }),
  z.object({ ts: z.number(), event: z.literal('node_start'), node: z.string() }),
  z.object({ ts: z.number(), event: z.literal('node_done'), node: z.string() }),
  z.object({ ts: z.number(), event: z.literal('node_failed'), node: z.string() }),
  z.object({ ts: z.number(), event: z.literal('gate_wait'), node: z.string() }),
  z.object({ ts: z.number(), event: z.literal('gate_pass'), node: z.string() }),
  // 契约：command 由写入方（hooks/插件）截断到 200 字符再落盘（隐私边界——
  // 只留命令摘要，不留全文），reader 不再截断，避免两处截断逻辑漂移。
  // path/command 为可选元数据：file 类工具（Write/Edit/Read）给 path，
  // Bash 给 command 和工具自带的简短用途说明。
  // 防御上限 .max(4096)：写入方违反截断契约（旧版 hook/第三方事件源）时，
  // 超限行被宽容解析整行丢弃——阻断全量命令进入内存/SSE/UI 放大隐私边界
  // 失效的影响面；上限远高于契约值 200，契约合法漂移（如 200→500）不会
  // 误杀事件（不要用 .max(200) 硬钉契约值——那会制造第二处漂移源）。
  z.object({
    ts: z.number(),
    event: z.literal('tool_start'),
    tool: z.string().min(1),
    path: z.string().min(1).max(4096).optional(),
    command: z.string().min(1).max(4096).optional(),
    description: z.string().trim().min(1).max(160).optional().catch(undefined),
    pattern: z.string().min(1).max(200).optional().catch(undefined),
    scope: z.string().min(1).max(4096).optional().catch(undefined),
    skill: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/).optional(),
    callId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
  }),
  z.object({
    ts: z.number(),
    event: z.literal('tool_done'),
    tool: z.string().min(1),
    callId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
    status: z.enum(['completed', 'failed']).optional(),
    exitCode: z.number().int().optional().catch(undefined),
    description: z.string().trim().min(1).max(160).optional().catch(undefined),
  }),
])

export type SessionEvent = z.infer<typeof sessionEventSchema>

/**
 * 节点状态机（§5.5 画布的状态色即基于此：⚪pending→🔵running→✅done/
 * 🟠blocked→🔴failed）。迁移语义（applyEvent 是唯一驱动方）：
 *
 *   pending（初始；未出现在 nodeStates 中的节点视为 pending）
 *     → running   （node_start）
 *     → done      （node_done；gate 节点则为 gate_pass）
 *     → failed    （node_failed）
 *   gate 节点：→ blocked（gate_wait）→ done（gate_pass）
 *
 * "只前进"的观察模型：状态以最后一次相关事件为准，不做图推导
 * （如某节点 done 不会自动推进其下游节点）——乱序/重复事件天然安全。
 */
export type NodeState = 'pending' | 'running' | 'done' | 'blocked' | 'failed'

export type SessionRun = {
  /** 会话 id，即 sessions/<id>.jsonl 的文件名主体 */
  id: string
  pipeline: string
  cli: CliId | null
  startedAt: number | null
  parentId?: string
  /** 缺席的节点视为 'pending'（未开始），消费方应使用 nodeStates[id] ?? 'pending' */
  nodeStates: Record<string, NodeState>
  /** 原始事件时间线：applyEvent 每次调用 immutable 追加，供侧栏时间线展示 */
  events: SessionEvent[]
}

/**
 * `pipeline: ''` 是"未关联 pipeline"的哨兵值，有两种来源（语义一致）：
 * 1. run 初始/尚未收到 session_start（与 `cli: null` 对应，字段在 schema
 *    校验通过后才被 session_start 填充）
 * 2. observer 会话（Plan 6 观察模式）的 session_start 显式携带 pipeline: ''
 *    ——观察模式没有 pipeline 归属
 * Plan 2 server 聚合时需注意此约定：pipeline === '' 即"无 pipeline 归属"，
 * 不能当作合法 pipeline 名使用。
 */
export function emptyRun(id: string): SessionRun {
  return { id, pipeline: '', cli: null, startedAt: null, nodeStates: {}, events: [] }
}

export type SessionStatus = 'running' | 'blocked' | 'failed' | 'done' | 'unknown'

/** 最后一条有效事件的时间；只有坏行或空文件时没有可推导时间。 */
export function sessionLastEventAt(run: Pick<SessionRun, 'events'>): number | null {
  // Usage can arrive in a delayed OTLP batch after a newer activity event.
  for (let index = run.events.length - 1; index >= 0; index--) {
    const event = run.events[index]!
    if (event.event !== 'token_usage' && event.event !== 'session_parent') return event.ts
  }
  return null
}

/**
 * 从事件与节点状态推导会话摘要状态。只有显式会话结束事件才能产生 done；
 * 全部节点 done 仍可能只是执行中间态，绝不能据此猜成功。
 */
export function deriveSessionStatus(run: Pick<SessionRun, 'events' | 'nodeStates'>): SessionStatus {
  if (run.events.length === 0) return 'unknown'
  const states = Object.values(run.nodeStates)
  const hasFailedNode = states.includes('failed')
  for (let i = run.events.length - 1; i >= 0; i--) {
    const event = run.events[i]
    // session_active 是「终态之后的复活信号」：比任何更早的终态都新——
    // 倒序扫描先于终态命中即代表会话恢复工作（failed 节点检查在循环外，
    // 真挂了的节点仍会把它压回 failed）
    if (event.event === 'session_active') return 'running'
    if (event.event === 'session_failed') return 'failed'
    if (event.event === 'session_done') return hasFailedNode ? 'failed' : 'done'
    if (event.event === 'session_end') {
      return event.status === 'failed' || hasFailedNode ? 'failed' : 'done'
    }
  }
  if (hasFailedNode) return 'failed'
  if (states.includes('blocked')) return 'blocked'
  return 'running'
}

/**
 * 纯 reducer：不修改入参，返回新 SessionRun（事件时间线 immutable 追加，
 * 便于 server 以 SSE 增量推送，也便于测试断言 reducer 纯度）。
 *
 * switch 末尾的 `_exhaustive: never` 是穷尽性守卫：当上方 case 覆盖了全部
 * 事件变体时该分支不可达；未来 sessionEventSchema 新增变体而此处漏改时，
 * 把具体类型赋给 never 会在编译期（strict 模式）直接报错，
 * 防止新事件被静默吞掉导致节点状态丢失。
 */
export function applyEvent(run: SessionRun, event: SessionEvent): SessionRun {
  return applyEvents(run, [event])
}

export function applyEvents(run: SessionRun, events: readonly SessionEvent[]): SessionRun {
  const next: SessionRun = {
    ...run,
    nodeStates: { ...run.nodeStates },
    events: [...run.events, ...events],
  }
  for (const event of events) switch (event.event) {
    case 'session_start':
      next.pipeline = event.pipeline
      next.cli = event.cli
      next.startedAt = next.parentId && next.startedAt !== null ? Math.min(next.startedAt, event.ts) : event.ts
      break
    case 'session_parent':
      if (event.parentId !== next.id) {
        next.parentId = event.parentId
        next.startedAt = next.startedAt === null ? event.ts : Math.min(next.startedAt, event.ts)
      }
      break
    case 'session_end':
    case 'session_done':
    case 'session_failed':
    case 'session_active':
      // 会话终态/复活信号只进入时间线，由 deriveSessionStatus 派生摘要，不伪造节点状态。
      break
    case 'node_start':
      next.nodeStates[event.node] = 'running'
      break
    case 'node_done':
    case 'gate_pass':
      next.nodeStates[event.node] = 'done'
      break
    case 'node_failed':
      next.nodeStates[event.node] = 'failed'
      break
    case 'gate_wait':
      next.nodeStates[event.node] = 'blocked'
      break
    case 'tool_start':
    case 'tool_done':
    case 'token_usage':
      // 工具流事件与节点状态完全正交：节点状态机只由节点级事件（node_*/gate_*）
      // 驱动，tool 事件是展示层数据（时间线徽标/文件面板），只追加进 events
      // 时间线（上方已统一追加）——动 nodeStates 会让画布出现幽灵节点
      break
    default: {
      const _exhaustive: never = event
      break
    }
  }
  return next
}

/**
 * 宽容解析 .caesarflow/sessions/*.jsonl 文本为事件序列。
 *
 * 策略：逐行 trim（兼容 CRLF 与混合换行）→ 空/空白行跳过 → JSON.parse 失败
 * （catch 分支）或 schema safeParse 失败（JSON 合法但 shape 不符，如 event 值
 * 拼错、缺字段）的行直接丢弃，不报错、不中断。
 *
 * 为何宽容而非严格：会话文件是跨进程的追加日志（§5.1），写入方（hooks/插件）
 * 与读取方（server/web）版本可能不同步；坏行只损失单条事件，而拒绝整份文件
 * 会让 UI 完全失去进度数据。这是刻意的前向兼容设计——旧 reader 读新 writer
 * 的文件时，未知 event 会被逐行过滤而非崩溃。
 */
export function parseSessionFile(text: string): SessionEvent[] {
  const events: SessionEvent[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = sessionEventSchema.safeParse(JSON.parse(trimmed))
      if (parsed.success) events.push(parsed.data)
    } catch {
      // 跳过损坏行——会话文件是追加日志，容忍脏数据
    }
  }
  return events
}
