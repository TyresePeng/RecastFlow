/**
 * @file 用户级 CLI 绑定：严格预检、备份、原子写入、诊断与精确解绑。
 * 项目级 deploy 的坏 JSON 自动修复语义刻意不复用到用户全局配置。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CLI_IDS } from '@recastflow/core'
import type { CliId } from '@recastflow/core'
import {
  BOOTSTRAP_MJS_SOURCE, removeOpencodeBootstrap, syncOpencodeBootstrap,
} from '@recastflow/adapters'
import {
  BOOTSTRAP_COMMAND_FINGERPRINT, GLOBAL_COMMAND_FINGERPRINT, GLOBAL_FINGERPRINT, RECORDER_SOURCE, SERVICE_SHIM_SOURCE,
} from './global-runtime.js'
import { CLI_VERSION } from './version.js'

const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop'] as const
export const LAUNCH_AGENT_LABEL = 'com.caesarflow.service'
export const WIN_AUTOSTART_FILENAME = 'caesarflow-service.vbs'

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function vbsString(value: string): string {
  // WScript reads BOM-less .vbs as ANSI. Keep the source ASCII and use ChrW
  // for paths with Unicode characters. Backslashes are literal in VBScript.
  return '"' + value.replace(/"|[^\x20-\x7e]/g, (char) =>
    char === '"' ? '""' : `" & ChrW(${char.charCodeAt(0)}) & "`) + '"'
}

/**
 * macOS 登录自启 LaunchAgent：登录即起（RunAtLoad）、崩溃即拉（KeepAlive），
 * 服务日志重定向到 dataRoot/logs。仅 darwin；node 路径取 bind 时固化值，
 * 与 recorder 唤起使用同一 install.json.nodePath，重启后无需宿主进程在场。
 */
export function launchAgentPlist(paths: { nodePath: string; service: string; dataRoot: string; log: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(paths.nodePath)}</string>
    <string>${escapeXml(paths.service)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CAESARFLOW_GLOBAL_SERVICE</key>
    <string>1</string>
    <key>CAESARFLOW_HOME</key>
    <string>${escapeXml(paths.dataRoot)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- 仅异常退出才拉起：已有健康实例时服务入口 exit 0，避免 launchd 重启循环 -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.log)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.log)}</string>
</dict>
</plist>
`
}

/**
 * Windows 登录自启：启动文件夹 VBS 隐藏守护。登录即起（Startup 文件夹语义）、
 * 服务退出自动重拉（崩溃 3s / 正常退出 30s 慢轮询——正常退出多为已有健康实例
 * 去重，慢轮询避免空转）；service.mjs 文件消失（unbind）时守护自尽。
 * node 路径取 bind 时固化值，与 recorder 唤起同源。无需管理员权限。
 */
export function windowsAutostartVbs(paths: { nodePath: string; service: string; dataRoot: string }): string {
  return `' ${GLOBAL_FINGERPRINT}
' Hidden supervisor: keeps the recastflow local service alive after logon.
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = ${vbsString(paths.dataRoot)}
shell.Environment("PROCESS")("CAESARFLOW_HOME") = root
shell.Environment("PROCESS")("CAESARFLOW_GLOBAL_SERVICE") = "1"
servicePath = ${vbsString(paths.service)}
nodePath = Chr(34) & ${vbsString(paths.nodePath)} & Chr(34)
Do While fso.FileExists(servicePath)
  exitCode = shell.Run(nodePath & " " & Chr(34) & servicePath & Chr(34), 0, True)
  If exitCode = 0 Then
    WScript.Sleep 30000
  Else
    WScript.Sleep 3000
  End If
Loop
`
}

function defaultLaunchctl(): LaunchctlRunner {
  return (args) => {
    const result = spawnSync('launchctl', args, { encoding: 'utf8' })
    return { status: result.status ?? 1, ...(result.stderr ? { stderr: result.stderr } : {}) }
  }
}

/** 注册（幂等：先 bootout 旧实例再 bootstrap）。失败不阻断绑定本身，doctor 兜底。 */
function installAutostart(paths: GlobalPaths, runner?: LaunchctlRunner): void {
  try {
    const launchctl = runner ?? defaultLaunchctl()
    const uid = process.getuid?.() ?? 501
    launchctl(['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`])
    launchctl(['bootstrap', `gui/${uid}`, paths.launchAgent])
  } catch {
    // launchctl 缺失或失败均不视为 bind 失败；doctor 会报 autostart 检查项。
  }
}

