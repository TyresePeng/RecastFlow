/**
 * 共享编译工具：两家 CLI adapter（claude-code / opencode）编译 pipeline 时
 * 复用的纯文本拼装函数（spec §4 的落地）。
 *
 * 职责边界：
 * - {@link artifactPath}：节点产物路径约定（docs/recastflow/<pipeline>/<node>.md）
 * - {@link renderFrontmatter}：agent/skill/command 文件头的 YAML frontmatter 渲染，
 *   标量一律单引号包裹（内嵌单引号按 YAML 规则双写），并跳过 undefined / 空串 / 空数组字段
 * - {@link taskSection}：节点级"任务说明段"（`## Task` + instructions 原文），
 *   插在 agent/skill 定义文件的模板正文与 `## Flow` 之间；未声明时为空串
 * - {@link flowSection}：节点级"流程上下文段"（上游产物在哪、你产出什么、
 *   完成后交给谁），spec §4 软约束文本；gate 按 mode 区分 human/auto 文案，
 *   command 节点为确定性命令、无 markdown 产物；声明了 outputs / verify 的节点
 *   在产物行之后追加产出与验收两行
 * - {@link entryCommand}：pipeline 入口 command 正文——流程输入与环境变量声明、
 *   按 topo 序列出执行步骤与各步骤的执行设置（验收命令、产出、重试、超时、
 *   失败后继续）、gate 审批提示、产物路径约定与整体验收命令
 * - {@link which} / {@link detectDetails}：detect 安装探测的两块共用逻辑
 *   （PATH 二进制探测、四态 details 文案）——这是本模块仅有的两处 IO 函数，
 *   其余均为纯文本拼装
 *
 * 运行时字段（运行时设计文档 §4）只在声明时输出文本：不含这些字段的旧流水线，
 * 编译产物逐字节不变。provider 不产生任何产物文本（它只用于 opencode 的
 * provider/model，属于后续阶段）。
 *
 * 除上述两个 detect 助手外全部为纯函数（无 IO、无状态），供 templates 编译器
 * 与后续 adapter 复用。
 */
import { execFile } from 'node:child_process'
import type { NodeOutput, NormalizedPipelineEdge, Pipeline, PipelineNode } from '@recastflow/core'
import { normalizeEdge, topoOrder } from '@recastflow/core'

/** 产物根目录约定：所有编译出的节点产物都落在该目录下。 */
export const ARTIFACT_ROOT = 'docs/recastflow'

/** 节点产物路径：<root>/<pipeline>/<node>.md。 */
export function artifactPath(pipelineName: string, nodeId: string): string {
  return `${ARTIFACT_ROOT}/${pipelineName}/${nodeId}.md`
}

/**
 * 路径段安全守卫：template 等自由字符串（zod 仅约束 string）直接拼进产物
 * 路径可能产生目录穿越（如 "../evil"）或隐藏目录（".hidden"）——compile 期
 * 直接抛错（deploy 侧守卫之前的第二道防线，且保证 golden 快照路径恒安全）。
 * 两家 adapter 的 skillFile 共用；kind 为报错时的字段说明（如 "skill template"）。
 */
export function assertSafeSegment(name: string, kind: string): void {
  if (name.includes('/') || name.includes('..') || name.startsWith('.')) {
    throw new Error(
      `${kind} "${name}" is not a safe directory name (must not contain "/", ".." or start with ".")`,
    )
  }
}

/**
 * 节点任务说明段：节点声明了 `instructions` 时返回 `## Task` 段（标题 + 说明
 * 原文 + 段后空行），由调用方插在 `## Flow` 之前；未声明时返回空串，旧流水线
 * 的产物逐字节不变。说明原样输出（不 trim）：它不是 shell，多行与空白都
 * 原样交给 agent 阅读。
 */
export function taskSection(node: PipelineNode): string {
  return node.instructions === undefined ? '' : `## Task\n${node.instructions}\n\n`
}

