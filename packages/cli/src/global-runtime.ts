/**
 * @file 安装到用户级目录的稳定 recorder / service shim 源码。
 *
 * 该文件自身由 TypeScript 编译进 CLI，但生成的是零依赖 ESM JavaScript。
 * Claude Code 直接执行 recorder，opencode 从全局插件导入同一份 recorder；
 * 事件持久化不依赖 npm 包目录，升级时只需原子替换稳定 shim。
 */
import { BOOTSTRAP_AGENTS_END, BOOTSTRAP_AGENTS_START } from '@recastflow/adapters'

export const GLOBAL_FINGERPRINT = 'caesarflow:managed global-v1'
export const GLOBAL_COMMAND_FINGERPRINT = 'caesarflow:managed-global-v1'
/** bootstrap hook 的独立指纹：settings.json 里与 recorder 条目可分别识别
 * （合并/移除互不误伤），但 unbind 时与 recorder 条目一并精确清除。 */
export const BOOTSTRAP_COMMAND_FINGERPRINT = 'caesarflow:bootstrap'

export const SERVICE_SHIM_SOURCE = String.raw`// caesarflow:managed global-v1
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const manifest = JSON.parse(readFileSync(new URL('../install.json', import.meta.url), 'utf8'))
await import(pathToFileURL(manifest.serverEntry).href)
`

