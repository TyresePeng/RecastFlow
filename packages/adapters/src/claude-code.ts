/**
 * @file claude-code 适配器：caesarflow/v1 pipeline → claude-code 原生配置
 * （spec §4 编译映射）。产物布局：
 *
 * - agent 节点   → `.claude/agents/<id>.md`（frontmatter + 模板正文 + Flow 段）
 * - skill 节点   → `.claude/skills/<template>/SKILL.md`
 * - 入口         → `.claude/commands/pipeline-<name>.md`（shared.entryCommand）
 * - hooks        → `.claude/hooks/caesarflow-report.mjs` + `.claude/settings.json`
 *
 * hooks 通道按 spike 决策块落地：
 * 优先 SubagentStart/SubagentStop 专用事件，另挂 PreToolUse matcher 兼容旧版本
 * 工具名（新文档为 Agent，旧版为 Task）；v2（Plan 6）起 PreToolUse/PostToolUse
 * 拦截全量工具上报 tool_start/tool_done（观察台）。settings.json 走**合并写**
 * （{@link mergeClaudeSettings}，保留用户既有配置，绝不整体覆盖）。
 * compile 是纯函数（同输入必同输出、无写盘）——golden 快照测试与 deploy diff
 * 都依赖此确定性；projectRoot 只用于**只读**解析项目本地技能。
 */
import { existsSync } from 'node:fs'
import type { CliAdapter, CompiledFile, DetectResult } from '@recastflow/core'
import type { Pipeline, PipelineNode } from '@recastflow/core'
import { BUILTIN_AGENT_TEMPLATES, resolveSkillContent } from './templates.js'
import { assertSafeSegment, delegateBody, detectDetails, entryCommand, flowSection, pipelineScopes, renderFrontmatter, taskSection, which } from './shared.js'

/** 非内置模板 agent 的 spawn 工具提示：claude-code 现文档为 Agent，旧版为 Task（spike）。 */
const SPAWN_TOOL_HINT = 'Ensure the "Agent" (formerly "Task") tool is available to this wrapper.'

/**
 * 单个 agent 节点 → `.claude/agents/<id>.md`。
 *
 * 模板解析：内置表命中 → 正文用模板 prompt；未命中 → 视为对用户项目已有
 * agent 的引用，正文走 {@link delegateBody}（spawn 工具提示注入本侧文案）；
 * template 缺省（schema 允许 agent 无 template）→ 回退用节点 id，绝不渲染出
 * "undefined" 字样。节点声明了 instructions 时，{@link taskSection} 的
 * `## Task` 段插在模板正文（或 spawn 工具提示）与 `## Flow` 之间。
 * frontmatter：name 一律取节点 id（与入口 command 的 delegate 名一致），
 * description 回退链为 模板 description → template 名 → 节点 id。
 */
function agentFile(p: Pipeline, n: PipelineNode & { type: 'agent' }): CompiledFile {
  const builtin = n.template ? BUILTIN_AGENT_TEMPLATES[n.template] : undefined
  const body = builtin
    ? `${builtin.prompt}\n\n${taskSection(n)}## Flow\n${flowSection(p, n)}`
    : delegateBody(n.template, n.id, flowSection(p, n), SPAWN_TOOL_HINT, taskSection(n))
  const fm = renderFrontmatter({
    name: n.id,
    description: builtin?.description ?? n.template ?? n.id,
    tools: n.tools,
    model: n.model,
  })
  return { path: `.claude/agents/${n.id}.md`, content: `${fm}\n${body}\n` }
}

/**
 * 单个 skill 节点 → `.claude/skills/<template>/SKILL.md`。
 *
 * 路径安全守卫：{@link assertSafeSegment}（shared，两家 adapter 共用）——template
 * 是自由字符串（zod 仅约束 string），直接拼进产物路径可能产生目录穿越
 * （如 "../evil"）或隐藏目录（".hidden"）——compile 期直接抛错。
 * 目录名回退链：template 名 → 节点 id；正文解析走 {@link resolveSkillContent}
 * （统一解析函数：**本地 > 内置**——本地 skills/<template>/SKILL.md 命中时
 * 覆盖内置正文，Plan 6 锁定决策）；无本地副本且非内置 → 项目 skill 引用说明
 * （同样绝不渲染 "undefined"）；description 回退链：解析结果 → template 名 →
 * 节点 id 兜底（frontmatter 缺 description 的 skill 不被宿主展示）。
 */
