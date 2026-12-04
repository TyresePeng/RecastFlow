/**
 * 共享编译工具：两家 CLI adapter（claude-code / opencode）编译 pipeline 时
 * 复用的纯文本拼装函数（spec §4 的落地）。
 *
 * 职责边界：
 * - {@link artifactPath}：节点产物路径约定（docs/recastflow/<pipeline>/<node>.md）
 * - {@link renderFrontmatter}：agent/skill/command 文件头的 YAML frontmatter 渲染，
 *   标量一律单引号包裹（内嵌单引号按 YAML 规则双写），并跳过 undefined / 空串 / 空数组字段
 * - {@link flowSection}：节点级"流程上下文段"（上游产物在哪、你产出什么、
 *   完成后交给谁），spec §4 软约束文本；gate 按 mode 区分 human/auto 文案，
 *   command 节点为确定性命令、无 markdown 产物
 * - {@link entryCommand}：pipeline 入口 command 正文——按 topo 序列出执行步骤、
 *   各节点职责、gate 审批提示与产物路径约定
 * - {@link which} / {@link detectDetails}：detect 安装探测的两块共用逻辑
 *   （PATH 二进制探测、四态 details 文案）——这是本模块仅有的两处 IO 函数，
 *   其余均为纯文本拼装
 *
 * 除上述两个 detect 助手外全部为纯函数（无 IO、无状态），供 templates 编译器
 * 与后续 adapter 复用。
 */
import { execFile } from 'node:child_process'
import type { NormalizedPipelineEdge, Pipeline, PipelineNode } from '@tyrese_guo_peng/recastflow-core'
import { normalizeEdge, topoOrder } from '@tyrese_guo_peng/recastflow-core'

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
 * agent 节点非内置模板时的委托正文（两家 adapter 共用）：正文为"委托给用户
 * 项目已有的 agent"说明 + spawn 工具提示行 + Flow 段。目标差异仅体现在
 * spawnToolHint（claude-code 为 Agent（旧版 Task）、opencode 为 task），由
 * 调用方注入；delegate 名回退链 template 名 → 节点 id，绝不渲染 "undefined"。
 */
export function delegateBody(template: string | undefined, id: string, flow: string, spawnToolHint: string): string {
  const delegate = template ?? id
  return `Delegate to the existing project agent named "${delegate}".\n${spawnToolHint}\n\n## Flow\n${flow}`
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

/** 节点流程段：上游产物在哪、你产出什么、完成后交给谁（spec §4 软约束文本）；
 *  gate 按 mode 给出 human（等待审批）/ auto（自动放行）文案；command 节点无产物行。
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

/** pipeline 入口 command 正文：执行顺序（topo）+ 各节点职责 + gate 审批提示
 *  （仅 human gate）+ 产物路径约定；结尾等待提示也仅在含 human gate 时输出；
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
  for (const [i, id] of order.entries()) {
    const n = byId.get(id)
    if (!n) continue
    const label = n.type === 'gate'
      ? n.mode === 'auto'
        ? 'GATE (auto — proceed automatically after summarizing)'
        : 'GATE (wait for human approval before continuing)'
      : n.type === 'command' ? `run command: ${n.command}`
      : n.type === 'skill' ? `skill (${n.template ?? n.id}) — follow the skill "${n.template ?? n.id}"`
      : `agent (${n.template ?? n.id}) — delegate via the subagent named "${id}"`
    lines.push(`${i + 1}. ${id}: ${label}`)
    for (const edge of edges.filter(edge => edge.to === id && edge.when !== 'always')) {
      lines.push(`   ${incomingBranchInstruction(edge)}`)
    }
    if (n.type === 'gate' && n.mode !== 'auto') lines.push(`   Use an AskUserQuestion-style prompt; do NOT proceed without explicit approval.`)
    for (const edge of edges.filter(edge => edge.from === id && edge.when !== 'always')) {
      lines.push(`   ${outgoingBranchInstruction(edge)}`)
    }
  }
  const hasHumanGate = p.nodes.some(n => n.type === 'gate' && n.mode !== 'auto')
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
