/**
 * @file caesarflow/v1 DSL 的 zod schema 定义，对应设计文档 §3。
 *
 * 本文件是 DSL 的"类型守门人"：所有 pipeline YAML 在进入图校验（validate.ts）
 * 与编译（adapter.compile）之前必须先通过 pipelineSchema。它只管"形状"
 * （字段、类型、命名规则、必填约束，以及运行时字段的适用节点类型和列表
 * 内的 name 唯一）；图的语义合法性（环、引用）由 validate.ts 负责，二者在
 * loader.ts 中串联。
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
export const CONTROL_NODE_TYPES = ['foreach', 'loop'] as const
export const NODE_TYPES = ['agent', 'skill', 'gate', 'command', ...CONTROL_NODE_TYPES] as const
export type NodeType = (typeof NODE_TYPES)[number]
export type ControlNodeType = (typeof CONTROL_NODE_TYPES)[number]

/**
 * 节点 id / pipeline name 的命名规则：小写字母开头，后接小写字母、数字、连字符。
 *
 * 限制原因：name 用作生成的 slash command 名（`/pipeline-<name>`，§3），
 * id 是生成文件名的组成部分（如 `.claude/agents/<id>.md`，§4）——两者都必须
 * 跨平台文件系统安全、shell 友好。大写、下划线、数字开头均不合法。
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * 流程输入声明（顶层 `inputs` 的一项，运行时设计文档 §4「顶层字段」）。
 *
 * - `name`：输入名，同受 ID_PATTERN 约束——它既是从命令行传入的输入键，
 *   也是占位符 `${input.<name>}` 引用的名字
 * - `type`：`string`（缺省）或 `list`
 * - `required` / `default`：互斥，由下方 superRefine 强制；`default` 允许
 *   空串，空串是一个有意义的取值
 *
 * 对象 strict：声明里的拼写错误（如 defalt）直接报错，而不是被忽略后
 * 让一个本应必填的输入悄悄变成可选。
 */
const inputSchema = z
  .object({
    name: z.string().regex(ID_PATTERN, 'input name must match ' + ID_PATTERN),
    description: z.string().optional(),
    type: z.enum(['string', 'list']).optional(),
    required: z.boolean().optional(),
    default: z.string().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    // 两条都定位到 default：它是需要删掉或修改的那个字段
    if (input.default === undefined) return
    if (input.required === true) {
      ctx.addIssue({
        code: 'custom',
        message: 'input cannot have both "required" and "default"',
        path: ['default'],
      })
    }
    if (input.type === 'list') {
      ctx.addIssue({ code: 'custom', message: 'list inputs cannot have "default"', path: ['default'] })
    }
  })

export type PipelineInput = z.infer<typeof inputSchema>

/**
 * 环境变量声明（顶层 `env` 的一项）：只声明名字，值取自运行时的真实环境，
 * 所以没有 value 字段。名字沿用环境变量的惯例——大写字母开头，后接大写
 * 字母、数字或下划线，最长 64 个字符。
 */
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const envSchema = z
  .object({
    name: z.string().regex(ENV_NAME_PATTERN, 'env name must match ' + ENV_NAME_PATTERN),
    description: z.string().optional(),
    required: z.boolean().optional(),
  })
  .strict()

export type PipelineEnv = z.infer<typeof envSchema>

/**
 * 节点产出声明（节点 `outputs` 的一项）。name 是节点产出文件里的键，下游
 * 按 `output:<nodeId>.<name>` 引用它，所以在节点内必须唯一——唯一性在
 * nodeSchema 的 superRefine 里检查，因为要看整个列表。
 */
const outputSchema = z
  .object({
    name: z.string().regex(ID_PATTERN, 'output name must match ' + ID_PATTERN),
    description: z.string().optional(),
    type: z.enum(['string', 'number', 'boolean', 'json']).optional(),
  })
  .strict()

export type NodeOutput = z.infer<typeof outputSchema>

/**
 * 重试声明。max 是首次失败后的额外重试次数，整数 1..10。on 与 backoffMs
 * 的缺省值（always、0）由运行时解释，schema 不注入。
 */