function skillFile(p: Pipeline, n: PipelineNode & { type: 'skill' }, projectRoot: string): CompiledFile {
  const dirName = n.template ?? n.id
  assertSafeSegment(dirName, `node "${n.id}": skill template`)
  const resolved = n.template ? resolveSkillContent(n.template, projectRoot) : undefined
  const fm = renderFrontmatter({ name: n.id, description: resolved?.description ?? n.template ?? n.id })
  const body = resolved?.body ?? `Reference the project skill "${n.template ?? n.id}".`
  return { path: `.claude/skills/${dirName}/SKILL.md`, content: `${fm}\n${body}\n\n${taskSection(n)}## Flow\n${flowSection(p, n)}\n` }
}

/**
 * claude-code hook 上报脚本源码（编译产物，写入 `.claude/hooks/caesarflow-report.mjs`，
 * 由 settings.json 的 command hook 以 `node .claude/hooks/caesarflow-report.mjs` 调起）。
 *
 * v2（Plan 6 观察台）：在既有节点事件（SubagentStart/SubagentStop 与
 * PreToolUse(Task|Agent) 兼容兜底）之上，PreToolUse/PostToolUse 拦截**全量工具**
 * → tool_start/tool_done。元数据粒度（锁定决策：标准元数据，对话/文件内容永不
 * 进系统）：
 * - Write/Edit/Read/NotebookEdit 等 file 类工具 → path（tool_input 的
 *   file_path/notebook_path，取先命中者）；
 * - Bash → command 截断 200 字符（隐私边界：只留命令摘要，不留全文）；
 * - Grep/Glob → pattern 和 scope。工具调用 ID 用于配对。
 * - Task/Agent（spawn 工具）**不写 tool 事件**：节点生命周期由 node_start/
 *   node_done 专属路径记录（且两者在同一 PreToolUse 会重叠），再写 tool 事件
 *   会在时间线上产生双重记录。
 * - PostToolUseFailure 提供明确的失败标记。
 *
 * deploy 与 observe 安装的是同一份脚本（"安装即监控"）。JSON 解析栈与 v1
 * 相同（node 内置 JSON.parse，不引入 jq/bash 依赖）。
 *
 * 边界说明：这是 Plan 2 的独立过渡脚本——Plan 3 将以 `recastflow hook` 子命令取代
 * （stdin JSON 协议相同；node_done 与最近 node_start 的配对归属逻辑在彼处完善）。
 *
 * 真机验证遗留 TODO：hooks spike
 * 对本通道仅有文档级验证；v2 的 tool 事件通道已由测试以 node 真执行驱动 stdin
 * JSON 覆盖（claude-code.test.ts HOOK_SCRIPT v2 组），但真实 claude-code 会话中
 * 的端到端验证仍待用户实测（Plan 6 Task 8）。
 *
 * 防御性约定（hooks 绝不能破坏宿主 CLI）：stdin 读取、JSON 解析、事件映射、落盘
 * 任一环节失败都静默 exit 0，不产生 stderr 输出。
 */
