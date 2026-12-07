/**
 * @file 安装到用户级目录的稳定 recorder / service shim 源码。
 *
 * 该文件自身由 TypeScript 编译进 CLI，但生成的是零依赖 ESM JavaScript。
 * Claude Code 直接执行 recorder，opencode 从全局插件导入同一份 recorder；
 * 事件持久化不依赖 npm 包目录，升级时只需原子替换稳定 shim。
 */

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
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'

const COMMAND_LIMIT = 200
const DESCRIPTION_LIMIT = 160
const CLI_IDS = ['claude-code', 'opencode']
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
  const value = readJson(file)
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
  wakeService()
  return true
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
  } catch {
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
  } catch {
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
