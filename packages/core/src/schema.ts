/**
 * @file caesarflow/v1 DSL 的 zod schema 定义，对应设计文档 §3。
 *
 * 本文件是 DSL 的"类型守门人"：所有 pipeline YAML 在进入图校验（validate.ts）
 * 与编译（adapter.compile）之前必须先通过 pipelineSchema。它只管"形状"
 * （字段、类型、命名规则、必填约束）；图的语义合法性（环、引用）由
 * validate.ts 负责，二者在 loader.ts 中串联。
 */
import { z } from 'zod'
import { CLI_IDS, type CliId } from './cli.js'

/**
 * targets 的取值域，直接复用 cli.ts 的 CLI_IDS（同一份单一来源）。
 *
 * 为何保留两个名字：schema 层的"编译目标"（要为哪些 CLI 生成配置）与
 * cli.ts 的"CLI id"语义不同，但取值完全一致；本模块公共 API 最初即以
 * TARGETS/Target 命名，下游已按此名消费。保留别名避免破坏公共 API，
 * 同时维持各层命名语义清晰。
 */
export const TARGETS = CLI_IDS
export type Target = CliId

/**
 * 节点类型取值域（设计文档 §3「节点四类型」）：
 *
 * - `agent`：实际"干活"的执行单元，编译为两家原生 subagent 定义
 *   （claude：`.claude/agents/<id>.md`；opencode：`.opencode/agent/<id>.md`）。
 * - `skill`：复用已有 skill 工作流，编译为 skill 引用/安装，把成型的
 *   技能包作为流程步骤嵌入 pipeline。
 * - `gate`：人工审批卡点，编译进 pipeline 入口 command 的审批提示；
 *   运行时对应 gate_wait（阻塞等待）/gate_pass（放行）事件，
 *   是"人保留在环"这一核心决策（§1）在 DSL 中的落点。
 * - `command`：注入原生命令调用（如 `git commit` 类固定命令），把非 AI 的
 *   确定性步骤纳入流程图。
 *
 * 两家目标对四类节点全部原生支持、无降级路径（§3）。
 */
export const NODE_TYPES = ['agent', 'skill', 'gate', 'command'] as const
export type NodeType = (typeof NODE_TYPES)[number]

/**
 * 节点 id / pipeline name 的命名规则：小写字母开头，后接小写字母、数字、连字符。
 *
 * 限制原因：name 用作生成的 slash command 名（`/pipeline-<name>`，§3），
 * id 是生成文件名的组成部分（如 `.claude/agents/<id>.md`，§4）——两者都必须
 * 跨平台文件系统安全、shell 友好。大写、下划线、数字开头均不合法。
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * 单个节点的 schema。字段分为通用字段与类型特有字段：
 *
 * 通用字段：
 * - `id`：节点唯一标识（图层的重复检测在 validate.ts）
 * - `type`：四类节点之一，决定编译映射与运行时行为
 * - `template`：agent/skill 节点的模板名——内置模板名（如 spec-writer）
 *   或对用户项目中已有 agent 的引用（§3）
 * - `model`：可选，agent 节点指定使用的模型（如 sonnet）
 * - `tools`：可选，agent 节点的工具白名单（如 [Read, Glob, Grep]），
 *   编译进 subagent frontmatter 以收窄其能力面
 *
 * 类型特有字段（由下方 superRefine 强制约束）：
 * - `mode`：仅 gate 节点——`human` 真实等待人工审批 / `auto` 自动放行；
 *   gate 节点缺 mode 报 'gate node requires "mode"'
 * - `command`：仅 command 节点——要注入的原生命令文本；
 *   command 节点缺 command 报 'command node requires "command"'
 *
 * agent/skill 节点无强制特有字段；template 等引用的存在性校验
 * （内置模板表 + 项目 agents 目录）属编译期，见 §3 校验规则清单。
 */