function uninstallAutostart(paths: GlobalPaths, runner?: LaunchctlRunner): void {
  try {
    const launchctl = runner ?? defaultLaunchctl()
    const uid = process.getuid?.() ?? 501
    launchctl(['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`])
  } catch {
    // best-effort：launchctl 失败仍删除 plist 文件。
  }
  rmSync(paths.launchAgent, { force: true })
}

export type GlobalPaths = {
  homeDir: string
  dataRoot: string
  claudeSettings: string
  opencodePlugin: string
  opencodeAgents: string
  recorder: string
  bootstrap: string
  service: string
  installManifest: string
  config: string
  runtime: string
  launchAgent: string
  winAutostart: string
  serviceLog: string
}

export type GlobalConfig = {
  version: 1
  enabledTargets: CliId[]
  exclude: string[]
  /** 仅在用户以 `bind --global --no-token-usage` 关闭采集时写入 false；缺省即开启。 */
  tokenUsage?: boolean
  [key: string]: unknown
}

export type BindOptions = {
  homeDir?: string
  dataRoot?: string
  targets?: CliId[]
  serverEntry?: string
  version?: string
  preserveConfig?: boolean
  /** 测试隔离注入：darwin 才安装 LaunchAgent；缺省取当前平台。 */
  platform?: NodeJS.Platform
  /** launchctl 注入（darwin 自启）：测试用 recorder 隔离真实 launchd。 */
  launchctl?: LaunchctlRunner
  /** 显式选择是否配置 Claude Code Token 用量采集；缺省沿用 config.json 中的既有选择。 */
  tokenUsage?: boolean
  /** Token 用量接收端（本地工作台）端口，缺省 4317。 */
  port?: number
}

export type LaunchctlResult = { status: number; stderr?: string }
export type LaunchctlRunner = (args: string[]) => LaunchctlResult

export type TokenUsageState =
  | { status: 'managed'; endpoint: string }
  | { status: 'disabled' }
  | { status: 'conflict'; keys: string[] }

export type BindResult = {
  paths: GlobalPaths
  targets: CliId[]
  changed: string[]
  backupDir?: string
  /** 仅在本次绑定包含 claude-code 时出现。 */
  tokenUsage?: TokenUsageState
}

export type DoctorCheck = {
  name: string
  ok: boolean
  detail: string
}

export const DEFAULT_PORT = 4317

/** 让 Claude Code 把官方 OpenTelemetry 请求日志发到本地工作台所需的环境变量。 */
export function tokenUsageEnv(port: number): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${port}/api/token-usage/otlp/v1/logs`,
  }
}

export function globalPaths(options: { homeDir?: string; dataRoot?: string } = {}): GlobalPaths {
  const homeDir = resolve(options.homeDir ?? homedir())
  const dataRoot = resolve(options.dataRoot ?? process.env.CAESARFLOW_HOME ?? join(homeDir, '.caesarflow'))
  return {
    homeDir,
    dataRoot,
    claudeSettings: join(homeDir, '.claude', 'settings.json'),
    opencodePlugin: join(homeDir, '.config', 'opencode', 'plugins', 'caesarflow.ts'),
    opencodeAgents: join(homeDir, '.config', 'opencode', 'AGENTS.md'),
    recorder: join(dataRoot, 'runtime', 'recorder.mjs'),
    bootstrap: join(dataRoot, 'runtime', 'bootstrap.mjs'),
    service: join(dataRoot, 'runtime', 'service.mjs'),
    installManifest: join(dataRoot, 'install.json'),
    config: join(dataRoot, 'config.json'),
    runtime: join(dataRoot, 'runtime.json'),
    launchAgent: join(homeDir, 'Library', 'LaunchAgents', 'com.caesarflow.service.plist'),
    winAutostart: join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', WIN_AUTOSTART_FILENAME),
    serviceLog: join(dataRoot, 'logs', 'service.log'),
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStrictJson(file: string, optional: boolean): Record<string, unknown> | undefined {
  if (!existsSync(file)) {
    if (optional) return undefined
    throw new Error(`missing file: ${file}`)
  }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`invalid JSON in ${file}: ${detail}; no files were changed`)
  }
  if (!isObject(value)) throw new Error(`invalid JSON object in ${file}; no files were changed`)
  return value
}

function readGlobalConfig(file: string): GlobalConfig {
  const value = readStrictJson(file, true)
  if (value === undefined) return { version: 1, enabledTargets: [...CLI_IDS], exclude: [] }
  if (value.enabledTargets !== undefined && (!Array.isArray(value.enabledTargets)
    || !value.enabledTargets.every((target) => typeof target === 'string' && CLI_IDS.includes(target as CliId)))) {
    throw new Error(`invalid enabledTargets in ${file}; no files were changed`)
  }
  if (value.exclude !== undefined && (!Array.isArray(value.exclude)
    || !value.exclude.every((pattern) => typeof pattern === 'string'))) {
    throw new Error(`invalid exclude in ${file}; no files were changed`)
  }
  return {
    ...value,
    version: 1,
    enabledTargets: value.enabledTargets === undefined ? [...CLI_IDS] : [...value.enabledTargets] as CliId[],
    exclude: value.exclude === undefined ? [] : [...value.exclude] as string[],
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

function claudeHook(script: string, ...args: string[]): { type: 'command'; command: string; args?: string[] } {
  if (process.platform === 'win32') {
    return { type: 'command', command: process.execPath, args: [script, ...args] }
  }
  return { type: 'command', command: `node ${shellQuote(script)} ${args.join(' ')}` }
}

function ownedEntry(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const text = JSON.stringify(value)
  return text.includes(GLOBAL_FINGERPRINT) || text.includes(GLOBAL_COMMAND_FINGERPRINT)
    || text.includes(BOOTSTRAP_COMMAND_FINGERPRINT)
}

function parseClaudeSettings(existingText: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(existingText)
  } catch (error: unknown) {
    throw new Error(`invalid JSON in Claude settings: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed)) throw new Error('Claude settings must contain a JSON object')
  return parsed
}

