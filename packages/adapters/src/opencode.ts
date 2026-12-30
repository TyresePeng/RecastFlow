/**
 * @file opencode 适配器：caesarflow/v1 pipeline → opencode 原生配置
 * （spec §4 编译映射）。产物布局：
 *
 * - agent 节点   → `.opencode/agent/<id>.md`（frontmatter + 模板正文 + Flow 段）
 * - skill 节点   → `.opencode/skills/<template>/SKILL.md`
 * - 入口         → `.opencode/commands/pipeline-<name>.md`（shared.entryCommand）
 * - 会话上报插件 → `.opencode/plugins/caesarflow.ts`（自动发现加载）
 *
 * opencode 无 settings.json 等价物——`.opencode/plugins/` 下的插件被宿主自动
 * 发现加载，无需任何注册配置。agent frontmatter 为 { name, description, mode }
 * 三件套（mode: subagent 表示子代理）；DSL 的 tools/model 不在 opencode 侧落地
 * ——opencode 的 tools frontmatter 是"工具名→布尔开关"映射而非白名单数组，
 * 语义不同，v1 暂不映射。正文文本（Flow 段、入口 command）与 claude-code 侧
 * 完全共用（shared.flowSection / shared.entryCommand），目标无关。
 * compile 是纯函数（同输入必同输出、无写盘）——golden 快照测试与 deploy diff
 * 都依赖此确定性；projectRoot 只用于只读解析项目本地技能（本地 > 内置）。
 */
import { existsSync } from 'node:fs'
import type { CliAdapter, CompiledFile, DetectResult } from '@recastflow/core'
import type { Pipeline, PipelineNode } from '@recastflow/core'
import { BUILTIN_AGENT_TEMPLATES, resolveSkillContent } from './templates.js'
import { assertSafeSegment, delegateBody, detectDetails, entryCommand, flowSection, pipelineScopes, renderFrontmatter, taskSection, which } from './shared.js'

/** 非内置模板 agent 的 spawn 工具提示：opencode 的 spawn 工具名为 task。 */
const SPAWN_TOOL_HINT = 'Ensure the "task" tool is available to this wrapper.'

/**
 * 单个 agent 节点 → `.opencode/agent/<id>.md`。
 *
 * 与 claude-code 侧同构：模板解析（内置表命中 → 模板 prompt；未命中 → 用户
 * 项目已有 agent 的委托说明，走 {@link delegateBody} 注入本侧 spawn 工具提示）、
 * frontmatter 回退链（description：模板 description → template 名 → 节点 id，
 * 绝不渲染 "undefined"）、Flow 段共用 shared.flowSection。差异仅在 frontmatter
 * 字段集：opencode 用 mode: subagent 标记子代理，无 tools/model 白名单（语义
 * 不同，见文件头注记）。节点声明了 instructions 时，{@link taskSection} 的
 * `## Task` 段插在模板正文（或 spawn 工具提示）与 `## Flow` 之间。
 */
function agentFile(p: Pipeline, n: PipelineNode & { type: 'agent' }): CompiledFile {
  const builtin = n.template ? BUILTIN_AGENT_TEMPLATES[n.template] : undefined
  const body = builtin
    ? `${builtin.prompt}\n\n${taskSection(n)}## Flow\n${flowSection(p, n)}`
    : delegateBody(n.template, n.id, flowSection(p, n), SPAWN_TOOL_HINT, taskSection(n))
  const fm = renderFrontmatter({
    name: n.id,
    description: builtin?.description ?? n.template ?? n.id,
    mode: 'subagent',
  })
  return { path: `.opencode/agent/${n.id}.md`, content: `${fm}\n${body}\n` }
}