/**
 * agent 节点非内置模板时的委托正文（两家 adapter 共用）：正文为"委托给用户
 * 项目已有的 agent"说明 + spawn 工具提示行 + 任务说明段 + Flow 段。目标差异
 * 仅体现在 spawnToolHint（claude-code 为 Agent（旧版 Task）、opencode 为 task），
 * 由调用方注入；delegate 名回退链 template 名 → 节点 id，绝不渲染 "undefined"。
 * task 缺省为空串，原有调用不变。
 */
export function delegateBody(template: string | undefined, id: string, flow: string, spawnToolHint: string, task = ''): string {
  const delegate = template ?? id
  return `Delegate to the existing project agent named "${delegate}".\n${spawnToolHint}\n\n${task}## Flow\n${flow}`
}

type FrontmatterValue = string | string[] | undefined

/** YAML 单引号标量：整体包 '...'，内嵌单引号双写（''）。 */
const quoteYaml = (v: string): string => `'${v.replaceAll("'", "''")}'`

const isNonEmptyValue = (v: FrontmatterValue): v is string | string[] =>
  v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)

/** 渲染 YAML frontmatter 块；标量一律单引号包裹，undefined / 空串 / 空数组字段直接跳过。 */
export function renderFrontmatter(fields: Record<string, FrontmatterValue>): string {
  const lines = Object.entries(fields)
    .filter((entry): entry is [string, string | string[]] => isNonEmptyValue(entry[1]))
    .map(([k, v]) => Array.isArray(v) ? `${k}:\n${v.map(x => `  - ${quoteYaml(x)}`).join('\n')}` : `${k}: ${quoteYaml(v)}`)
  return `---\n${lines.join('\n')}\n---\n`
}

function edgesOf(p: Pipeline): NormalizedPipelineEdge[] {
  return p.edges.map(edge => normalizeEdge(edge))
}

function branchLabel(edge: NormalizedPipelineEdge): string {
  return edge.label === undefined ? edge.when : `${edge.when}, label "${edge.label}"`
}

function sourceName(edge: NormalizedPipelineEdge): string {
  return edge.when === 'always' ? edge.from : `${edge.from} (${branchLabel(edge)})`
}

function targetName(edge: NormalizedPipelineEdge): string {
  return edge.when === 'always' ? edge.to : `${edge.to} (${branchLabel(edge)})`
}

/** 条件入边指令：入口 command 与节点 Flow 共用，确保两处不会写出相反语义。 */
function incomingBranchInstruction(edge: NormalizedPipelineEdge): string {
  if (edge.when === 'on-success') {
    return `Branch (${branchLabel(edge)}): run this step only if ${edge.from} succeeded; skip it if ${edge.from} failed.`
  }
  if (edge.when === 'on-failure') {
    return `Branch (${branchLabel(edge)}): run this step only if ${edge.from} failed; skip it if ${edge.from} succeeded.`
  }
  return ''
}

/** 条件出边指令：明确当前节点每种结果应交给谁，以及相反结果不得走该分支。 */
function outgoingBranchInstruction(edge: NormalizedPipelineEdge): string {
  if (edge.when === 'on-success') {
    return `Branch (${branchLabel(edge)}): when this step succeeds, hand off to ${edge.to}; when it fails, do not hand off to ${edge.to}.`
  }
  if (edge.when === 'on-failure') {
    return `Branch (${branchLabel(edge)}): when this step fails, hand off to ${edge.to}; when it succeeds, do not hand off to ${edge.to}.`
  }
  return ''
}

/** 验收命令清单：每条命令加双引号，多条之间用 ", then " 连接（Flow 段与入口 command 共用）。 */
const quotedCommands = (commands: string[]): string => commands.map(command => `"${command}"`).join(', then ')

/** 产出清单：`<名称> (<类型>)`，type 缺省为 string，多个之间用逗号连接（Flow 段与入口 command 共用）。 */
const outputList = (outputs: NodeOutput[]): string => outputs.map(output => `${output.name} (${output.type ?? 'string'})`).join(', ')