/**
 * 严格合并 Claude 用户设置；任何受影响的既有形状异常都在写入前抛错。
 * bootstrap 路径给定时（且 install=true），SessionStart 额外追加一条
 * bootstrap hook（matcher startup|clear|compact——resume 不重复注入）；
 * 自有条目（recorder + bootstrap）按指纹识别整体移除，用户其他条目保留。
 * managedEnv 给定时整体替换 env 块（由 planTokenEnv 计算，只含安全变更）。
 */
export function mergeGlobalClaudeSettings(
  existingText: string | null, recorder: string, install: boolean, bootstrap?: string, managedEnv?: Record<string, unknown>,
): string {
  const root: Record<string, unknown> = existingText === null ? {} : { ...parseClaudeSettings(existingText) }
  if (root.hooks !== undefined && !isObject(root.hooks)) throw new Error('Claude settings "hooks" must be an object')
  if (managedEnv !== undefined && (Object.keys(managedEnv).length > 0 || root.env !== undefined)) root.env = managedEnv
  const hooks = { ...(root.hooks ?? {}) } as Record<string, unknown>
  for (const event of HOOK_EVENTS) {
    const current = hooks[event]
    if (current !== undefined && !Array.isArray(current)) throw new Error(`Claude hook "${event}" must be an array`)
    const retained = Array.isArray(current) ? current.filter((entry) => !ownedEntry(entry)) : []
    if (install) {
      retained.push({ hooks: [claudeHook(recorder, 'claude', `--${GLOBAL_COMMAND_FINGERPRINT}`)] })
      if (event === 'SessionStart' && bootstrap !== undefined) {
        retained.push({ matcher: 'startup|clear|compact', hooks: [claudeHook(bootstrap, `--${BOOTSTRAP_COMMAND_FINGERPRINT}`)] })
      }
    }
    hooks[event] = retained
  }
  root.hooks = hooks
  return JSON.stringify(root, null, 2) + '\n'
}

type TokenEnvPlan = { env?: Record<string, unknown>; managed: Record<string, string>; conflict: string[] }