export const HOOK_SCRIPT = `#!/usr/bin/env node
// recastflow hook emitter (v2: full-tool telemetry + node events).
// - Node events: SubagentStart/SubagentStop (preferred) + PreToolUse on Task|Agent
//   as fallback for older CLIs without Subagent* events.
// - Tool events (Plan 6 observatory): PreToolUse/PostToolUse on ALL tools emit
//   tool_start/tool_done with the call ID and bounded file, shell or search metadata.
// - Spawn tools (Task/Agent) never emit tool events: their lifecycle is owned by
//   node_start/node_done (and both fire on the same PreToolUse) — a tool event
//   would double-record on the timeline.
// - PostToolUseFailure records an explicit failure without the error text.
// Real-machine verification is still pending.
// Hooks must never break the host CLI: any error is swallowed, exit code stays 0.
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// Shell metadata is limited to a command preview and a short description.
const COMMAND_LIMIT = 200
const DESCRIPTION_LIMIT = 160
// File-class tools carry the target path under one of these keys (varies across CLI versions).
const FILE_PATH_KEYS = ['file_path', 'notebook_path']

// Extract a file path or a bounded shell command and its tool-supplied description.
const metadataOf = (toolName, toolInput) => {
  if (!toolInput || typeof toolInput !== 'object') return {}
  if (toolName === 'Skill') {
    const { skill } = toolInput
    return typeof skill === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(skill) ? { skill } : {}
  }
  if (toolName === 'Grep' || toolName === 'Glob') {
    const { pattern, path } = toolInput
    return {
      ...(typeof pattern === 'string' && pattern.length > 0 ? { pattern: pattern.slice(0, COMMAND_LIMIT) } : {}),
      ...(typeof path === 'string' && path.length > 0 ? { scope: path.slice(0, 4096) } : {}),
    }
  }
  for (const key of FILE_PATH_KEYS) {
    const value = toolInput[key]
    if (typeof value === 'string' && value.length > 0) return { path: value }
  }
  if (toolName === 'Bash') {
    const { command, description: rawDescription } = toolInput
    const description = typeof rawDescription === 'string'
      ? rawDescription.trim().slice(0, DESCRIPTION_LIMIT).trimEnd()
      : ''
    return {
      ...(typeof command === 'string' && command.length > 0 ? { command: command.slice(0, COMMAND_LIMIT) } : {}),
      ...(description ? { description } : {}),
    }
  }
  return {}
}

// Node names must be strings: any other shape (number/object from a hostile or
// drifted payload) would violate the node event contract (node: string) — skip
// silently, mirroring the opencode plugin's resolveNode.
const asNode = (v) => (typeof v === 'string' && v.length > 0 ? v : null)

const writeEvent = async (sessionId, event) => {
  // NOTE: assumes claude is launched at the project root; a subdirectory launch
  // writes to <subdir>/.caesarflow/sessions. Plan 3's \`recastflow hook\` will
  // resolve the root by walking up for .caesarflow/ instead.
  const dir = join(process.cwd(), '.caesarflow', 'sessions')
  await mkdir(dir, { recursive: true })
  // session_id is host-generated (UUID in practice); sanitize is defense-in-depth
  // and kept identical to the opencode side (writeRecord) so both adapters emit
  // the same filename alphabet for one session.
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_')
  await appendFile(join(dir, safe + '.jsonl'), JSON.stringify(event) + '\\n')
}

let raw = ''
process.stdin.on('data', (d) => { raw += d })
process.stdin.on('end', async () => {
  try {
    const input = JSON.parse(raw)
    const sessionId = input.session_id
    if (!sessionId) process.exit(0)
    const eventName = input.hook_event_name
    const tool = input.tool_name
    const callId = input.tool_use_id
    const call = typeof callId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(callId) ? { callId } : {}
    let kind = null
    let node = null
    let toolEvent = null
    if (eventName === 'SubagentStart') {
      kind = 'node_start'
      node = asNode(input.agent_type)
    } else if (eventName === 'SubagentStop') {
      kind = 'node_done'
      node = asNode(input.agent_type)
    } else if (eventName === 'PreToolUse' && (tool === 'Task' || tool === 'Agent')) {
      // NOTE: modern CLIs also fire SubagentStart for the same spawn — duplicate node_start events are expected; core's applyEvent reducer is last-event-wins.
      // NOTE: on legacy CLIs without SubagentStop, node_done is never recorded (sessions appear in-progress); Plan 3 supersedes.
      // NOTE: spawn tools stop here — no tool_start for Task/Agent (see header).
      kind = 'node_start'
      node = asNode(input.tool_input ? input.tool_input.subagent_type : null)
    } else if (eventName === 'PreToolUse' && typeof tool === 'string' && tool.length > 0) {
      toolEvent = { ts: Date.now(), event: 'tool_start', tool, ...call, ...metadataOf(tool, input.tool_input) }
    } else if ((eventName === 'PostToolUse' || eventName === 'PostToolUseFailure') && tool !== 'Task' && tool !== 'Agent' && typeof tool === 'string' && tool.length > 0) {
      toolEvent = { ts: Date.now(), event: 'tool_done', tool, ...call,
        ...(eventName === 'PostToolUseFailure' ? { status: 'failed' } : {}),
      }
    }
    if (toolEvent) {
      await writeEvent(sessionId, toolEvent)
      process.exit(0)
    }
    if (!kind || !node) process.exit(0)
    await writeEvent(sessionId, { ts: Date.now(), event: kind, node: node })
  } catch {
    process.exit(0) // hooks must never break the CLI
  }
})
`