/**
 * 单个 skill 节点 → `.opencode/skills/<template>/SKILL.md`。
 *
 * 目录布局与 claude 相同（skill 是"目录 + SKILL.md"）；目录名回退链
 * template 名 → 节点 id；路径安全守卫共用 {@link assertSafeSegment}；
 * 正文走 {@link resolveSkillContent} 统一解析（**本地 > 内置**，Plan 6）；
 * 无本地副本且非内置 → 项目 skill 引用说明（绝不渲染 "undefined"）；
 * description 回退链补齐节点 id 兜底——opencode 不发布缺 description 的 skill。
 */
function skillFile(p: Pipeline, n: PipelineNode & { type: 'skill' }, projectRoot: string): CompiledFile {
  const dirName = n.template ?? n.id
  assertSafeSegment(dirName, `node "${n.id}": skill template`)
  const resolved = n.template ? resolveSkillContent(n.template, projectRoot) : undefined
  const fm = renderFrontmatter({ name: n.id, description: resolved?.description ?? n.template ?? n.id })
  const body = resolved?.body ?? `Reference the project skill "${n.template ?? n.id}".`
  return { path: `.opencode/skills/${dirName}/SKILL.md`, content: `${fm}\n${body}\n\n${taskSection(n)}## Flow\n${flowSection(p, n)}\n` }
}

/**
 * GATE SPIKE 结论（Plan 6，源码级：本机 @opencode-ai/plugin 1.19.0 d.ts + SDK
 * types.gen.d.ts + 二进制 strings 三方核对）：
 *
 * opencode **没有提问类工具**——Hooks 接口、SDK ToolPart 类型与二进制里都
 * 不存在 ask/question/AskUserQuestion 之类的工具名（opencode 的"提问"只发生在
 * agent 停轮等待用户输入时）。唯一挂得上"等人"语义的是 `permission.ask` hook
 * （input: Permission{id,type,pattern,sessionID,callID,title,...}），但它是
 * 权限审批钩子：每次 bash/edit 等受权限管的调用都会触发，且 output.status
 * 由插件决定 allow/deny（是裁决钩子而非观察钩子）——把它映射成 gate_wait/
 * gate_pass 会把所有权限确认噪音灌进时间线，还有改变宿主行为的风险。
 *
 * **结论：不可行**——opencode 侧不 emit gate_wait/gate_pass（现状保持），
 * gate 编排仍只支持 claude-code（Stop 通道）；边界随 README 已知限制记录
 * （Plan 6 Task 8）。若未来 opencode 提供提问类工具或 permission 事件的
 * 只读订阅，再在此挂钩。
 */