const nodeSchema = z
  .object({
    id: z.string().regex(ID_PATTERN, 'node id must match ' + ID_PATTERN),
    type: z.enum(NODE_TYPES),
    template: z.string().optional(),
    model: z.string().optional(),
    tools: z.array(z.string()).optional(),
    mode: z.enum(['human', 'auto']).optional(),
    command: z.string().optional(),
  })
  // .strict()：拒绝未声明的键。配置文件场景的关键防线——用户手写 YAML 时
  // 把 template 拼成 templte 之类的拼写错误会直接报错，而不是被静默忽略后
  // 产生"看起来合法实则不生效"的配置。
  .strict()
  .superRefine((node, ctx) => {
    if (node.type === 'gate' && node.mode === undefined) {
      ctx.addIssue({ code: 'custom', message: 'gate node requires "mode"' })
    }
    if (node.type === 'command' && node.command === undefined) {
      ctx.addIssue({ code: 'custom', message: 'command node requires "command"' })
    }
  })

/**
 * 边的执行条件。`always` 是无条件顺序依赖；`on-success` / `on-failure`
 * 分别只在上游成功 / 失败时成立。它们最终编译为 CLI prompt 指令，
 * 不代表 recastflow 服务端会调度或执行节点。
 */
export const EDGE_CONDITIONS = ['always', 'on-success', 'on-failure'] as const
export type EdgeCondition = (typeof EDGE_CONDITIONS)[number]

/**
 * 边同时兼容两种 DSL：
 * - 旧形式 `[from, to]`：保持原样解析，语义等价于 `when: 'always'`；
 * - 新形式 `{ from, to, when?, label? }`：when 缺省同样等价于 always，
 *   label 是可选的人类可读说明，不参与边的身份或图语义。
 *
 * 这里不做 transform：调用方拿到的 Pipeline 仍保留用户原始 DSL 形状，
 * 因而无需迁移，也不会在读取旧 YAML 时悄悄改写它。对象同样 strict，
 * 避免 when/label 的拼写错误被静默丢弃。重复边、分支关系、引用与环由
 * validate.ts 负责。
 */
const edgeSchema = z.union([
  z.tuple([z.string(), z.string()]),
  z.object({
    from: z.string(),
    to: z.string(),
    when: z.enum(EDGE_CONDITIONS).optional(),
    label: z.string().optional(),
  }).strict(),
])

export type PipelineEdge = z.infer<typeof edgeSchema>

/** 供校验器与编译器共用的规范化视图；不修改原 PipelineEdge。 */
export type NormalizedPipelineEdge = {
  from: string
  to: string
  when: EdgeCondition
  label?: string
}

/** 把新旧边形式统一为具名对象；旧形式与 when 缺省都规范化为 always。 */
export function normalizeEdge(edge: PipelineEdge): NormalizedPipelineEdge {
  if (Array.isArray(edge)) return { from: edge[0], to: edge[1], when: 'always' }
  return {
    from: edge.from,
    to: edge.to,
    when: edge.when ?? 'always',
    ...(edge.label === undefined ? {} : { label: edge.label }),
  }
}

/**
 * pipeline 文档顶层 schema（对应 §3 的 YAML 结构）：
 *
 * - `apiVersion`：固定字面量 'caesarflow/v1'——防止其他工具的 DSL 误投，
 *   并为未来 v2 迁移留出版本判别入口
 * - `name`：pipeline 名，用作生成的 slash command 名（/pipeline-<name>），
 *   故同受 ID_PATTERN 约束
 * - `description`：可选的人类可读描述
 * - `targets`：编译目标子集，min(1)——空数组意味着"不生成任何东西"，无意义
 * - `nodes`：节点列表，min(1)——没有节点的 pipeline 同样无意义
 * - `edges`：默认 `[]`——省略 edges 的单节点 pipeline 是合法形态
 */
export const pipelineSchema = z.object({
  apiVersion: z.literal('caesarflow/v1'),
  name: z.string().regex(ID_PATTERN, 'pipeline name must match ' + ID_PATTERN),
  description: z.string().optional(),
  targets: z.array(z.enum(TARGETS)).min(1),
  nodes: z.array(nodeSchema).min(1),
  edges: z.array(edgeSchema).default([]),
})
// 与 nodeSchema 的 .strict() 同理：顶层拒绝未知键（如误写的 foobar），
// 让拼写/冗余字段尽早暴露。
.strict()

export type PipelineNode = z.infer<typeof nodeSchema>
export type Pipeline = z.infer<typeof pipelineSchema>