const retrySchema = z
  .object({
    max: z.int().min(1).max(10),
    on: z.enum(['always', 'transient']).optional(),
    backoffMs: z.int().min(0).optional(),
  })
  .strict()

export type NodeRetry = z.infer<typeof retrySchema>

const foreachSchema = z.object({
  over: z.string().min(1),
  as: z.string().regex(ID_PATTERN, 'foreach as must match ' + ID_PATTERN).optional(),
  maxParallel: z.int().min(1).max(64).optional(),
  body: z.string().regex(ID_PATTERN, 'foreach body must match ' + ID_PATTERN),
}).strict()

export type ForeachSpec = z.infer<typeof foreachSchema>

const loopUntilSchema = z.object({
  node: z.string().regex(ID_PATTERN, 'loop until node must match ' + ID_PATTERN),
  verify: z.literal('pass'),
}).strict()

const loopSchema = z.object({
  max: z.int().min(1).max(100),
  until: loopUntilSchema.optional(),
  body: z.string().regex(ID_PATTERN, 'loop body must match ' + ID_PATTERN),
}).strict()

export type LoopSpec = z.infer<typeof loopSchema>

/**
 * 找出列表里与更早的项同名的项，返回它们的下标和名字。首次出现的项不算
 * 重复，所以只提示需要修改的那几行。
 */
function duplicateNames(
  items: ReadonlyArray<{ name: string }>,
): Array<{ index: number; name: string }> {
  const seen = new Set<string>()
  const duplicates: Array<{ index: number; name: string }> = []
  items.forEach((item, index) => {
    if (seen.has(item.name)) duplicates.push({ index, name: item.name })
    seen.add(item.name)
  })
  return duplicates
}

type RuntimeNodeField =
  | 'instructions'
  | 'verify'
  | 'outputs'
  | 'retry'
  | 'timeoutMs'
  | 'continueOnError'
  | 'provider'

/**
 * 七个运行时字段各自适用的节点类型（运行时设计文档 §4「节点类型与字段」）。
 * nodeSchema 据此做类型限制，网页编辑器复用同一份来决定属性面板展示哪些
 * 字段，不另抄一份。provider 只适用于 agent，它的用途是 opencode 的
 * provider/model。
 */
export const NODE_FIELD_TYPES: ReadonlyArray<
  readonly [RuntimeNodeField, readonly NodeType[]]
> = [
  ['instructions', ['agent', 'skill']],
  ['verify', ['agent', 'skill', 'command']],
  ['outputs', ['agent', 'skill', 'command']],
  ['retry', ['agent', 'skill', 'command']],
  ['timeoutMs', ['agent', 'skill', 'command']],
  ['continueOnError', ['agent', 'skill', 'command']],
  ['provider', ['agent']],
]