/** install.json 里记录的自有 env 键值；清单缺失或损坏时视为没有。 */
function readManagedEnv(manifest: Record<string, unknown> | undefined): Record<string, string> {
  const managed = manifest?.managedEnv
  if (!isObject(managed)) return {}
  return Object.fromEntries(Object.entries(managed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

/**
 * 计算 Claude settings.json 的 env 块变更。只有 install.json 记录在案、且当前值仍等于
 * 记录值的键才归本工具所有；用户自有的同名键一律不改写——出现冲突时整块跳过，
 * 避免本工具的变量与用户自己的 OpenTelemetry 接收端混用。
 * desired 为 null 表示停止采集：只移除仍归本工具所有的键。
 */
function planTokenEnv(
  existingText: string | null, desired: Record<string, string> | null, previous: Record<string, string>,
): TokenEnvPlan {
  const root = existingText === null ? {} : parseClaudeSettings(existingText)
  if (root.env !== undefined && !isObject(root.env)) throw new Error('Claude settings "env" must be an object')
  const current: Record<string, unknown> = root.env ?? {}
  const owned = (key: string): boolean => current[key] !== undefined && previous[key] === current[key]
  const retained = Object.fromEntries(Object.keys(previous).filter(owned).map((key) => [key, previous[key]]))
  if (desired === null) {
    if (Object.keys(retained).length === 0) return { managed: {}, conflict: [] }
    const env = { ...current }
    for (const key of Object.keys(retained)) delete env[key]
    return { env, managed: {}, conflict: [] }
  }
  const conflict = Object.keys(desired).filter((key) => current[key] !== undefined && !owned(key) && current[key] !== desired[key])
  if (conflict.length > 0) return { managed: retained, conflict }
  return { env: { ...current, ...desired }, managed: desired, conflict: [] }
}

function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${port}`)
}

export type InstallMarker = { file: string } | { dir: string; prefix: string }

/**
 * 「本工具仍安装在当前位置」的标记，写入 install.json 供 recorder 判断包是否已被卸载
 * （npm / pnpm / yarn 都不执行卸载脚本）。标记必须与版本无关：升级会在同一位置
 * 原地替换或换一个带版本号的目录，不能因为旧版本目录消失就误判为卸载。
 * - pnpm：真实路径形如 `…/.pnpm/@recastflow+cli@<版本>/node_modules/@recastflow/cli`，
 *   记虚拟仓库目录 + 名称前缀；
 * - 其余（npm / yarn / bun 等）：记录 CLI 包自身的 package.json。
 */
export function installMarkers(): InstallMarker[] {
  const packageRoot = realpathSync.native(dirname(dirname(fileURLToPath(import.meta.url))))
  const virtualStore = /^(.*[/\\]\.pnpm[/\\])@recastflow\+cli@[^/\\]*/.exec(packageRoot)
  if (virtualStore !== null) return [{ dir: virtualStore[1], prefix: '@recastflow+cli@' }]
  return [{ file: join(packageRoot, 'package.json') }]
}

export function opencodePluginSource(recorder: string): string {
  // opencode 服务端插件加载器要求模块的**每个导出**都是函数（或 {server: 函数}
  // 形态）——任何非函数导出（如字符串 id 常量）会让整个模块抛 "Plugin export
  // is not a function" 而加载失败。因此这里只导出插件函数本身。
  return `// ${GLOBAL_FINGERPRINT}
import { recordOpencode } from ${JSON.stringify(pathToFileURL(recorder).href)}

export const caesarflowPlugin = async (context) => {
  const directory = context && typeof context.directory === 'string'
    ? context.directory
    : context && typeof context.worktree === 'string' ? context.worktree : process.cwd()
  return {
    'tool.execute.before': async (input, output) => {
      try { await recordOpencode({ phase: 'before', input, output, directory }) } catch {}
    },
    'tool.execute.after': async (input, output) => {
      try { await recordOpencode({ phase: 'after', input, output, directory }) } catch {}
    },
    event: async (input) => {
      try { await recordOpencode({ phase: 'event', input, directory }) } catch {}
    },
  }
}

export default caesarflowPlugin
`
}

function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = join(dirname(file), `.${basename(file)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`)
  try {
    writeFileSync(temporary, content, 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
    throw error
  }
}

function defaultServerEntry(): string {
  return fileURLToPath(import.meta.resolve('@recastflow/server/global'))
}

function validateTargets(targets: CliId[]): void {
  if (targets.length === 0 || targets.some((target) => !CLI_IDS.includes(target))) {
    throw new Error(`targets must be a non-empty subset of ${CLI_IDS.join(', ')}`)
  }
}

type Preflight = { config: GlobalConfig; settings?: string; opencode?: string; tokenEnv?: TokenEnvPlan; tokenUsage: boolean }

function preflight(
  paths: GlobalPaths, targets: CliId[], tokenUsage: boolean | undefined, port: number, managed: Record<string, string>,
): Preflight {
  const config = readGlobalConfig(paths.config)
  // 显式选择优先；未指定时（postinstall / 升级刷新等自动路径）沿用用户此前的选择。
  const collect = tokenUsage ?? config.tokenUsage !== false
  let settings: string | undefined
  let opencode: string | undefined
  let tokenPlan: TokenEnvPlan | undefined
  if (targets.includes('claude-code')) {
    const existing = existsSync(paths.claudeSettings) ? readFileSync(paths.claudeSettings, 'utf8') : null
    tokenPlan = planTokenEnv(existing, collect ? tokenUsageEnv(port) : null, managed)
    settings = mergeGlobalClaudeSettings(existing, paths.recorder, true, paths.bootstrap, tokenPlan.env)
  }
  if (targets.includes('opencode') && existsSync(paths.opencodePlugin)) {
    const existing = readFileSync(paths.opencodePlugin, 'utf8')
    if (!existing.includes(GLOBAL_FINGERPRINT)) {
      throw new Error(`refusing to overwrite unmanaged opencode plugin: ${paths.opencodePlugin}; no files were changed`)
    }
    opencode = opencodePluginSource(paths.recorder)
  } else if (targets.includes('opencode')) {
    opencode = opencodePluginSource(paths.recorder)
  }
  return {
    config,
    tokenUsage: collect,
    ...(settings !== undefined ? { settings } : {}),
    ...(opencode !== undefined ? { opencode } : {}),
    ...(tokenPlan !== undefined ? { tokenEnv: tokenPlan } : {}),
  }
}

function backupExisting(paths: GlobalPaths, files: string[]): string | undefined {
  const existing = files.filter((file) => existsSync(file))
  if (existing.length === 0) return undefined
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(16).slice(2)}`
  const directory = join(paths.dataRoot, 'backups', stamp)
  mkdirSync(directory, { recursive: true })
  for (const file of existing) {
    const name = file === paths.claudeSettings
      ? 'claude-settings.json'
      : file === paths.opencodePlugin ? 'opencode-caesarflow.ts' : basename(file)
    copyFileSync(file, join(directory, name))
  }
  return directory
}

/** 安装/升级稳定 shim 并绑定所选 targets。预检全部通过后才产生任何用户配置写入。 */
export function bindGlobal(options: BindOptions = {}): BindResult {
  const targets = [...new Set(options.targets ?? CLI_IDS)]
  validateTargets(targets)
  const port = options.port ?? DEFAULT_PORT
  validatePort(port)
  const paths = globalPaths(options)
  let previous: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(readFileSync(paths.installManifest, 'utf8'))
    if (isObject(value)) previous = value
  } catch {
    // 自有清单缺失或损坏时重建；用户全局配置仍走严格预检。
  }
  const prepared = preflight(paths, targets, options.tokenUsage, port, readManagedEnv(previous))
  const enabledTargets = options.preserveConfig === true
    ? [...new Set([...prepared.config.enabledTargets, ...targets])]
    : [...targets]
  const config: GlobalConfig = { ...prepared.config, version: 1, enabledTargets }
  if (options.tokenUsage === false) config.tokenUsage = false
  else if (options.tokenUsage === true) delete config.tokenUsage
  const version = options.version ?? CLI_VERSION
  const serverEntry = resolve(options.serverEntry ?? defaultServerEntry())
  const nodePath = resolve(process.execPath)
  let installedAt = new Date().toISOString()
  if (previous !== undefined && previous.fingerprint === GLOBAL_FINGERPRINT && previous.version === version
    && previous.serverEntry === serverEntry && previous.nodePath === nodePath
    && typeof previous.installedAt === 'string') {
    installedAt = previous.installedAt
  }
  const tokenEnv = prepared.tokenEnv
  const tokenUsage: TokenUsageState | undefined = tokenEnv === undefined ? undefined
    : !prepared.tokenUsage ? { status: 'disabled' }
      : tokenEnv.conflict.length > 0 ? { status: 'conflict', keys: tokenEnv.conflict }
        : { status: 'managed', endpoint: tokenUsageEnv(port).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT }
  const platform = options.platform ?? process.platform
  const isDarwin = platform === 'darwin'
  const writes: Array<[string, string]> = [
    [paths.recorder, RECORDER_SOURCE],
    [paths.service, SERVICE_SHIM_SOURCE],
    [paths.installManifest, JSON.stringify({
      fingerprint: GLOBAL_FINGERPRINT,
      version,
      serverEntry,
      nodePath,
      installedAt,
      home: paths.homeDir,
      markers: installMarkers(),
      ...(Object.keys(tokenEnv?.managed ?? {}).length > 0 ? { managedEnv: tokenEnv?.managed } : {}),
    }, null, 2) + '\n'],
    [paths.config, JSON.stringify(config, null, 2) + '\n'],
  ]
  if (isDarwin) {
    writes.push([paths.launchAgent, launchAgentPlist({
      nodePath, service: paths.service, dataRoot: paths.dataRoot, log: paths.serviceLog,
    })])
  }
  if (platform === 'win32') {
    writes.push([paths.winAutostart, windowsAutostartVbs({
      nodePath, service: paths.service, dataRoot: paths.dataRoot,
    })])
  }
  if (targets.includes('claude-code')) writes.push([paths.bootstrap, BOOTSTRAP_MJS_SOURCE])
  if (prepared.settings !== undefined) writes.push([paths.claudeSettings, prepared.settings])
  if (prepared.opencode !== undefined) writes.push([paths.opencodePlugin, prepared.opencode])
  const pending = writes.filter(([file, content]) => !existsSync(file) || readFileSync(file, 'utf8') !== content)
  // AGENTS.md 含用户自有内容（CodeGraph 等托管段）：内容确将变化时纳入备份
  const agentsWillChange = targets.includes('opencode')
    && syncOpencodeBootstrap({ home: paths.homeDir, dataRoot: paths.dataRoot, dryRun: true }).written
  const backupCandidates = [...pending.map(([file]) => file)]
  if (agentsWillChange && existsSync(paths.opencodeAgents)) backupCandidates.push(paths.opencodeAgents)
  const backupDir = backupExisting(paths, backupCandidates)
  for (const [file, content] of pending) atomicWrite(file, content)
  const changed = pending.map(([file]) => file)
  if (isDarwin && pending.some(([file]) => file === paths.launchAgent)) {
    // plist 真正落盘后才注册；LaunchAgent 的 nodePath 与 install.json 同源固化
    installAutostart(paths, options.launchctl)
  }
  // win32：VBS 是纯文件产物，写盘即生效（登录时由 Startup 文件夹加载）
  if (agentsWillChange) {
    // 引导段随技能部署状态动态刷新（bind 即初始化；server 侧部署动作后续维护）
    syncOpencodeBootstrap({ home: paths.homeDir, dataRoot: paths.dataRoot })
    changed.push(paths.opencodeAgents)
  }
  return {
    paths, targets, changed,
    ...(backupDir !== undefined ? { backupDir } : {}),
    ...(tokenUsage !== undefined ? { tokenUsage } : {}),
  }
}

/** Refresh an existing managed install before restarting its background service. */
export function refreshGlobalBinding(options: Pick<BindOptions, 'homeDir' | 'dataRoot' | 'platform'> = {}): void {
  const paths = globalPaths(options)
  const manifest = readStrictJson(paths.installManifest, true)
  if (manifest?.fingerprint !== GLOBAL_FINGERPRINT) return
  const serverEntry = defaultServerEntry()
  if (manifest.version === CLI_VERSION && manifest.serverEntry === serverEntry && manifest.nodePath === resolve(process.execPath)) return
  const { enabledTargets } = readGlobalConfig(paths.config)
  if (enabledTargets.length > 0) bindGlobal({ ...options, targets: enabledTargets, serverEntry })
}

/** 精确移除 recastflow 自有条目；历史事件和用户配置始终保留。 */
export function unbindGlobal(options: BindOptions = {}): BindResult {
  const targets = [...new Set(options.targets ?? CLI_IDS)]
  validateTargets(targets)
  const paths = globalPaths(options)
  const config = readGlobalConfig(paths.config)
  let previous: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(readFileSync(paths.installManifest, 'utf8'))
    if (isObject(value)) previous = value
  } catch {
    // 清单缺失或损坏时按「无托管 env」处理，hook 条目仍按指纹精确移除。
  }
  let settings: string | undefined
  if (targets.includes('claude-code') && existsSync(paths.claudeSettings)) {
    const existing = readFileSync(paths.claudeSettings, 'utf8')
    const plan = planTokenEnv(existing, null, readManagedEnv(previous))
    settings = mergeGlobalClaudeSettings(existing, paths.recorder, false, paths.bootstrap, plan.env)
  }
  const opencodeOwned = targets.includes('opencode') && existsSync(paths.opencodePlugin)
    && readFileSync(paths.opencodePlugin, 'utf8').includes(GLOBAL_FINGERPRINT)
  const agentsOwned = targets.includes('opencode') && existsSync(paths.opencodeAgents)
    && readFileSync(paths.opencodeAgents, 'utf8').includes('CAESARFLOW_SKILLS_START')
  const changed: string[] = []
  const backupDir = backupExisting(paths, [
    paths.config,
    ...(settings !== undefined ? [paths.claudeSettings] : []),
    ...(opencodeOwned ? [paths.opencodePlugin] : []),
    ...(agentsOwned ? [paths.opencodeAgents] : []),
  ])
  if (settings !== undefined) {
    atomicWrite(paths.claudeSettings, settings)
    changed.push(paths.claudeSettings)
  }
  if (opencodeOwned) {
    rmSync(paths.opencodePlugin, { force: true })
    changed.push(paths.opencodePlugin)
  }
  if (agentsOwned) {
    if (removeOpencodeBootstrap({ home: paths.homeDir }).written) changed.push(paths.opencodeAgents)
  }
  const enabledTargets = config.enabledTargets.filter((target) => !targets.includes(target))
  const nextConfig = { ...config, version: 1 as const, enabledTargets }
  atomicWrite(paths.config, JSON.stringify(nextConfig, null, 2) + '\n')
  changed.push(paths.config)
  if (enabledTargets.length === 0) {
    for (const file of [paths.recorder, paths.bootstrap, paths.service, paths.installManifest]) {
      if (existsSync(file)) {
        rmSync(file, { force: true })
        changed.push(file)
      }
    }
    // LaunchAgent 与 service shim 同生命周期：目标全清才卸载（darwin）。
    if ((options.platform ?? process.platform) === 'darwin' && existsSync(paths.launchAgent)
      && readFileSync(paths.launchAgent, 'utf8').includes(LAUNCH_AGENT_LABEL)) {
      uninstallAutostart(paths, options.launchctl)
      changed.push(paths.launchAgent)
    }
    // Windows VBS：删文件即可——守护循环检测到 service.mjs 消失后自尽。
    if ((options.platform ?? process.platform) === 'win32' && existsSync(paths.winAutostart)
      && readFileSync(paths.winAutostart, 'utf8').includes(GLOBAL_FINGERPRINT)) {
      rmSync(paths.winAutostart, { force: true })
      changed.push(paths.winAutostart)
    }
  }
  return { paths, targets, changed, ...(backupDir !== undefined ? { backupDir } : {}) }
}

export function shouldAutoBind(env: NodeJS.ProcessEnv, interactive: boolean): boolean {
  if (env.CAESARFLOW_AUTO_BIND === '0' || env.npm_config_ignore_scripts === 'true') return false
  if (env.CI !== undefined && env.CI !== '' && env.CI !== '0' && env.CI !== 'false') return false
  return env.npm_config_global === 'true' && interactive
}

/**
 * Token 用量采集状态：以 install.json 记录的托管键为准核对 Claude settings.json 的
 * env 块。用户自有的 OpenTelemetry 变量不算故障来源被改写，只如实报告冲突。
 */
function tokenUsageCheck(paths: GlobalPaths): DoctorCheck {
  let detail: string
  let ok: boolean
  try {
    if (readGlobalConfig(paths.config).tokenUsage === false) return { name: 'token-usage', ok: true, detail: 'disabled (recastflow bind --global --no-token-usage)' }
    const root = parseClaudeSettings(readFileSync(paths.claudeSettings, 'utf8'))
    if (root.env !== undefined && !isObject(root.env)) throw new Error('Claude settings "env" must be an object')
    const current: Record<string, unknown> = root.env ?? {}
    const managed = readManagedEnv(readStrictJson(paths.installManifest, true))
    const missing = Object.keys(managed).filter((key) => current[key] !== managed[key])
    if (managed.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT !== undefined && missing.length === 0) {
      return { name: 'token-usage', ok: true, detail: `enabled: ${managed.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT}` }
    }
    const foreign = Object.keys(tokenUsageEnv(DEFAULT_PORT)).filter((key) => current[key] !== undefined && current[key] !== managed[key])
    if (foreign.length > 0) {
      ok = false
      detail = `not collected: Claude settings define ${foreign.join(', ')}; recastflow leaves user OpenTelemetry settings unchanged`
    } else if (missing.length > 0) {
      ok = false
      detail = `not configured: ${missing.join(', ')} missing or changed; run "recastflow bind --global"`
    } else {
      ok = false
      detail = 'not configured; run "recastflow bind --global"'
    }
  } catch (error: unknown) {
    ok = false
    detail = failureDetail(error)
  }
  return { name: 'token-usage', ok, detail }
}

/** readGlobalConfig 的报错面向会写文件的 bind；doctor 只读不改，去掉那句后缀。 */
function failureDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/; no files were changed$/, '')
}

