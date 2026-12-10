import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectIdForRoot } from '@recastflow/core'
import { BOOTSTRAP_AGENTS_END, BOOTSTRAP_AGENTS_START } from '@recastflow/adapters'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bindGlobal, globalPaths, LAUNCH_AGENT_LABEL, WIN_AUTOSTART_FILENAME } from '../src/global-install.js'
import {
  BOOTSTRAP_COMMAND_FINGERPRINT, GLOBAL_COMMAND_FINGERPRINT, GLOBAL_FINGERPRINT, RECORDER_SOURCE,
} from '../src/global-runtime.js'

const FINGERPRINTS = [GLOBAL_FINGERPRINT, GLOBAL_COMMAND_FINGERPRINT, BOOTSTRAP_COMMAND_FINGERPRINT]
const TOKEN_KEYS = ['CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']

let root: string
let homeDir: string
let dataRoot: string
let project: string
let paths: ReturnType<typeof globalPaths>
let marker: string

type Manifest = Record<string, unknown>

function readManifest(): Manifest {
  return JSON.parse(readFileSync(paths.installManifest, 'utf8')) as Manifest
}

function writeManifest(markers: unknown): void {
  writeFileSync(paths.installManifest, JSON.stringify({ ...readManifest(), markers }, null, 2) + '\n')
}

/** 宽限期已过：模拟「标记消失」在 60 秒前就被观察到。 */
function confirmUninstall(): void {
  mkdirSync(join(dataRoot, 'runtime'), { recursive: true })
  writeFileSync(join(dataRoot, 'runtime', 'uninstall.json'), JSON.stringify({ firstSeen: new Date(Date.now() - 120_000).toISOString() }))
}

function record(sessionId: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [paths.recorder, 'claude'], {
    input: JSON.stringify({ session_id: sessionId, cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } }),
    cwd: project,
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
  })
}

function eventLines(sessionId: string): number {
  const file = join(dataRoot, 'projects', projectIdForRoot(realpathSync.native(project)), 'sessions', `${sessionId}.jsonl`)
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0
}

function settings(): { model?: string; env?: Record<string, string>; hooks?: Record<string, unknown[]> } {
  return JSON.parse(readFileSync(paths.claudeSettings, 'utf8')) as { model?: string; env?: Record<string, string>; hooks?: Record<string, unknown[]> }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-self-unbind-'))
  homeDir = join(root, 'home')
  dataRoot = join(root, 'data')
  project = join(root, 'repo')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  mkdirSync(join(homeDir, '.claude'), { recursive: true })
  mkdirSync(join(homeDir, '.config', 'opencode', 'plugins'), { recursive: true })
  paths = globalPaths({ homeDir, dataRoot })
  writeFileSync(paths.claudeSettings, JSON.stringify({
    model: 'opus',
    env: { OTHER: 'keep' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] },
  }))
  writeFileSync(paths.opencodeAgents, '<!-- CODEGRAPH_START -->\ncodegraph rules\n<!-- CODEGRAPH_END -->\n')
  marker = join(root, 'installed-cli.json')
  writeFileSync(marker, '{}')
  bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'missing-server.mjs'), platform: process.platform })
  writeManifest([{ file: marker }])
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