/**
 * 单个节点的 schema。字段分为通用字段、运行时字段与类型特有字段：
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
 * 运行时字段（全部可选，适用类型见 NODE_FIELD_TYPES，由下方 superRefine
 * 强制）：
 * - `instructions`：交给 agent 的任务说明
 * - `verify`：节点完成后依次执行的验收命令，非空字符串数组
 * - `outputs`：节点的产出声明，name 在节点内唯一
 * - `retry`：失败后的重试策略
 * - `timeoutMs`：任务的超时时间（毫秒），正整数
 * - `continueOnError`：节点失败后是否继续执行下游
 * - `provider`：模型提供方，用于 opencode 的 provider/model
 *
 * 这些字段不设 default 和 transform：未声明时解析结果里就没有这个键，
 * 不含新字段的旧流水线编译产物才能逐字节不变；缺省行为由运行时解释。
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
    instructions: z.string().min(1).optional(),
    verify: z.array(z.string().min(1)).min(1).optional(),
    outputs: z.array(outputSchema).min(1).optional(),
    retry: retrySchema.optional(),
    timeoutMs: z.int().min(1).optional(),
    continueOnError: z.boolean().optional(),
    provider: z.string().min(1).optional(),
    over: foreachSchema.shape.over.optional(),
    as: foreachSchema.shape.as,
    maxParallel: foreachSchema.shape.maxParallel,
    body: foreachSchema.shape.body.optional(),
    max: loopSchema.shape.max.optional(),
    until: loopSchema.shape.until,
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
    if (node.type === 'foreach') {
      if (node.over === undefined) ctx.addIssue({ code: 'custom', message: 'foreach node requires "over"' })
      if (node.body === undefined) ctx.addIssue({ code: 'custom', message: 'foreach node requires "body"' })
    }
    if (node.type === 'loop') {
      if (node.max === undefined) ctx.addIssue({ code: 'custom', message: 'loop node requires "max"' })
      if (node.body === undefined) ctx.addIssue({ code: 'custom', message: 'loop node requires "body"' })
    }
    for (const { index, name } of duplicateNames(node.outputs ?? [])) {
      ctx.addIssue({
        code: 'custom',
        message: `duplicate output name "${name}"`,
        path: ['outputs', index, 'name'],
      })
    }
    for (const [field, types] of NODE_FIELD_TYPES) {
      if (node[field] !== undefined && !types.includes(node.type)) {
        ctx.addIssue({
          code: 'custom',
          message: `"${field}" is not allowed on ${node.type} nodes`,
          path: [field],
        })
      }
    }
    for (const [field, types] of [
      ['over', ['foreach']],
      ['as', ['foreach']],
      ['maxParallel', ['foreach']],
      ['body', CONTROL_NODE_TYPES],
      ['max', ['loop']],
      ['until', ['loop']],
    ] as const) {
      if (node[field] !== undefined && !(types as readonly string[]).includes(node.type)) {
        ctx.addIssue({ code: 'custom', message: `"${field}" is not allowed on ${node.type} nodes`, path: [field] })
      }
    }
    if (CONTROL_NODE_TYPES.includes(node.type as ControlNodeType)) {
      for (const field of ['template', 'model', 'tools', 'mode', 'command'] as const) {
        if (node[field] !== undefined) {
          ctx.addIssue({ code: 'custom', message: `"${field}" is not allowed on ${node.type} nodes`, path: [field] })
        }
      }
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

const groupSchema = z.object({
  id: z.string().regex(ID_PATTERN, 'group id must match ' + ID_PATTERN),
  description: z.string().optional(),
  nodes: z.array(nodeSchema).min(1),
  edges: z.array(edgeSchema).default([]),
}).strict()

export type PipelineGroup = z.infer<typeof groupSchema>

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
 * - `inputs`：可选，流程输入的声明列表，min(1)——空数组同样无意义
 * - `env`：可选，环境变量的声明列表，min(1)
 * - `verify`：可选，全部顶层节点完成后执行的整体验收命令，每项为非空字符串
 * - `nodes`：节点列表，min(1)——没有节点的 pipeline 同样无意义
 * - `edges`：默认 `[]`——省略 edges 的单节点 pipeline 是合法形态
 */
export const pipelineSchema = z
  .object({
    apiVersion: z.literal('caesarflow/v1'),
    name: z.string().regex(ID_PATTERN, 'pipeline name must match ' + ID_PATTERN),
    description: z.string().optional(),
    targets: z.array(z.enum(TARGETS)).min(1),
    inputs: z.array(inputSchema).min(1).optional(),
    env: z.array(envSchema).min(1).optional(),
    verify: z.array(z.string().min(1)).min(1).optional(),
    maxParallel: z.int().min(1).max(64).optional(),
    nodes: z.array(nodeSchema).min(1),
    edges: z.array(edgeSchema).default([]),
    groups: z.array(groupSchema).min(1).optional(),
  })
  // 与 nodeSchema 的 .strict() 同理：顶层拒绝未知键（如误写的 foobar），
  // 让拼写/冗余字段尽早暴露。
  .strict()
  .superRefine((pipeline, ctx) => {
    // inputs 与 env 各自列表内的 name 必须唯一，报错落在重复的那一项上
    for (const [field, kind] of [
      ['inputs', 'input'],
      ['env', 'env'],
    ] as const) {
      for (const { index, name } of duplicateNames(pipeline[field] ?? [])) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate ${kind} name "${name}"`,
          path: [field, index, 'name'],
        })
      }
    }
  })

export type PipelineNode = z.infer<typeof nodeSchema>
export type Pipeline = z.infer<typeof pipelineSchema>