/** 说明后缀：有说明时返回 `: <说明>`，否则空串（输入与环境变量清单共用）。 */
const descriptionSuffix = (description: string | undefined): string => description === undefined ? '' : `: ${description}`

/** 节点流程段：上游产物在哪、你产出什么、完成后交给谁（spec §4 软约束文本）；
 *  gate 按 mode 给出 human（等待审批）/ auto（自动放行）文案；command 节点无产物行；
 *  声明了 outputs / verify 时在产物行之后追加产出与验收两行。
 *  条件边额外生成成功/失败与跳过指令；纯 always 图保持原有逐字节输出。 */
export function flowSection(p: Pipeline, node: PipelineNode): string {
  const edges = edgesOf(p)
  const ups = edges.filter(edge => edge.to === node.id)
  const downs = edges.filter(edge => edge.from === node.id)
  const conditionalUps = ups.filter(edge => edge.when !== 'always')
  const conditionalDowns = downs.filter(edge => edge.when !== 'always')
  const parts: string[] = []
  parts.push(ups.length === 0
    ? `Upstream: No upstream node. Gather requirements from the user request.`
    : `Upstream: ${ups.map(sourceName).join(', ')}. Read their artifacts under ${ARTIFACT_ROOT}/${p.name}/ before starting.`)
  for (const edge of conditionalUps) parts.push(incomingBranchInstruction(edge))
  if (node.type !== 'command') {
    parts.push(`Your artifact: write your result to ${artifactPath(p.name, node.id)}.`)
  }
  if (node.outputs !== undefined) {
    parts.push(`Outputs: ${outputList(node.outputs)}. State them explicitly so the next step can pick them up.`)
  }
  if (node.verify !== undefined) {
    parts.push(`Acceptance checks: after this step, run ${quotedCommands(node.verify)}; every command must exit 0.`)
  }
  const downstreamNames = downs.map(targetName).join(', ')
  if (node.type === 'gate') {
    if (node.mode === 'auto') {
      parts.push(downs.length === 0
        ? 'Gate (auto): summarize the completed work to close the pipeline.'
        : `Gate (auto): summarize the completed work and proceed to ${downstreamNames}.`)
    } else {
      parts.push(downs.length === 0
        ? 'Gate: summarize the completed work, then wait for human approval before ending.'
        : `Gate: summarize the completed work, then ask the user for approval (AskUserQuestion style) before handing off to ${downstreamNames}.`)
    }
  } else if (downs.length === 0) {
    parts.push('Downstream: none. This is the final step.')
  } else if (conditionalDowns.length > 0) {
    parts.push(`Downstream: ${downstreamNames}. Follow only the branch whose condition matches this step's result.`)
  } else {
    parts.push(`Downstream: ${downstreamNames}. After finishing, hand off there.`)
  }
  for (const edge of conditionalDowns) parts.push(outgoingBranchInstruction(edge))
  if (conditionalUps.length > 0 || conditionalDowns.length > 0) {
    parts.push('Branch semantics: conditions are prompt-level soft constraints for the CLI/agent, not server-side scheduling by recastflow.')
  }
  return parts.map(s => `- ${s}`).join('\n')
}

/** 顶层与 group 的编译视图；group 视图只替换图节点和边，保留流水线元数据。 */
export function pipelineScopes(p: Pipeline): Pipeline[] {
  return [
    p,
    ...(p.groups ?? []).map(group => ({ ...p, nodes: group.nodes, edges: group.edges ?? [] })),
  ]
}

/**
 * 某个步骤下面的执行设置行（入口 command 的步骤循环按顺序缩进输出）：验收
 * 命令、产出、重试、超时、失败后继续，各类只在节点声明了对应字段时输出。
 * 重试行的措辞：max 为 1 用单数 attempt；on 为 transient 是 "on transient
 * failures"，否则 "after any failure"；backoffMs 缺省或为 0 表示两次尝试之间
 * 不等待。continueOnError 为 false 与缺省一样不输出。这些行只写进入口 command——
 * 重试、超时等由读取入口命令的主代理执行，agent/skill 定义文件不重复。
 */