export const PLUGIN_SOURCE = `import type { Plugin } from '@opencode-ai/plugin'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// recastflow session-event emitter (v2: full-tool telemetry + node events).
// opencode 1.19.0 calls the spawn tool "task"; v2 renamed it "subagent". Both accepted. V1 plugin API pinned here — Plan 3 supersedes with recastflow hook.
// Verified at source level against @opencode-ai/plugin 1.19.0 d.ts
// (hooks spike); the spawn tool args
// shape is INFERRED, not source-verified — the spike only confirmed the hook
// input fields (tool/sessionID/callID), so the subagent name is resolved by a
// defensive multi-key lookup (subagent_type / agent / command), applied to
// both accepted spawn tool names ("task" and "subagent").
// - Tool events (Plan 6 observatory): tool.execute.before/after fire for ALL
//   tools and emit tool_start/tool_done with call IDs and bounded metadata.
// - Spawn tools ("task"/"subagent") never emit tool events: their lifecycle is
//   owned by node_start/node_done — a tool event would double-record.
// - Explicit tool errors and numeric shell exit codes provide result metadata.
// - GATE SPIKE conclusion (see compile source header for evidence): opencode
//   1.19.0 has NO question-style tool; the only "asks the user" surface is
//   permission.ask, which fires on every permission-gated call and lets the
//   plugin decide allow/deny — mapping it to gate_wait/gate_pass would flood
//   the timeline with non-gate noise and risks host behavior changes. Gates
//   therefore stay claude-code-only; no gate events are emitted here.
// Non-pipeline subagents (Explore, general-purpose, user-defined) are captured
// too; consumers filter by pipeline node ids.
// sessionID is camelCase per the opencode API (claude-code uses session_id).
// Plugins must never break the host CLI: every hook body swallows errors.

const COMMAND_LIMIT = 200
const DESCRIPTION_LIMIT = 160
// File-class tools carry the target path under one of these keys (varies across
// opencode versions: camelCase filePath vs snake_case file_path). Multi-key
// lookup mirrors the spawn-tool name resolution below.
const FILE_PATH_KEYS = ['file_path', 'filePath', 'notebook_path', 'notebookPath']

// Extract a file path or a bounded shell command and its tool-supplied description.
const metadataOf = (tool: string, args: unknown): Record<string, string> => {
  if (typeof args !== 'object' || args === null) return {}
  const record = args as Record<string, unknown>
  if (tool === 'skill') {
    const skill = record.name
    return typeof skill === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(skill) ? { skill } : {}
  }
  if (tool === 'grep' || tool === 'glob' || tool === 'glob_tool') {
    const { pattern, path } = record
    return {
      ...(typeof pattern === 'string' && pattern.length > 0 ? { pattern: pattern.slice(0, COMMAND_LIMIT) } : {}),
      ...(typeof path === 'string' && path.length > 0 ? { scope: path.slice(0, 4096) } : {}),
    }
  }
  for (const key of FILE_PATH_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return { path: value }
  }
  if (tool === 'bash') {
    const { command, description: rawDescription } = record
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

const writeRecord = async (sessionID: string, record: Record<string, unknown>): Promise<void> => {
  // NOTE: assumes opencode is launched at the project root; a subdirectory
  // launch writes to <subdir>/.caesarflow/sessions. Plan 3's "recastflow
  // hook" will resolve the root by walking up for .caesarflow/ instead.
  const dir = join(process.cwd(), '.caesarflow', 'sessions')
  await mkdir(dir, { recursive: true })
  // sessionID is host-generated (UUID in practice); sanitize is defense-in-depth.
  const safe = sessionID.replace(/[^A-Za-z0-9_-]/g, '_')
  await appendFile(join(dir, safe + '.jsonl'), JSON.stringify(record) + '\\n')
}

const resolveNode = (args: unknown): string | null => {
  if (typeof args !== 'object' || args === null) return null
  const record = args as Record<string, unknown>
  for (const key of ['subagent_type', 'agent', 'command']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

const isSpawn = (tool: string): boolean => tool === 'task' || tool === 'subagent'
const validCall = (callId: unknown): callId is string => typeof callId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(callId)
const callInfo = (callId: unknown) => validCall(callId) ? { callId } : {}

export const caesarflowPlugin: Plugin = async () => {
  return {
    'tool.execute.before': async (input, output) => {
      try {
        if (isSpawn(input.tool)) {
          const node = resolveNode(output.args)
          if (!node) return // unknown node: skip silently (node must be a string)
          await writeRecord(input.sessionID, { ts: Date.now(), event: 'node_start', node: node })
          return
        }
        if (typeof input.tool !== 'string' || input.tool.length === 0) return
        await writeRecord(input.sessionID, { ts: Date.now(), event: 'tool_start', tool: input.tool, ...callInfo(input.callID), ...metadataOf(input.tool, output.args) })
      } catch {
        // hooks must never break the host CLI
      }
    },
    'tool.execute.after': async (input, output) => {
      try {
        if (isSpawn(input.tool)) {
          const node = resolveNode(input.args)
          if (!node) return // unknown node: skip silently (node must be a string)
          await writeRecord(input.sessionID, { ts: Date.now(), event: 'node_done', node: node })
          return
        }
        if (typeof input.tool !== 'string' || input.tool.length === 0) return
        const exit = output.metadata?.exit
        const result = input.tool === 'bash' && Number.isSafeInteger(exit)
          ? { exitCode: exit, status: exit === 0 ? 'completed' : 'failed' } : {}
        const description = input.tool === 'bash' ? metadataOf(input.tool, input.args).description : undefined
        await writeRecord(input.sessionID, { ts: Date.now(), event: 'tool_done', tool: input.tool,
          ...callInfo(input.callID), ...result, ...(description ? { description } : {}),
        })
      } catch {
        // hooks must never break the host CLI
      }
    },
    event: async ({ event }) => {
      try {
        if (event.type !== 'message.part.updated') return
        const part = event.properties.part
        if (part.type !== 'tool' || isSpawn(part.tool) || !validCall(part.callID)) return
        const status = part.state.status === 'error' ? 'failed'
          : part.tool === 'skill' && part.state.status === 'completed' ? 'completed' : null
        if (!status) return
        await writeRecord(part.sessionID, { ts: Date.now(), event: 'tool_done', tool: part.tool, callId: part.callID, status })
      } catch {
        // hooks must never break the host CLI
      }
    },
  }
}

export default caesarflowPlugin
`