export const RECORDER_SOURCE = String.raw`#!/usr/bin/env node
// caesarflow:managed global-v1
// Shared, dependency-free recorder for Claude Code and opencode.
// Privacy: tool names, paths and truncated commands only; never conversation/file content.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'

const COMMAND_LIMIT = 200
const DESCRIPTION_LIMIT = 160
const CLI_IDS = ['claude-code', 'opencode']
const UNINSTALL_GRACE_MS = 60000
const FINGERPRINTS = ${JSON.stringify([GLOBAL_FINGERPRINT, GLOBAL_COMMAND_FINGERPRINT, BOOTSTRAP_COMMAND_FINGERPRINT])}
const AGENTS_START = ${JSON.stringify(BOOTSTRAP_AGENTS_START)}
const AGENTS_END = ${JSON.stringify(BOOTSTRAP_AGENTS_END)}
const LAUNCH_AGENT_LABEL = 'com.caesarflow.service'
const WIN_AUTOSTART_FILENAME = 'caesarflow-service.vbs'
const BOOTSTRAP_STUB = '#!/usr/bin/env node\n// caesarflow:bootstrap (unbound: the recastflow package was removed)\n'
const rootDirectory = () => resolve(process.env.CAESARFLOW_HOME || join(homedir(), '.caesarflow'))
const nowIso = () => new Date().toISOString()
const asNonEmptyString = (value) => typeof value === 'string' && value.length > 0 ? value : null

function realPath(path) {
  const absolute = resolve(path)
  try { return realpathSync.native(absolute) } catch { return absolute }
}

function findProjectRoot(start) {
  const launch = realPath(start)
  let current = launch
  try {
    if (!statSync(current).isDirectory()) current = dirname(current)
  } catch {
    current = dirname(current)
  }
  for (;;) {
    if (existsSync(join(current, '.git'))) return realPath(current)
    const parent = dirname(current)
    if (parent === current) return launch
    current = parent
  }
}

function projectId(root) {
  const slug = basename(root).normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project'
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 10)
  return slug + '-' + digest
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function defaultConfig() {
  return { version: 1, enabledTargets: [...CLI_IDS], exclude: [] }
}

function readConfig() {
  const file = join(rootDirectory(), 'config.json')
  if (!existsSync(file)) return defaultConfig()
  let value
  try { value = readJson(file) } catch (error) {
    throw new Error('cannot read ' + file + ': ' + (error && error.message ? error.message : error))
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultConfig()
  const enabledTargets = Array.isArray(value.enabledTargets)
    ? value.enabledTargets.filter((target) => CLI_IDS.includes(target))
    : [...CLI_IDS]
  const exclude = Array.isArray(value.exclude)
    ? value.exclude.filter((pattern) => typeof pattern === 'string')
    : []
  return { version: 1, enabledTargets, exclude }
}

function excluded(path, patterns) {
  const normalized = realPath(path)
  return patterns.some((pattern) => {
    if (!pattern) return false
    if (!pattern.includes('*')) {
      const target = realPath(pattern)
      return normalized === target || normalized.startsWith(target.endsWith('/') ? target : target + '/')
    }
    const escaped = pattern.replace(/[.+?^{}$()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    try { return new RegExp('^' + escaped + '$').test(normalized) } catch { return false }
  })
}

function atomicJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try { if (existsSync(temporary)) rmSync(temporary, { force: true }) } catch {}
    throw error
  }
}

function readManifest(root) {
  try { return JSON.parse(readFileSync(join(root, 'install.json'), 'utf8')) } catch { return null }
}

function markerAlive(marker) {
  try {
    if (typeof marker.file === 'string') return existsSync(marker.file)
    if (typeof marker.dir !== 'string' || typeof marker.prefix !== 'string') return false
    return readdirSync(marker.dir).some((name) => name.startsWith(marker.prefix))
  } catch { return false }
}

// npm / pnpm / yarn 都不会在卸载时执行任何脚本，所以「包已被卸载」只能由 recorder
// 自己发现：install.json 记录着绑定时的安装标记，标记全部消失即视为已卸载。
// 没有标记的旧清单永远按「仍安装」处理；标记消失后还要跨过宽限期才动手，
// 避免升级过程中包目录短暂缺席被误判。
function installPresent(root) {
  const manifest = readManifest(root)
  if (!manifest || !Array.isArray(manifest.markers) || manifest.markers.length === 0) return true
  const sighting = join(root, 'runtime', 'uninstall.json')
  if (manifest.markers.some(markerAlive)) {
    try { rmSync(sighting, { force: true }) } catch {}
    return true
  }
  let firstSeen = NaN
  try { firstSeen = Date.parse(JSON.parse(readFileSync(sighting, 'utf8')).firstSeen) } catch {}
  if (Number.isFinite(firstSeen) && Date.now() - firstSeen >= UNINSTALL_GRACE_MS) return false
  try {
    mkdirSync(dirname(sighting), { recursive: true })
    if (!Number.isFinite(firstSeen)) writeFileSync(sighting, JSON.stringify({ firstSeen: new Date().toISOString() }) + '\n')
  } catch {}
  return true
}

function owns(entry) {
  if (!entry || typeof entry !== 'object') return false
  const text = JSON.stringify(entry)
  return FINGERPRINTS.some((mark) => text.includes(mark))
}

// 只移除带 recastflow 指纹的 hook 条目和仍然归本工具所有的 env 键；文件不是
// 合法 JSON 时原样保留（不让一个已经损坏的文件变得更糟）。
function unbindClaudeSettings(root, file, managedEnv) {
  if (!existsSync(file)) return
  const original = readFileSync(file, 'utf8')
  let settings
  try { settings = JSON.parse(original) } catch { return }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return
  let changed = false
  if (settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)) {
    for (const event of Object.keys(settings.hooks)) {
      const entries = settings.hooks[event]
      if (!Array.isArray(entries)) continue
      const kept = entries.filter((entry) => !owns(entry))
      if (kept.length === entries.length) continue
      changed = true
      if (kept.length === 0) delete settings.hooks[event]
      else settings.hooks[event] = kept
    }
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks
  }
  if (managedEnv && typeof managedEnv === 'object' && settings.env && typeof settings.env === 'object'
    && !Array.isArray(settings.env)) {
    for (const key of Object.keys(managedEnv)) {
      if (settings.env[key] === managedEnv[key]) { delete settings.env[key]; changed = true }
    }
    if (Object.keys(settings.env).length === 0) delete settings.env
  }
  if (!changed) return
  try {
    const backup = join(root, 'backups', 'self-unbind-' + new Date().toISOString().replace(/[:.]/g, '-'))
    mkdirSync(backup, { recursive: true })
    writeFileSync(join(backup, 'claude-settings.json'), original, 'utf8')
  } catch {}
  const temporary = file + '.' + process.pid + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n', 'utf8')
    renameSync(temporary, file)
  } catch {
    try { rmSync(temporary, { force: true }) } catch {}
  }
}

function unbindOpenCode(home) {
  const opencode = join(home, '.config', 'opencode')
  const plugin = join(opencode, 'plugins', 'caesarflow.ts')
  try {
    if (existsSync(plugin) && readFileSync(plugin, 'utf8').includes(FINGERPRINTS[0])) rmSync(plugin, { force: true })
  } catch {}
  const agents = join(opencode, 'AGENTS.md')
  try {
    if (!existsSync(agents)) return
    const existing = readFileSync(agents, 'utf8')
    const start = existing.indexOf(AGENTS_START)
    if (start === -1) return
    const end = existing.indexOf(AGENTS_END, start)
    const head = existing.slice(0, start).replace(/\s+$/, '')
    const tail = end === -1 ? '' : existing.slice(end + AGENTS_END.length).replace(/^\s+/, '').replace(/\s+$/, '')
    const parts = [head, tail].filter((part) => part.length > 0)
    if (parts.length === 0) rmSync(agents, { force: true })
    else writeFileSync(agents, parts.join('\n\n') + '\n', 'utf8')
  } catch {}
}

function unbindAutostart(home) {
  const plist = join(home, 'Library', 'LaunchAgents', LAUNCH_AGENT_LABEL + '.plist')
  try {
    if (existsSync(plist) && readFileSync(plist, 'utf8').includes(LAUNCH_AGENT_LABEL)) {
      rmSync(plist, { force: true })
      if (process.platform === 'darwin') {
        try {
          spawnSync('launchctl', ['bootout', 'gui/' + (process.getuid ? process.getuid() : 501) + '/' + LAUNCH_AGENT_LABEL], { timeout: 5000 })
        } catch {}
      }
    }
  } catch {}
  const vbs = join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', WIN_AUTOSTART_FILENAME)
  try {
    if (existsSync(vbs) && readFileSync(vbs, 'utf8').includes(FINGERPRINTS[0])) rmSync(vbs, { force: true })
  } catch {}
}

// 包已被卸载：移除本工具写进用户 CLI 配置的全部条目。每一步都是尽力而为，
// 任何一步失败都不影响其余步骤，也绝不抛给宿主 CLI。
function selfUnbind(root, manifest) {
  const home = typeof manifest.home === 'string' && manifest.home ? manifest.home : homedir()
  unbindClaudeSettings(root, join(home, '.claude', 'settings.json'), manifest.managedEnv)
  unbindOpenCode(home)
  unbindAutostart(home)
  try {
    const file = join(root, 'config.json')
    let config = null
    try { config = readJson(file) } catch {}
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = defaultConfig()
    config.version = 1
    config.enabledTargets = []
    atomicJson(file, config)
  } catch {}
  for (const name of ['service.mjs', 'uninstall.json']) {
    try { rmSync(join(root, 'runtime', name), { force: true }) } catch {}
  }
  try { rmSync(join(root, 'install.json'), { force: true }) } catch {}
  // 运行中的 Claude Code 会话在启动时快照了 hook 命令：recorder.mjs 保留（配置
  // 已清空，之后每次调用直接返回），bootstrap.mjs 换成无操作的占位文件。
  try { writeFileSync(join(root, 'runtime', 'bootstrap.mjs'), BOOTSTRAP_STUB, 'utf8') } catch {}
  try {
    mkdirSync(join(root, 'logs'), { recursive: true })
    appendFileSync(join(root, 'logs', 'service.log'),
      '[' + nowIso() + '] recastflow: the installed package was removed; global bindings were removed. Run "recastflow bind --global" after reinstalling.\n', 'utf8')
  } catch {}
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error && error.code === 'EPERM' }
}

function validIdentity(value) {
  return value && typeof value === 'object' && Number.isInteger(value.pid) && value.pid > 0 && typeof value.startedAt === 'string'
}

function removeStaleLock(file) {
  let before
  try { before = readFileSync(file, 'utf8') } catch { return }
  try {
    const value = JSON.parse(before)
    if (validIdentity(value) && processAlive(value.pid)) return
    if (readFileSync(file, 'utf8') === before) rmSync(file, { force: true })
  } catch {
    try { if (readFileSync(file, 'utf8') === before) rmSync(file, { force: true }) } catch {}
  }
}

// Persistence has already completed before this function is called. No health check,
// waiting or child stdout is involved, so service failures cannot block the host CLI.
function wakeService() {
  if (process.env.CAESARFLOW_DISABLE_SERVICE === '1') return
  const root = rootDirectory()
  const lockFile = join(root, 'server.lock')
  try {
    if (existsSync(lockFile)) {
      let lock
      try { lock = readJson(lockFile) } catch {}
      if (validIdentity(lock) && processAlive(lock.pid)) return
      removeStaleLock(lockFile)
      if (existsSync(lockFile)) return
    }
    const launcher = join(root, 'runtime', 'service.mjs')
    if (!existsSync(launcher)) return
    // 宿主可能是 opencode 这类独立二进制（execPath ≠ node）：node 路径固定取
    // bind 时写入 install.json 的绝对路径，缺失时回退 PATH 上的 node。
    let nodePath = 'node'
    try {
      const manifest = JSON.parse(readFileSync(join(root, 'install.json'), 'utf8'))
      if (typeof manifest.nodePath === 'string' && manifest.nodePath) nodePath = manifest.nodePath
    } catch {}
    let logFd = null
    try {
      mkdirSync(join(root, 'logs'), { recursive: true })
      logFd = openSync(join(root, 'logs', 'service.log'), 'a')
    } catch {}
    const lock = { pid: null, startedAt: nowIso() }
    const child = spawn(nodePath, [launcher], {
      cwd: tmpdir(),
      detached: true,
      windowsHide: true,
      stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
      env: { ...process.env, CAESARFLOW_HOME: root, CAESARFLOW_GLOBAL_SERVICE: '1' },
    })
    if (logFd !== null) { try { closeSync(logFd) } catch {} }
    child.on('error', () => {
      // spawn 失败时预写锁指向不存在的进程：内容一致才回收，避免误删并发新锁。
      try {
        if (readFileSync(lockFile, 'utf8') === JSON.stringify(lock) + '\n') rmSync(lockFile, { force: true })
      } catch {}
    })
    if (child.pid) {
      lock.pid = child.pid
      try { writeFileSync(lockFile, JSON.stringify(lock) + '\n', { flag: 'wx' }) } catch {}
    }
    child.unref()
  } catch {
    // Observability must never alter host CLI exit semantics.
  }
}

function metadataOf(cli, tool, args) {
  if (!args || typeof args !== 'object') return {}
  if (['grep', 'glob', 'glob_tool'].includes(tool.toLowerCase())) {
    return {
      ...(asNonEmptyString(args.pattern) ? { pattern: args.pattern.slice(0, COMMAND_LIMIT) } : {}),
      ...(asNonEmptyString(args.path) ? { scope: args.path.slice(0, 4096) } : {}),
    }
  }
  const keys = cli === 'opencode'
    ? ['file_path', 'filePath', 'notebook_path', 'notebookPath']
    : ['file_path', 'notebook_path']
  for (const key of keys) {
    if (asNonEmptyString(args[key])) return { path: args[key].slice(0, 4096) }
  }
  if ((cli === 'opencode' && tool === 'bash') || (cli === 'claude-code' && tool === 'Bash')) {
    const description = typeof args.description === 'string'
      ? args.description.trim().slice(0, DESCRIPTION_LIMIT).trimEnd()
      : ''
    return {
      ...(asNonEmptyString(args.command) ? { command: args.command.slice(0, COMMAND_LIMIT) } : {}),
      ...(description ? { description } : {}),
    }
  }
  return {}
}

function resolveNode(args) {
  if (!args || typeof args !== 'object') return null
  for (const key of ['subagent_type', 'agent_type', 'agent', 'command']) {
    const value = asNonEmptyString(args[key])
    if (value) return value
  }
  return null
}

const recordedParents = new Map()

function writeEvent({ cli, sessionId, cwd, event, onlyIfNew = false, skipIfLast = null }) {
  const config = readConfig()
  if (!config.enabledTargets.includes(cli) || excluded(cwd, config.exclude)) return false
  if (!installPresent(rootDirectory())) {
    try { selfUnbind(rootDirectory(), readManifest(rootDirectory()) || {}) } catch {}
    return false
  }
  const root = findProjectRoot(cwd)
  if (excluded(root, config.exclude)) return false
  const id = projectId(root)
  const projectDirectory = join(rootDirectory(), 'projects', id)
  const sessions = join(projectDirectory, 'sessions')
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
  const file = join(sessions, safe + '.jsonl')
  // onlyIfNew：会话物化去重——纯事件流（session.created/updated 等）会随
  // 状态变化高频到达，文件已存在即视为已物化，直接跳过（避免 project.json
  // 的 updatedAt 被每次事件刷新，也避免重复 session_start 记录）。
  if (onlyIfNew && existsSync(file)) return false
  if (event.event === 'session_parent') {
    if (recordedParents.get(file) === event.parentId && existsSync(file)) return false
    if (existsSync(file)) {
      try {
        if (readFileSync(file, 'utf8').split('\n').some(line => {
          if (!line.includes('session_parent')) return false
          try { const row = JSON.parse(line); return row.event === 'session_parent' && row.parentId === event.parentId } catch { return false }
        })) {
          rememberParent(file, event.parentId)
          return false
        }
      } catch {}
    }
  }
  // skipIfLast：生命周期事件去重——连续重复的 busy/idle（同一回合内多次
  // 状态回调、retry→busy 等）只在最后一条与目标事件同类时跳过，正常活动
  // （工具事件等）夹在中间则照常追加。
  if (skipIfLast !== null && existsSync(file)) {
    try {
      const lines = readFileSync(file, 'utf8').trimEnd().split('\n')
      const last = lines[lines.length - 1]
      if (last !== '' && JSON.parse(last).event === skipIfLast) return false
    } catch {}
  }
  const projectFile = join(projectDirectory, 'project.json')
  let previous
  try { previous = readJson(projectFile) } catch {}
  if (previous && previous.paused === true) return false
  const timestamp = nowIso()
  const metadata = {
    id,
    name: basename(root),
    root,
    createdAt: previous && previous.createdAt !== undefined ? previous.createdAt : timestamp,
    updatedAt: timestamp,
    cli,
  }
  if (previous && previous.paused === true) metadata.paused = true
  atomicJson(projectFile, metadata)
  mkdirSync(sessions, { recursive: true })
  const needsStart = !existsSync(file) && event.event !== 'session_start'
  const start = { ts: event.ts, event: 'session_start', pipeline: '', cli }
  const records = needsStart ? [start, event] : [event]
  appendFileSync(file, records.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  if (event.event === 'session_parent') rememberParent(file, event.parentId)
  clearFailure(cli)
  wakeService()
  return true
}

// recorder 的任何失败都对宿主 CLI 静默（hook 永远以 0 退出，绝不打断用户会话），
// 所以「事件被丢弃」这件事必须自己留痕：logs/recorder-error-<cli>.json 记录最近一次
// 失败及其连续丢弃数，供 recastflow doctor 读取；下一次成功写入后清除。
// 状态文件本身写不出来时同样保持静默。
function reportFailure(cli, error) {
  try {
    const file = join(rootDirectory(), 'logs', 'recorder-error-' + cli + '.json')
    let previous = null
    try { previous = readJson(file) } catch {}
    const message = String(error && error.message ? error.message : error).slice(0, 500)
    const dropped = previous && previous.message === message && Number.isSafeInteger(previous.dropped) ? previous.dropped + 1 : 1
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ cli, at: nowIso(), message, dropped }, null, 2) + '\n', 'utf8')
  } catch {}
}

function clearFailure(cli) {
  try { rmSync(join(rootDirectory(), 'logs', 'recorder-error-' + cli + '.json'), { force: true }) } catch {}
}

function rememberParent(file, parentId) {
  recordedParents.set(file, parentId)
  if (recordedParents.size > 2048) recordedParents.delete(recordedParents.keys().next().value)
}

function validToolCallId(callId) {
  return typeof callId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(callId)
}

function skillMetadata(tool, args) {
  if ((tool !== 'Skill' && tool !== 'skill') || !args || typeof args !== 'object') return {}
  const skill = tool === 'Skill' ? args.skill : args.name
  if (typeof skill !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(skill)) return {}
  return { skill }
}

function callMetadata(callId) {
  return validToolCallId(callId) ? { callId } : {}
}

function exitMetadata(tool, exitCode) {
  return tool.toLowerCase() === 'bash' && Number.isSafeInteger(exitCode)
    ? { exitCode, status: exitCode === 0 ? 'completed' : 'failed' }
    : {}
}

export async function recordClaudePayload(payload) {
  try {
    const input = typeof payload === 'string' ? JSON.parse(payload) : payload
    if (!input || typeof input !== 'object') return false
    const sessionId = asNonEmptyString(input.session_id)
    if (!sessionId) return false
    const cwd = asNonEmptyString(input.cwd) || process.cwd()
    const eventName = input.hook_event_name
    const tool = input.tool_name
    let event = null
    if (eventName === 'SessionStart') {
      // source=resume（用户在 CLI 里恢复历史会话）→ session_active 复活信号；
      // 其余（startup/clear/compact）维持 session_start 语义
      const source = asNonEmptyString(input.source)
      event = source === 'resume'
        ? { ts: Date.now(), event: 'session_active' }
        : { ts: Date.now(), event: 'session_start', pipeline: '', cli: 'claude-code' }
    } else if (eventName === 'SessionEnd') {
      // 会话退出（Ctrl+C / 正常结束）的终态信号——没有它，退出的会话在
      // 页面上会永远显示「运行中」
      event = { ts: Date.now(), event: 'session_end', status: 'done' }
    } else if (eventName === 'SubagentStart' || eventName === 'SubagentStop') {
      const node = resolveNode({ agent_type: input.agent_type })
      if (node) event = { ts: Date.now(), event: eventName === 'SubagentStart' ? 'node_start' : 'node_done', node }
    } else if (eventName === 'PreToolUse' && (tool === 'Task' || tool === 'Agent')) {
      const node = resolveNode(input.tool_input)
      if (node) event = { ts: Date.now(), event: 'node_start', node }
    } else if (eventName === 'PreToolUse' && asNonEmptyString(tool)) {
      const metadata = tool === 'Skill' ? skillMetadata(tool, input.tool_input) : metadataOf('claude-code', tool, input.tool_input)
      event = { ts: Date.now(), event: 'tool_start', tool, ...callMetadata(input.tool_use_id), ...metadata }
    } else if ((eventName === 'PostToolUse' || eventName === 'PostToolUseFailure') && tool !== 'Task' && tool !== 'Agent' && asNonEmptyString(tool)) {
      event = { ts: Date.now(), event: 'tool_done', tool, ...callMetadata(input.tool_use_id),
        ...(eventName === 'PostToolUseFailure' ? { status: 'failed' } : {}),
      }
    }
    return event ? writeEvent({ cli: 'claude-code', sessionId, cwd, event }) : false
  } catch (error) {
    reportFailure('claude-code', error)
    return false
  }
}

/**
 * opencode 总线事件白名单：
 * - 物化（session.created/updated、message.updated）：文件缺位时补一条
 *   session_start——纯文字会话也能出现在页面上；
 * - 生命周期（session.status busy/idle）：busy → session_active（恢复活动），
 *   idle → session_end（回合结束/CLI 空闲）——没有它们，退出的会话会永远
 *   显示「运行中」；
 * - 工具结果：message.part.updated 用于明确的失败和技能加载确认。
 */
const OPENCODE_MATERIALIZE_EVENTS = ['session.created', 'session.updated', 'message.updated']
const assistantModels = new Map()

function assistantKey(cwd, sessionId, messageId) {
  return JSON.stringify([cwd, sessionId, messageId])
}

function rememberAssistant(cwd, sessionId, info) {
  if (info?.role !== 'assistant' || !asNonEmptyString(info.id) || !asNonEmptyString(info.modelID)) return
  const key = assistantKey(cwd, sessionId, info.id)
  const model = asNonEmptyString(info.providerID) ? info.providerID + '/' + info.modelID : info.modelID
  assistantModels.delete(key)
  assistantModels.set(key, model.slice(0, 256))
  if (assistantModels.size > 2048) assistantModels.delete(assistantModels.keys().next().value)
}

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0

function stepUsage(part, cwd, sessionId, time) {
  if (part.sessionID !== sessionId || !asNonEmptyString(part.id) || part.id.length > 256) return null
  const usage = part.tokens
  if (!usage || !tokenCount(usage.input) || !tokenCount(usage.output)) return null
  const tokens = { input: usage.input, output: usage.output,
    cacheRead: tokenCount(usage.cache?.read) ? usage.cache.read : 0,
    cacheWrite: tokenCount(usage.cache?.write) ? usage.cache.write : 0,
  }
  if (tokenCount(usage.reasoning)) tokens.reasoning = usage.reasoning
  if (tokenCount(usage.total) && usage.total > 0) tokens.total = usage.total
  const ts = Number.isSafeInteger(time) && time > 0 && time <= 8.64e15 ? time : Date.now()
  const model = assistantModels.get(assistantKey(cwd, sessionId, part.messageID)) ?? null
  return { ts, event: 'token_usage', usageId: part.id, model, tokens }
}

export async function recordOpencode(payload) {
  try {
    const input = payload && payload.input
    if (payload && payload.phase === 'event') {
      const event = input && input.event
      const type = asNonEmptyString(event && event.type)
      const properties = event && event.properties
      if (!type || !properties || typeof properties !== 'object') return false
      const sessionId = asNonEmptyString(properties.sessionID) ??
        (OPENCODE_MATERIALIZE_EVENTS.includes(type) ? asNonEmptyString(properties.info?.sessionID ?? (type === 'message.updated' ? undefined : properties.info?.id))
          : type === 'message.part.updated' ? asNonEmptyString(properties.part?.sessionID) : null)
      if (!sessionId) return false
      const cwd = asNonEmptyString(payload.directory) || process.cwd()
      if (type === 'message.part.updated') {
        const part = properties.part
        if (part?.type === 'step-finish') {
          const usage = stepUsage(part, cwd, sessionId, properties.time)
          return usage ? writeEvent({ cli: 'opencode', sessionId, cwd, event: usage }) : false
        }
        if (part?.type !== 'tool' || !asNonEmptyString(part.tool) || part.sessionID !== sessionId ||
            !validToolCallId(part.callID) || part.tool === 'task' || part.tool === 'subagent') return false
        const status = part.state?.status === 'error' ? 'failed'
          : part.tool === 'skill' && part.state?.status === 'completed' ? 'completed' : null
        if (!status) return false
        return writeEvent({
          cli: 'opencode', sessionId, cwd,
          event: { ts: Date.now(), event: 'tool_done', tool: part.tool, callId: part.callID,
            ...exitMetadata(part.tool, part.state.metadata?.exit), status },
        })
      }
      if (type === 'session.status') {
        const statusType = properties.status && typeof properties.status === 'object'
          ? asNonEmptyString(properties.status.type)
          : null
        if (statusType === 'busy') {
          return writeEvent({
            cli: 'opencode', sessionId, cwd,
            event: { ts: Date.now(), event: 'session_active' },
            skipIfLast: 'session_active',
          })
        }
        if (statusType === 'idle') {
          return writeEvent({
            cli: 'opencode', sessionId, cwd,
            event: { ts: Date.now(), event: 'session_end', status: 'done' },
            skipIfLast: 'session_end',
          })
        }
        return false
      }
      if (!OPENCODE_MATERIALIZE_EVENTS.includes(type)) return false
      const info = properties.info && typeof properties.info === 'object' ? properties.info : null
      const infoDirectory = info && asNonEmptyString(info.directory)
      const cwd2 = infoDirectory || cwd
      const infoCreated = info && info.time && Number.isFinite(info.time.created) ? info.time.created : Date.now()
      if (type === 'message.updated' && (!info?.sessionID || info.sessionID === sessionId)) rememberAssistant(cwd, sessionId, info)
      if (type !== 'message.updated' && info?.id === sessionId && typeof info.parentID === 'string' &&
          info.parentID !== sessionId && /^[A-Za-z0-9_-]{1,256}$/.test(info.parentID)) {
        return writeEvent({ cli: 'opencode', sessionId, cwd: cwd2,
          event: { ts: infoCreated, event: 'session_parent', parentId: info.parentID } })
      }
      return writeEvent({
        cli: 'opencode',
        sessionId,
        cwd: cwd2,
        event: { ts: infoCreated, event: 'session_start', pipeline: '', cli: 'opencode' },
        onlyIfNew: true,
      })
    }
    const output = payload && payload.output
    const sessionId = asNonEmptyString(input && input.sessionID)
    const tool = asNonEmptyString(input && input.tool)
    if (!sessionId || !tool) return false
    const cwd = asNonEmptyString(payload.directory) || process.cwd()
    const args = payload.phase === 'before' ? output && output.args : input && input.args
    const spawnTool = tool === 'task' || tool === 'subagent'
    let event
    if (spawnTool) {
      const node = resolveNode(args)
      if (!node) return false
      event = { ts: Date.now(), event: payload.phase === 'before' ? 'node_start' : 'node_done', node }
    } else if (payload.phase === 'before') {
      const metadata = tool === 'skill' ? skillMetadata(tool, args) : metadataOf('opencode', tool, args)
      event = { ts: Date.now(), event: 'tool_start', tool, ...callMetadata(input.callID), ...metadata }
    } else {
      const description = tool === 'bash' ? metadataOf('opencode', tool, args).description : undefined
      event = { ts: Date.now(), event: 'tool_done', tool,
        ...callMetadata(input.callID), ...exitMetadata(tool, output?.metadata?.exit),
        ...(description ? { description } : {}),
      }
    }
    return writeEvent({ cli: 'opencode', sessionId, cwd, event })
  } catch (error) {
    reportFailure('opencode', error)
    return false
  }
}

if (process.argv[2] === 'claude') {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => { raw += chunk })
  process.stdin.on('error', () => { process.exitCode = 0 })
  process.stdin.on('end', () => { void recordClaudePayload(raw).then(() => { process.exitCode = 0 }) })
}
`