/**
 * settings.json 产物路径常量：claude-code 的 hooks 注册文件。compile 产出
 * "recastflow 全量 hooks 段"内容，deploy 时经 {@link mergeClaudeSettings} 与
 * 用户已有文件合并（见 flow.ts 的合并写说明）。
 */
export const CLAUDE_SETTINGS_PATH = '.claude/settings.json'

/**
 * recastflow 拥有的 hooks 事件集合（compile 产出的 keys）。合并写时以
 * {@link HOOK_COMMAND_MARKER} 识别磁盘上的 recastflow 旧条目（含该标记的
 * hook entry 一律视为本工具所有、先剔除再追加新条目——替换语义），用户
 * 手工添加的其它 hooks 不受影响。
 */
const CAESARFLOW_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop'] as const

/**
 * recastflow hook 条目的产物指纹（合并写时识别本工具拥有的条目）。选定部署的
 * hook 上报脚本文件名 {@link HOOK_SCRIPT}（`.claude/hooks/caesarflow-report.mjs`，
 * 经 {@link observerArtifacts} 注册的安装产物之一）——宽泛的 `recastflow` 子串会把
 * 用户 hook 路径恰含该字样的条目误判为本工具所有而剔除；产物文件名是本工具
 * 独有、用户条目不会命中的强指纹。
 */
const HOOK_COMMAND_MARKER = 'caesarflow-report.mjs'

/**
 * 合并写 settings.json（Plan 6 锁定决策，取代 v1 的整体覆盖）：
 *
 * - `existingText` 为磁盘现状（null = 文件不存在）；缺失、坏 JSON、非对象
 *   JSON（如手滑写成 `[]`）一律视为空对象——deploy 绝不被用户的手改文件
 *   阻塞，且坏文件被 v2 结构替换后自动"修复"。
 * - 保留全部既有顶层键（model/permissions 等）与用户自己的 hooks 条目；
 * - 只更新 recastflow 拥有的条目：先按 {@link HOOK_COMMAND_MARKER} 从既有
 *   hooks 里剔除本工具旧条目（替换语义、幂等的关键），再追加 compile 产出
 *   的新条目。识别方式选定 hook command 里的产物脚本名 `caesarflow-report.mjs`
 *   ——matcher/事件名都可能被用户仿写，宽泛子串（如 `recastflow`）还会误伤
 *   路径恰含该字样的用户条目，产物文件名是本工具独有的强指纹。
 * - 幂等：对合并结果重跑同一合并输入，输出逐字节相同（旧条目被剔除后追加
 *   相同内容）。
 *
 * 纯函数（无 IO）：读磁盘发生在 flow.ts 的部署编排层，本函数只做文本进文本出。
 */
export function mergeClaudeSettings(existingText: string | null, compiledText: string): string {
  let base: unknown = {}
  if (existingText !== null) {
    try {
      base = JSON.parse(existingText)
    } catch {
      base = {} // 坏 JSON 视为空对象：不阻塞 deploy，也不吞掉编译产物
    }
  }
  const root = (typeof base === 'object' && base !== null && !Array.isArray(base)
    ? { ...(base as Record<string, unknown>) }
    : {}) as Record<string, unknown>

  const compiled = JSON.parse(compiledText) as { hooks?: Record<string, unknown> }
  const existingHooks = (typeof root.hooks === 'object' && root.hooks !== null && !Array.isArray(root.hooks)
    ? { ...(root.hooks as Record<string, unknown>) }
    : {}) as Record<string, unknown[]>

  // 逐事件剔除 recastflow 旧条目（hook command 含指纹标记），保留用户条目；
  // 事件数组形状异常（非数组）时原样保留——合并只动本工具拥有的形状
  const isOwned = (entry: unknown): boolean =>
    typeof entry === 'object' && entry !== null && JSON.stringify(entry).includes(HOOK_COMMAND_MARKER)
  const mergedHooks: Record<string, unknown[]> = {}
  for (const [event, entries] of Object.entries(existingHooks)) {
    mergedHooks[event] = Array.isArray(entries) ? entries.filter(e => !isOwned(e)) : entries
  }
  for (const event of CAESARFLOW_HOOK_EVENTS) {
    const fresh = compiled.hooks?.[event]
    if (Array.isArray(fresh)) mergedHooks[event] = [...(mergedHooks[event] ?? []), ...fresh]
  }
  root.hooks = mergedHooks
  return JSON.stringify(root, null, 2) + '\n'
}