/** 类型谓词：PipelineNode 的 type 字段是联合属性而非判别联合，compile 循环靠它完成窄化。 */
const isAgent = (n: PipelineNode): n is PipelineNode & { type: 'agent' } => n.type === 'agent'
const isSkill = (n: PipelineNode): n is PipelineNode & { type: 'skill' } => n.type === 'skill'

/**
 * observe 与 deploy 共用的 opencode「安装段」产物（Plan 6「安装即监控」）：
 * 会话上报插件。与 claude-code 侧的 observerArtifacts 同理——单一来源，
 * compile 与 observe 安装取同一份文件，防止两侧清单漂移。
 * opencode 侧产物天然幂等（无用户配置合并问题——插件目录自动发现加载，
 * 覆盖写即为升级）。
 */
export function observerArtifacts(): CompiledFile[] {
  return [{ path: '.opencode/plugins/caesarflow.ts', content: PLUGIN_SOURCE }]
}

/**
 * opencode 适配器实例。detect 探测安装状态的两类信号：项目 marker 目录
 * （`<root>/.opencode`）与 PATH 上的 `opencode` 二进制（探测逻辑共用 shared
 * 的 {@link which} / {@link detectDetails}）——任一命中即 installed，details
 * 注明命中的是哪类。compile 按节点顺序产出 agent/skill 文件（skill 正文走
 * 统一解析函数，本地 > 内置），随后固定追加入口 command 与安装段（会话上报
 * 插件，见 {@link observerArtifacts}）。projectRoot 只用于只读解析
 * 本地技能；opencode 侧产物天然幂等（无用户配置合并问题）。
 */
export const opencodeAdapter: CliAdapter = {
  target: 'opencode',
  capabilities: {
    displayName: 'opencode',
    nodeTypes: ['agent', 'skill', 'gate', 'command', 'foreach', 'loop'],
    edgeConditions: ['always', 'on-success', 'on-failure'],
    observe: true,
  },
  async detect(projectRoot: string): Promise<DetectResult> {
    const hasDir = existsSync(`${projectRoot}/.opencode`)
    const hasBin = await which('opencode')
    return { target: 'opencode', installed: hasDir || hasBin, details: detectDetails(hasDir, hasBin) }
  },
  compile(pipeline: Pipeline, projectRoot: string): CompiledFile[] {
    const files: CompiledFile[] = []
    for (const scope of pipelineScopes(pipeline)) {
      for (const n of scope.nodes) {
        if (isAgent(n)) files.push(agentFile(scope, n))
        if (isSkill(n)) files.push(skillFile(scope, n, projectRoot))
      }
    }
    files.push({ path: `.opencode/commands/pipeline-${pipeline.name}.md`, content: entryCommand(pipeline) })
    files.push(...observerArtifacts())
    return files
  },
}