/**
 * 全局配置是否可解析：config.json 损坏时 recorder 读取配置即抛错并丢弃全部事件，
 * 而宿主 CLI 侧没有任何提示，所以由 doctor 直接指出。
 */
function configCheck(paths: GlobalPaths): DoctorCheck {
  if (!existsSync(paths.config)) return { name: 'config', ok: true, detail: `defaults: ${paths.config} not present` }
  try {
    readGlobalConfig(paths.config)
    return { name: 'config', ok: true, detail: `valid: ${paths.config}` }
  } catch (error: unknown) {
    const message = failureDetail(error)
    return { name: 'config', ok: false, detail: `${message}; events are dropped until the file is fixed or removed` }
  }
}

/**
 * recorder 把每次丢弃事件的原因写到 logs/recorder-error-<cli>.json，下一次成功
 * 写入后清除；这里只读取，不做修复。仅核对已绑定的 CLI。
 */
function recorderCheck(paths: GlobalPaths, bound: readonly string[]): DoctorCheck {
  const failures: string[] = []
  for (const cli of bound) {
    const file = join(paths.dataRoot, 'logs', `recorder-error-${cli}.json`)
    if (!existsSync(file)) continue
    try {
      const report = JSON.parse(readFileSync(file, 'utf8')) as { dropped?: unknown; message?: unknown; at?: unknown }
      const dropped = Number.isSafeInteger(report.dropped) ? String(report.dropped) : 'some'
      failures.push(`${cli} dropped ${dropped} event(s) since ${String(report.at ?? 'unknown time')}: ${String(report.message ?? 'unknown error')}`)
    } catch (error: unknown) {
      failures.push(`${cli}: unreadable recorder status ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { name: 'recorder', ok: failures.length === 0, detail: failures.length === 0 ? 'no dropped events reported' : failures.join('; ') }
}

export async function diagnoseGlobal(options: BindOptions = {}): Promise<{ checks: DoctorCheck[]; url?: string }> {
  const paths = globalPaths(options)
  const checks: DoctorCheck[] = []
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  checks.push({ name: 'node', ok: major > 22 || (major === 22 && minor >= 16), detail: process.version })
  checks.push(configCheck(paths))
  for (const target of CLI_IDS) {
    const file = target === 'claude-code' ? paths.claudeSettings : paths.opencodePlugin
    let ok = false
    let detail = `not bound: ${file}`
    try {
      if (existsSync(file)) {
        const text = readFileSync(file, 'utf8')
        if (target === 'claude-code') JSON.parse(text)
        // claude 绑定写在 hook command 里（连字符版 fingerprint），opencode 写在
        // 插件文件头注释里（空格版）——两种载体分别携带对应指纹，取并集判定
        ok = (text.includes(GLOBAL_FINGERPRINT) || text.includes(GLOBAL_COMMAND_FINGERPRINT)) && existsSync(paths.recorder)
        detail = ok ? `bound: ${file}` : `recastflow binding missing or recorder unavailable: ${file}`
      }
    } catch (error: unknown) {
      detail = error instanceof Error ? error.message : String(error)
    }
    checks.push({ name: target, ok, detail })
  }
  if (checks.find((check) => check.name === 'claude-code')?.ok === true) checks.push(tokenUsageCheck(paths))
  const bound = CLI_IDS.filter((id) => checks.some((check) => check.name === id && check.ok))
  if (bound.length > 0) checks.push(recorderCheck(paths, bound))
  for (const directory of [paths.dataRoot, join(paths.dataRoot, 'projects')]) {
    try {
      mkdirSync(directory, { recursive: true })
      const probe = join(directory, `.doctor-${process.pid}`)
      writeFileSync(probe, '')
      rmSync(probe, { force: true })
      checks.push({ name: 'directory', ok: true, detail: directory })
    } catch (error: unknown) {
      checks.push({ name: 'directory', ok: false, detail: error instanceof Error ? error.message : String(error) })
    }
  }
  if ((options.platform ?? process.platform) === 'darwin') {
    let ok = false
    let detail: string
    try {
      if (!existsSync(paths.launchAgent)) {
        detail = 'autostart plist missing; rebind to install it'
      } else if (!readFileSync(paths.launchAgent, 'utf8').includes(LAUNCH_AGENT_LABEL)) {
        detail = `unrecognized plist: ${paths.launchAgent}`
      } else {
        const launchctl = options.launchctl ?? defaultLaunchctl()
        const uid = process.getuid?.() ?? 501
        const result = launchctl(['print', `gui/${uid}/${LAUNCH_AGENT_LABEL}`])
        ok = result.status === 0
        detail = ok ? `loaded: ${LAUNCH_AGENT_LABEL}` : 'installed but not loaded (run: recastflow bind --global)'
      }
    } catch (error: unknown) {
      detail = error instanceof Error ? error.message : String(error)
    }
    checks.push({ name: 'autostart', ok, detail })
  }
  if ((options.platform ?? process.platform) === 'win32') {
    let ok = false
    let detail: string
    try {
      if (!existsSync(paths.winAutostart)) {
        detail = 'autostart vbs missing; rebind to install it'
      } else if (!readFileSync(paths.winAutostart, 'utf8').includes(GLOBAL_FINGERPRINT)) {
        detail = `unrecognized vbs: ${paths.winAutostart}`
      } else {
        ok = true
        detail = `installed: ${paths.winAutostart}`
      }
    } catch (error: unknown) {
      detail = error instanceof Error ? error.message : String(error)
    }
    checks.push({ name: 'autostart', ok, detail })
  }
  try {
    if (existsSync(paths.runtime)) {
      const runtime = JSON.parse(readFileSync(paths.runtime, 'utf8')) as { port?: number; pid?: number }
      const url = `http://127.0.0.1:${runtime.port}`
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(750) })
      const body = await response.json() as { ok?: boolean; pid?: number }
      const ok = response.ok && body.ok === true && body.pid === runtime.pid
      checks.push({ name: 'service', ok, detail: ok ? `healthy: ${url}` : `unhealthy runtime: ${url}` })
      if (ok) return { checks, url }
    } else {
      checks.push({ name: 'service', ok: true, detail: 'not running; it will start after the first recorded event' })
    }
  } catch (error: unknown) {
    checks.push({ name: 'service', ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
  return { checks }
}