function stepPolicyLines(node: PipelineNode): string[] {
  const lines: string[] = []
  if (node.verify !== undefined) {
    lines.push(`Verify: run ${quotedCommands(node.verify)} after this step; every command must exit 0.`)
  }
  if (node.outputs !== undefined) lines.push(`Outputs: ${outputList(node.outputs)}`)
  if (node.retry !== undefined) {
    const attempts = node.retry.max === 1 ? 'extra attempt' : 'extra attempts'
    const on = node.retry.on === 'transient' ? 'on transient failures' : 'after any failure'
    const wait = node.retry.backoffMs === undefined || node.retry.backoffMs === 0
      ? 'without waiting between attempts'
      : `waiting ${node.retry.backoffMs} ms between attempts`
    lines.push(`Retry: up to ${node.retry.max} ${attempts} ${on}, ${wait}.`)
  }
  if (node.timeoutMs !== undefined) lines.push(`Timeout: ${node.timeoutMs} ms.`)
  if (node.continueOnError === true) lines.push('On failure: continue with the next step.')
  return lines
}

function groupStepLines(p: Pipeline, body: string): string[] {
  const group = p.groups?.find(item => item.id === body)
  if (group === undefined) return []
  const scope = { ...p, nodes: group.nodes, edges: group.edges ?? [] }
  const edges = edgesOf(scope)
  const byId = new Map(group.nodes.map(node => [node.id, node]))
  return topoOrder(scope).flatMap((id) => {
    const node = byId.get(id)
    if (node === undefined) return []
    const label = node.type === 'gate'
      ? node.mode === 'auto' ? 'GATE (auto)' : 'GATE (wait for human approval)'
      : node.type === 'command' ? `run command: ${node.command}` : node.type
    const lines = [`   - ${node.id}: ${label}`]
    for (const edge of edges.filter(edge => edge.to === id && edge.when !== 'always')) {
      lines.push(`      ${incomingBranchInstruction(edge)}`)
    }
    if (node.type === 'gate' && node.mode !== 'auto') {
      lines.push('      Use an AskUserQuestion-style prompt; do NOT proceed without explicit approval.')
    }
    lines.push(...stepPolicyLines(node).map(line => `      ${line}`))
    for (const edge of edges.filter(edge => edge.from === id && edge.when !== 'always')) {
      lines.push(`      ${outgoingBranchInstruction(edge)}`)
    }
    return lines
  })
}

/** pipeline 入口 command 正文：流程输入与环境变量声明 + 执行顺序（topo）+ 各节点
 *  职责与执行设置 + gate 审批提示（仅 human gate）+ 产物路径约定 + 整体验收
 *  （仅声明了顶层 verify 时）；结尾等待提示也仅在含 human gate 时输出；
 *  skill 节点提示 follow the skill 而非委派子代理。 */
