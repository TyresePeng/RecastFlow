/**
 * @file 技能自动引导（skill auto-bootstrap）：让部署到用户级 CLI 目录的技能
 * 在会话启动时被主动发现与使用——借 superpowers 验证过的机制（SessionStart
 * hook 的 additionalContext 注入 + 指令文件托管段），按强度分级渲染。
 *
 * 两端通道：
 * - claude-code：bind 落地 {@link BOOTSTRAP_MJS_SOURCE}（自包含 hook 脚本，
 *   每次会话动态读 `~/.claude/skills/` + 强度状态文件），输出
 *   hookSpecificOutput.additionalContext——与 DeployDrawer 零漂移同理，脚本
 *   自包含避免运行时 import 失败阻断会话启动。
 * - opencode：`~/.config/opencode/AGENTS.md` 的 `CAESARFLOW_SKILLS` 托管段
 *   （标记注释包裹，只动段内内容；CodeGraph 等他人段不受影响）——opencode
 *   没有等价的 additionalContext hook，指令文件是其官方注入通道；技能部署/
 *   启停/删除后由 server 调 {@link syncOpencodeBootstrap} 重写段落。
 *
 * 强度模型：单一全局档 off/normal/strict。
 * strict 措辞对齐 superpowers（1% 适用必须 invoke）；normal 是温和版
 * （任务开始前检查，命中再 invoke）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { listLocalSkills, LOCAL_SKILLS_DIR, parseSkillMarkdown } from './templates.js'

export type BootstrapIntensity = 'normal' | 'strict'
export type BootstrapDefaultIntensity = 'off' | BootstrapIntensity
export type BootstrapState = { default: BootstrapDefaultIntensity }
export type ResolvedBootstrapSkill = { name: string; description: string; intensity: BootstrapIntensity }

/** 强度状态文件（相对 dataRoot）——与 library.tombstones/disabled 同目录同纪律。 */
export const BOOTSTRAP_STATE_FILE = 'library.intensity.json'
export const BOOTSTRAP_AGENTS_START = '<!-- CAESARFLOW_SKILLS_START -->'
export const BOOTSTRAP_AGENTS_END = '<!-- CAESARFLOW_SKILLS_END -->'
/** 注入清单上限：引导文本是每会话常驻上下文，必须封顶（超出省略并提示）。 */
export const MAX_BOOTSTRAP_SKILLS = 20

const DEFAULT_STATE: BootstrapState = { default: 'normal' }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Missing or damaged state defaults to normal. Legacy row overrides are ignored. */
export function readBootstrapState(dataRoot: string): BootstrapState {
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, BOOTSTRAP_STATE_FILE), 'utf8')) as unknown
    if (!isObject(raw)) return { ...DEFAULT_STATE }
    const intensity = raw.version === 2 ? raw.intensity : raw.default
    return { default: intensity === 'off' || intensity === 'strict' ? intensity : 'normal' }
  } catch {
    return { ...DEFAULT_STATE }
  }
}

export function writeBootstrapState(dataRoot: string, state: BootstrapState): void {
  mkdirSync(dataRoot, { recursive: true })
  writeBootstrapFile(join(dataRoot, BOOTSTRAP_STATE_FILE), JSON.stringify({ version: 2, intensity: state.default }, null, 2) + '\n')
}