/** 类型谓词：PipelineNode 的 type 字段是联合属性而非判别联合，compile 循环靠它完成窄化。 */
const isAgent = (n: PipelineNode): n is PipelineNode & { type: 'agent' } => n.type === 'agent'
const isSkill = (n: PipelineNode): n is PipelineNode & { type: 'skill' } => n.type === 'skill'

/**
 * observe 与 deploy 共用的 claude-code「安装段」产物（Plan 6「安装即监控」）：
 * hook 上报脚本 + settings.json 的 recastflow hooks 段。单一来源的理由：
 * observe 安装的就是 deploy 会装的钩子，两处各写一份产物清单必然漂移
 * （改脚本忘同步另一侧）——compile 与 observe 安装都从本函数取件，
 * 「产物形状 = deploy 安装产物形状」由测试钉死。
 *
 * settings.json 这里产出的是 recastflow 全量 hooks 段（PreToolUse 不带
 * matcher = 拦截全量工具；PostToolUse 为 v2 新增的 tool_done 通道）；
 * **合并写**（保留用户既有键与 hooks）发生在编排层：deploy 走
 * flow.ts 的 withSettingsMerged，observe 安装同径——compile 保持纯函数，
 * 不读磁盘。
 */
export function observerArtifacts(): CompiledFile[] {
  const hookCommand = { type: 'command', command: 'node .claude/hooks/caesarflow-report.mjs' }
  const settings = {
    hooks: {
      PreToolUse: [{ hooks: [hookCommand] }],
      PostToolUse: [{ hooks: [hookCommand] }],
      PostToolUseFailure: [{ hooks: [hookCommand] }],
      SubagentStart: [{ hooks: [hookCommand] }],
      SubagentStop: [{ hooks: [hookCommand] }],
    },
  }
  return [
    { path: '.claude/hooks/caesarflow-report.mjs', content: HOOK_SCRIPT },
    { path: CLAUDE_SETTINGS_PATH, content: JSON.stringify(settings, null, 2) + '\n' },
  ]
}

/**
 * claude-code 适配器实例。detect 探测安装状态的两类信号：项目 marker 目录
 * （`<root>/.claude`）与 PATH 上的 `claude` 二进制（探测逻辑共用 shared 的
 * {@link which} / {@link detectDetails}）——任一命中即 installed，details
 * 注明命中的是哪类。compile 按节点顺序产出 agent/skill 文件，随后固定追加
 * 入口 command 与安装段（hook 脚本 + settings.json，见 {@link observerArtifacts}）。
 */
export const claudeCodeAdapter: CliAdapter = {
  target: 'claude-code',
  capabilities: {
    displayName: 'Claude Code',
    nodeTypes: ['agent', 'skill', 'gate', 'command', 'foreach', 'loop'],
    edgeConditions: ['always', 'on-success', 'on-failure'],
    observe: true,
  },
  async detect(projectRoot: string): Promise<DetectResult> {
    const hasDir = existsSync(`${projectRoot}/.claude`)
    const hasBin = await which('claude')
    return { target: 'claude-code', installed: hasDir || hasBin, details: detectDetails(hasDir, hasBin) }
  },
  compile(pipeline: Pipeline, projectRoot: string): CompiledFile[] {
    const files: CompiledFile[] = []
    for (const scope of pipelineScopes(pipeline)) {
      for (const n of scope.nodes) {
        if (isAgent(n)) files.push(agentFile(scope, n))
        if (isSkill(n)) files.push(skillFile(scope, n, projectRoot))
      }
    }
    files.push({ path: `.claude/commands/pipeline-${pipeline.name}.md`, content: entryCommand(pipeline) })
    files.push(...observerArtifacts())
    return files
  },
}