describe('self-unbind after the package is removed', () => {
  it('records the install markers and home directory in the manifest', () => {
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'missing-server.mjs'), platform: 'linux' })
    const manifest = readManifest()
    expect(manifest.home).toBe(homeDir)
    expect(JSON.stringify(manifest.markers)).toContain('package.json')
    expect(existsSync(join(root, 'runtime', 'uninstall.json'))).toBe(false)
  })

  it('keeps recording while the install marker exists and unbinds itself once the package is gone', () => {
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(2)

    rmSync(marker, { force: true })
    // 宽限期内只记时间戳，事件照常落盘（升级过程中包目录可能短暂消失）
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(3)
    expect(existsSync(join(dataRoot, 'runtime', 'uninstall.json'))).toBe(true)

    confirmUninstall()
    expect(record('s1').status).toBe(0)
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(3)

    const current = settings()
    expect(current.model).toBe('opus')
    expect(current.env).toEqual({ OTHER: 'keep' })
    expect(JSON.stringify(current.hooks)).toContain('echo mine')
    for (const fingerprint of FINGERPRINTS) expect(JSON.stringify(current)).not.toContain(fingerprint)
    expect(existsSync(paths.opencodePlugin)).toBe(false)
    const agents = readFileSync(paths.opencodeAgents, 'utf8')
    expect(agents).toContain('codegraph rules')
    expect(agents).not.toContain('CAESARFLOW_SKILLS_START')
    expect(JSON.parse(readFileSync(paths.config, 'utf8'))).toMatchObject({ enabledTargets: [] })
    expect(existsSync(paths.installManifest)).toBe(false)
    expect(existsSync(paths.service)).toBe(false)
    expect(existsSync(paths.recorder)).toBe(true)
    expect(existsSync(paths.bootstrap)).toBe(true)
    expect(readFileSync(paths.bootstrap, 'utf8')).not.toContain('additionalContext')
    expect(readFileSync(paths.serviceLog, 'utf8')).toContain('package was removed')
    expect(readdirSync(join(dataRoot, 'projects'))).toHaveLength(1)
  })

  it('removes the managed token usage env and the platform autostart entries', () => {
    // 用户改写过其中一个托管键：该键归用户所有，解绑时保留
    writeFileSync(paths.claudeSettings, JSON.stringify({ ...settings(), env: { ...settings().env, OTEL_LOGS_EXPORTER: 'console' } }))
    const startup = join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
    const launchAgents = join(homeDir, 'Library', 'LaunchAgents')
    mkdirSync(startup, { recursive: true })
    mkdirSync(launchAgents, { recursive: true })
    writeFileSync(join(startup, WIN_AUTOSTART_FILENAME), `' ${GLOBAL_FINGERPRINT}\n`)
    writeFileSync(join(launchAgents, `${LAUNCH_AGENT_LABEL}.plist`), `<string>${LAUNCH_AGENT_LABEL}</string>`)
    writeFileSync(join(startup, 'other.vbs'), 'user script')
    rmSync(marker, { force: true })
    confirmUninstall()

    expect(record('s1').status).toBe(0)
    expect(settings().env).toEqual({ OTHER: 'keep', OTEL_LOGS_EXPORTER: 'console' })
    expect(TOKEN_KEYS.filter((key) => key in (settings().env ?? {}))).toEqual(['OTEL_LOGS_EXPORTER'])
    expect(existsSync(join(startup, WIN_AUTOSTART_FILENAME))).toBe(false)
    expect(existsSync(join(startup, 'other.vbs'))).toBe(true)
    expect(existsSync(join(launchAgents, `${LAUNCH_AGENT_LABEL}.plist`))).toBe(false)
  })

  it('stays bound while any install marker is alive (pnpm virtual store layout)', () => {
    const store = join(root, '.pnpm')
    mkdirSync(store, { recursive: true })
    writeManifest([{ file: marker }, { dir: store, prefix: '@recastflow+cli@' }])
    mkdirSync(join(store, '@recastflow+cli@1.0.1'), { recursive: true })
    rmSync(marker, { force: true })
    confirmUninstall()

    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(2)
    expect(existsSync(paths.installManifest)).toBe(true)
    expect(existsSync(join(dataRoot, 'runtime', 'uninstall.json'))).toBe(false)
  })

  it('resets the grace period when the install is alive again', () => {
    rmSync(marker, { force: true })
    record('s1')
    writeFileSync(marker, '{}')
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(3)
    expect(existsSync(join(dataRoot, 'runtime', 'uninstall.json'))).toBe(false)

    rmSync(marker, { force: true })
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(4)
    expect(existsSync(paths.installManifest)).toBe(true)
  })

  it('never unbinds a manifest that has no install markers', () => {
    writeManifest(undefined)
    rmSync(marker, { force: true })
    confirmUninstall()
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(2)
    expect(existsSync(paths.installManifest)).toBe(true)
  })

  it('leaves a corrupt Claude settings file untouched but still stops recording', () => {
    writeFileSync(paths.claudeSettings, '{broken')
    rmSync(marker, { force: true })
    confirmUninstall()
    expect(record('s1').status).toBe(0)
    expect(readFileSync(paths.claudeSettings, 'utf8')).toBe('{broken')
    expect(JSON.parse(readFileSync(paths.config, 'utf8'))).toMatchObject({ enabledTargets: [] })
    expect(existsSync(paths.opencodePlugin)).toBe(false)
  })

  it('stops opencode recording through the shared recorder module', () => {
    rmSync(marker, { force: true })
    confirmUninstall()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const first = await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)}, input: { sessionID: 'oc-1', tool: 'bash' } });
      const second = await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)}, input: { sessionID: 'oc-2', tool: 'bash' } });
      if (first || second) process.exit(3)`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project, encoding: 'utf8', env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(dataRoot, 'projects'))).toBe(false)
  })

  it('keeps the embedded names in step with the install module and adapters', () => {
    for (const constant of [LAUNCH_AGENT_LABEL, WIN_AUTOSTART_FILENAME, BOOTSTRAP_AGENTS_END, BOOTSTRAP_AGENTS_START]) {
      expect(RECORDER_SOURCE).toContain(constant)
    }
    for (const fingerprint of FINGERPRINTS) expect(RECORDER_SOURCE).toContain(fingerprint)
  })

  it('can be bound again after a reinstall', () => {
    rmSync(marker, { force: true })
    confirmUninstall()
    record('s1')
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    expect(JSON.stringify(settings().hooks)).toContain(GLOBAL_COMMAND_FINGERPRINT)
    expect(JSON.parse(readFileSync(paths.config, 'utf8'))).toMatchObject({ enabledTargets: ['claude-code', 'opencode'] })
    expect(record('s1').status).toBe(0)
    expect(eventLines('s1')).toBe(2)
  })
})