function writeBootstrapFile(file: string, text: string): void {
  const temporary = join(dirname(file), `.bootstrap-${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Apply the global policy in stable name order. */
export function resolveBootstrapSkills(
  state: BootstrapState,
  deployed: Array<{ name: string; description: string }>,
): ResolvedBootstrapSkill[] {
  if (state.default === 'off') return []
  return deployed
    .map((skill) => ({ ...skill, intensity: state.default as BootstrapIntensity }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

function bootstrapSections(resolved: ResolvedBootstrapSkill[]): {
  intro: string
  normal: string[]
  strict: string[]
  omitted: number
} {
  const sorted = [...resolved].sort((a, b) => a.name.localeCompare(b.name))
  const capped = sorted.slice(0, MAX_BOOTSTRAP_SKILLS)
  const line = (skill: ResolvedBootstrapSkill): string => `- ${skill.name}: ${skill.description}`
  return {
    intro: 'The following skills are deployed in this environment and available via the Skill tool. They are maintained project assets - prefer them over improvising an approach.',
    normal: capped.filter((skill) => skill.intensity === 'normal').map(line),
    strict: capped.filter((skill) => skill.intensity === 'strict').map(line),
    omitted: sorted.length - capped.length,
  }
}

/** claude SessionStart hook 的 additionalContext 正文；空清单返回 ''（脚本据此静默）。 */
export function renderBootstrapContext(resolved: ResolvedBootstrapSkill[]): string {
  if (resolved.length === 0) return ''
  const { intro, normal, strict, omitted } = bootstrapSections(resolved)
  const lines: string[] = ['<caesarflow-skills>', intro]
  if (normal.length > 0) {
    lines.push('', 'Before starting a task, check whether one applies. If a skill matches the task (or the user names it), invoke it via the Skill tool first:')
    lines.push(...normal)
  }
  if (strict.length > 0) {
    lines.push('', 'MUST invoke before ANY response or action (including clarifying questions) if there is even a small chance they apply:')
    lines.push(...strict)
  }
  if (omitted > 0) lines.push('', `(${omitted} more deployed skills omitted - list them with the Skill tool if needed)`)
  lines.push('</caesarflow-skills>')
  return lines.join('\n')
}

/** opencode AGENTS.md 托管段：标记恒在场（off/空清单为一行占位），upsert
 * 幂等且让用户知道段落的来历。 */
export function renderOpencodeAgentsBlock(resolved: ResolvedBootstrapSkill[]): string {
  const lines: string[] = [BOOTSTRAP_AGENTS_START, '## recastflow deployed skills']
  if (resolved.length === 0) {
    lines.push('', 'Skill auto-bootstrap is disabled or no skills are deployed yet.')
  } else {
    const { intro, normal, strict, omitted } = bootstrapSections(resolved)
    lines.push('', intro)
    if (normal.length > 0) {
      lines.push('', 'Before starting a task, check whether one applies. If a skill matches the task (or the user names it), invoke it via the skill tool first:')
      lines.push(...normal)
    }
    if (strict.length > 0) {
      lines.push('', 'MUST invoke before any response or action (including clarifying questions) if there is even a small chance they apply:')
      lines.push(...strict)
    }
    if (omitted > 0) lines.push('', `(${omitted} more deployed skills omitted - list them with the skill tool if needed)`)
  }
  lines.push(BOOTSTRAP_AGENTS_END)
  return lines.join('\n')
}

/** 标记段 upsert：无段 → 追加到文件尾部；有段 → 原位整体替换；段后内容保留。 */
export function upsertManagedBlock(content: string, block: string): string {
  const start = content.indexOf(BOOTSTRAP_AGENTS_START)
  const parts: string[] = []
  const head = (start === -1 ? content : content.slice(0, start)).replace(/\s+$/, '')
  if (head.length > 0) parts.push(head)
  parts.push(block)
  let tail = ''
  if (start !== -1) {
    const end = content.indexOf(BOOTSTRAP_AGENTS_END, start)
    tail = end === -1 ? '' : content.slice(end + BOOTSTRAP_AGENTS_END.length).replace(/^\s+/, '').replace(/\s+$/, '')
  }
  if (tail.length > 0) parts.push(tail)
  return `${parts.join('\n\n')}\n`
}

/** 移除托管段；文件因此变空时调用方负责删除文件。 */
export function stripManagedBlock(content: string): string {
  const start = content.indexOf(BOOTSTRAP_AGENTS_START)
  if (start === -1) return content
  const end = content.indexOf(BOOTSTRAP_AGENTS_END, start)
  const head = content.slice(0, start).replace(/\s+$/, '')
  const tail = end === -1 ? '' : content.slice(end + BOOTSTRAP_AGENTS_END.length).replace(/^\s+/, '').replace(/\s+$/, '')
  const parts = [head, tail].filter((part) => part.length > 0)
  return parts.length === 0 ? '' : `${parts.join('\n\n')}\n`
}

/**
 * 重写 opencode 侧 AGENTS.md 托管段：读 `<home>/.config/opencode/skills/`
 * 的已部署技能 + dataRoot 强度状态 → 渲染 → upsert。技能部署/启停（部署
 * 回收后）/删除、强度与默认档变更后由 server 调用；bind 时初始化。
 * `dryRun` 只计算不落盘（bind 用它判定是否需要备份 AGENTS.md）。
 */
export function syncOpencodeBootstrap(options: { home: string; dataRoot: string; dryRun?: boolean }): { written: boolean; skills: number } {
  const state = readBootstrapState(options.dataRoot)
  const opencodeRoot = join(options.home, '.config', 'opencode')
  const deployed: Array<{ name: string; description: string }> = []
  if (existsSync(join(opencodeRoot, LOCAL_SKILLS_DIR))) {
    for (const name of listLocalSkills(opencodeRoot)) {
      const text = readFileSync(join(opencodeRoot, LOCAL_SKILLS_DIR, name, 'SKILL.md'), 'utf8')
      deployed.push({ name, description: parseSkillMarkdown(text, name).description })
    }
  }
  const resolved = resolveBootstrapSkills(state, deployed)
  const agentsFile = join(opencodeRoot, 'AGENTS.md')
  const existing = existsSync(agentsFile) ? readFileSync(agentsFile, 'utf8') : ''
  const next = upsertManagedBlock(existing, renderOpencodeAgentsBlock(resolved))
  if (next === existing || options.dryRun === true) return { written: next !== existing, skills: resolved.length }
  mkdirSync(dirname(agentsFile), { recursive: true })
  writeFileSync(agentsFile, next, 'utf8')
  return { written: true, skills: resolved.length }
}

export function inspectBootstrap(home: string, dataRoot: string, state: BootstrapState) {
  const claudeRoot = join(home, '.claude')
  const openRoot = join(home, '.config', 'opencode')
  const names = (root: string) => listLocalSkills(root).sort((a, b) => a.localeCompare(b))
  const read = (file: string) => { try { return readFileSync(file, 'utf8') } catch { return '' } }
  const agents = read(join(openRoot, 'AGENTS.md')).replace(/\r\n/g, '\n')
  const start = agents.indexOf(BOOTSTRAP_AGENTS_START)
  const end = agents.indexOf(BOOTSTRAP_AGENTS_END, Math.max(0, start))
  const installed = start >= 0 && end >= 0
  const openNames = names(openRoot)
  const expected = renderOpencodeAgentsBlock(resolveBootstrapSkills(state, openNames.map(name => ({ name,
    description: parseSkillMarkdown(read(join(openRoot, 'skills', name, 'SKILL.md')), name).description,
  }))))
  const scriptPath = join(dataRoot, 'runtime', 'bootstrap.mjs')
  const script = read(scriptPath).replace(/\r\n/g, '\n')
  const claudeInstalled = script !== '' && hasClaudeBootstrap(read(join(claudeRoot, 'settings.json')), scriptPath)
  return {
    'claude-code': { names: names(claudeRoot), installed: claudeInstalled, stale: claudeInstalled && script !== BOOTSTRAP_MJS_SOURCE },
    opencode: { names: openNames, installed, stale: installed && agents.slice(start, end + BOOTSTRAP_AGENTS_END.length) !== expected },
  }
}

function hasClaudeBootstrap(text: string, script: string): boolean {
  try {
    const settings: unknown = JSON.parse(text)
    if (!isObject(settings) || settings.disableAllHooks === true || !isObject(settings.hooks)) return false
    const entries: unknown = settings.hooks.SessionStart
    if (!Array.isArray(entries)) return false
    const flag = '--caesarflow:bootstrap'
    const quoted = `'${script.replace(/'/g, `'"'"'`)}'`
    return entries.some((entry: unknown) => isObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some((hook: unknown) => {
      if (!isObject(hook) || hook.type !== 'command' || typeof hook.command !== 'string') return false
      if (Array.isArray(hook.args)) return hook.args[0] === script && hook.args.includes(flag)
      return hook.command.endsWith(` ${quoted} ${flag}`) || hook.command.endsWith(` "${script}" ${flag}`)
    }))
  } catch {
    return false
  }
}