export function entryCommand(p: Pipeline): string {
  const order = topoOrder(p)
  const edges = edgesOf(p)
  const byId = new Map(p.nodes.map(n => [n.id, n]))
  const lines: string[] = [`# pipeline ${p.name}`]
  if (p.description) lines.push(p.description)
  lines.push(
    '',
    'Execute the following steps strictly in order. All artifacts go under',
    `${ARTIFACT_ROOT}/${p.name}/<node-id>.md. Read upstream artifacts before each step.`,
    '',
  )
  if (edges.some(edge => edge.when !== 'always')) {
    lines.push(
      'Conditional branches are prompt-level soft constraints for the CLI/agent, not server-side scheduling or execution by recastflow. Evaluate each condition and skip non-matching branches.',
      '',
    )
  }
  if (p.inputs !== undefined) {
    lines.push(
      'Inputs:',
      ...p.inputs.map((input) => {
        const marker = input.required === true
          ? 'required'
          : input.default === undefined ? 'optional' : `default "${input.default}"`
        return `- ${input.name} (${input.type === 'list' ? `${marker}, list` : marker})${descriptionSuffix(input.description)}`
      }),
      'Ask the user for required inputs before starting. When a step references `${input.<name>}`, pass the collected value along.',
      '',
    )
  }
  if (p.env !== undefined) {
    lines.push(
      'Environment variables:',
      ...p.env.map(env => `- ${env.name}${env.required === true ? ' (required)' : ''}${descriptionSuffix(env.description)}`),
      'Their values come from the real environment. Never ask the user for them.',
      '',
    )
  }
  for (const [i, id] of order.entries()) {
    const n = byId.get(id)
    if (!n) continue
    const label = n.type === 'gate'
      ? n.mode === 'auto'
        ? 'GATE (auto — proceed automatically after summarizing)'
        : 'GATE (wait for human approval before continuing)'
      : n.type === 'command' ? `run command: ${n.command}`
      : n.type === 'skill' ? `skill (${n.template ?? n.id}) — follow the skill "${n.template ?? n.id}"`
      : n.type === 'foreach' ? `For each item in ${n.over}, execute group ${n.body}`
      : n.type === 'loop' ? `Repeat group ${n.body}${n.until === undefined ? '' : ` until ${n.until.node} acceptance passes`}, at most ${n.max} rounds`
      : `agent (${n.template ?? n.id}) — delegate via the subagent named "${id}"`
    lines.push(`${i + 1}. ${id}: ${label}`)
    if ((n.type === 'foreach' || n.type === 'loop') && n.body !== undefined) lines.push(...groupStepLines(p, n.body))
    for (const edge of edges.filter(edge => edge.to === id && edge.when !== 'always')) {
      lines.push(`   ${incomingBranchInstruction(edge)}`)
    }
    if (n.type === 'gate' && n.mode !== 'auto') lines.push(`   Use an AskUserQuestion-style prompt; do NOT proceed without explicit approval.`)
    lines.push(...stepPolicyLines(n).map(line => `   ${line}`))
    for (const edge of edges.filter(edge => edge.from === id && edge.when !== 'always')) {
      lines.push(`   ${outgoingBranchInstruction(edge)}`)
    }
  }
  if (p.verify !== undefined) {
    lines.push(
      '',
      'Pipeline verification: run every command after the last step; all of them must exit 0.',
      ...p.verify.map(command => `- ${command}`),
    )
  }
  const hasHumanGate = [...p.nodes, ...(p.groups ?? []).flatMap(group => group.nodes)]
    .some(n => n.type === 'gate' && n.mode !== 'auto')
  if (hasHumanGate) lines.push('', 'At every human gate, stop and wait for the user. Do not skip gates.')
  return lines.join('\n')
}

/**
 * PATH 探测：`which <cmd>` 退出码 0 即认为二进制在 PATH 上。
 * 平台边界：`which` 是 POSIX 工具，Windows 上不存在——v1 明确只面向
 * macOS/Linux（Windows 支持留待后续计划）。防御性约定：任何失败（命令
 * 不存在、spawn 异常）一律 resolve false，detect 绝不向调用方抛错。
 * 两家 adapter 的 detect 共用；async（spawn 子进程耗时不可忽略）。
 */
export function which(cmd: string): Promise<boolean> {
  return new Promise(resolve => {
    try {
      execFile('which', [cmd], err => resolve(!err))
    } catch {
      resolve(false)
    }
  })
}

/**
 * detect 的四态 details 文案：marker 目录与 PATH 二进制的命中组合 →
 * 人类可读详情。仅文案纯函数——程序化判断只依赖 installed 布尔值。
 * 契约锚点：contract.test.ts 断言 details 含 'config dir'（marker 目录
 * 命中的两种文案都满足），改文案前先看该测试。
 */
export function detectDetails(hasDir: boolean, hasBin: boolean): string {
  return hasDir && hasBin
    ? 'config dir + binary found'
    : hasDir
      ? 'config dir found in project'
      : hasBin
        ? 'binary found on PATH'
        : 'not found (not installed)'
}