/** Upgrade an existing owned hook before writing policy versions older hooks cannot read. */
export function syncClaudeBootstrap(home: string, dataRoot: string): void {
  const script = join(dataRoot, 'runtime', 'bootstrap.mjs')
  try {
    const settings = readFileSync(join(home, '.claude', 'settings.json'), 'utf8')
    if (!hasClaudeBootstrap(settings, script)) return
    const current = readFileSync(script, 'utf8').replace(/\r\n/g, '\n')
    if (current !== BOOTSTRAP_MJS_SOURCE && current.includes('// caesarflow:bootstrap') && !current.includes('(unbound:')) {
      writeBootstrapFile(script, BOOTSTRAP_MJS_SOURCE)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** unbind/关闭时移除托管段；文件因此变空则整个删除（bind 前不存在的文件不留残骸）。 */
export function removeOpencodeBootstrap(options: { home: string }): { written: boolean } {
  const agentsFile = join(options.home, '.config', 'opencode', 'AGENTS.md')
  if (!existsSync(agentsFile)) return { written: false }
  const existing = readFileSync(agentsFile, 'utf8')
  const next = stripManagedBlock(existing)
  if (next === existing) return { written: false }
  if (next.trim().length === 0) {
    rmSync(agentsFile, { force: true })
    return { written: true }
  }
  writeFileSync(agentsFile, next, 'utf8')
  return { written: true }
}

/**
 * claude SessionStart hook 脚本（自包含 .mjs，bind 落到
 * `<dataRoot>/runtime/bootstrap.mjs`；command 带 caesarflow:bootstrap 指纹
 * 供 owned 识别）。每次会话动态读部署目录与强度状态——永不过期，零维护。
 * 容错纪律：任何异常静默退出（exit 0 无输出），绝不阻断会话启动。
 */
export const BOOTSTRAP_MJS_SOURCE = String.raw`#!/usr/bin/env node
// caesarflow:bootstrap — SessionStart additionalContext injector (skill auto-bootstrap)
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_SKILLS = 20
try {
  const home = homedir()
  const claudeSkillsDir = join(home, '.claude', 'skills')
  const dataRoot = process.env.CAESARFLOW_HOME ?? join(home, '.caesarflow')
  let defaultIntensity = 'normal'
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'library.intensity.json'), 'utf8'))
    const intensity = raw?.version === 2 ? raw.intensity : raw?.default
    if (intensity === 'off' || intensity === 'strict' || intensity === 'normal') defaultIntensity = intensity
  } catch {}
  if (defaultIntensity === 'off' || !existsSync(claudeSkillsDir)) process.exit(0)

  const deployed = []
  for (const entry of readdirSync(claudeSkillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const file = join(claudeSkillsDir, entry.name, 'SKILL.md')
    if (!existsSync(file)) continue
    let description = ''
    try {
      const lines = readFileSync(file, 'utf8').split('\n')
      let start = 0
      if (lines[0] && lines[0].trim() === '---') {
        const close = lines.slice(1).findIndex((line) => line.trim() === '---')
        if (close !== -1) {
          for (const line of lines.slice(1, close + 1)) {
            const idx = line.indexOf(':')
            if (idx === -1) continue
            const key = line.slice(0, idx).trim()
            const value = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
            if (key === 'description' && value.length > 0) { description = value; break }
          }
          start = close + 2
        }
      }
      if (description.length === 0) {
        const first = lines.slice(start).map((line) => line.trim()).find((line) => line.length > 0)
        if (first !== undefined) description = first.replace(/^#+\s*/, '').slice(0, 100)
      }
    } catch {}
    deployed.push({ name: entry.name, description: description.length > 0 ? description : entry.name, intensity: defaultIntensity })
  }
  deployed.sort((a, b) => a.name.localeCompare(b.name))
  if (deployed.length === 0) process.exit(0)
  const capped = deployed.slice(0, MAX_SKILLS)
  const line = (skill) => '- ' + skill.name + ': ' + skill.description
  const normal = capped.filter((skill) => skill.intensity === 'normal').map(line)
  const strict = capped.filter((skill) => skill.intensity === 'strict').map(line)
  const lines = ['<caesarflow-skills>', 'The following skills are deployed in this environment and available via the Skill tool. They are maintained project assets - prefer them over improvising an approach.']
  if (normal.length > 0) {
    lines.push('', 'Before starting a task, check whether one applies. If a skill matches the task (or the user names it), invoke it via the Skill tool first:', ...normal)
  }
  if (strict.length > 0) {
    lines.push('', 'MUST invoke before ANY response or action (including clarifying questions) if there is even a small chance they apply:', ...strict)
  }
  if (deployed.length > capped.length) lines.push('', '(' + (deployed.length - capped.length) + ' more deployed skills omitted - list them with the Skill tool if needed)')
  lines.push('</caesarflow-skills>')
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') },
  }))
} catch {}
`
