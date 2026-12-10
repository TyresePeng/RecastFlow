import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bindGlobal, diagnoseGlobal, globalPaths } from '../src/global-install.js'

let root: string
let homeDir: string
let dataRoot: string
let project: string
let paths: ReturnType<typeof globalPaths>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-recorder-health-'))
  homeDir = join(root, 'home')
  dataRoot = join(root, 'data')
  project = join(root, 'repo')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  paths = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' }).paths
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

function recordClaude(sessionId: string): number {
  return spawnSync(process.execPath, [paths.recorder, 'claude'], {
    input: JSON.stringify({ session_id: sessionId, cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } }),
    cwd: project, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
  }).status
}

async function recordOpencode(): Promise<boolean> {
  const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
    process.stdout.write(String(await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)},
      input: { sessionID: 'oc-1', tool: 'bash' } })))`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: project, encoding: 'utf8', env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
  })
  return result.stdout === 'true'
}

function report(cli: string): { cli: string; message: string; dropped: number } | undefined {
  const file = join(dataRoot, 'logs', `recorder-error-${cli}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as { cli: string; message: string; dropped: number } : undefined
}

async function check(name: string) {
  const { checks } = await diagnoseGlobal({ homeDir, dataRoot, platform: 'linux' })
  return checks.find((item) => item.name === name)
}

describe('recorder failure visibility', () => {
  it('passes the config and recorder checks on a healthy install', async () => {
    expect(recordClaude('s1')).toBe(0)
    expect(await recordOpencode()).toBe(true)
    for (const name of ['config', 'recorder']) {
      const result = await check(name)
      expect(result?.ok, `${name}: ${result?.detail}`).toBe(true)
    }
    expect(report('claude-code')).toBeUndefined()
  })

  it('reports dropped events while the global config is corrupt and clears the report after recovery', async () => {
    const valid = readFileSync(paths.config, 'utf8')
    writeFileSync(paths.config, '{broken')

    expect(recordClaude('s1')).toBe(0)
    expect(recordClaude('s1')).toBe(0)
    const first = report('claude-code')
    expect(first).toMatchObject({ cli: 'claude-code', dropped: 2 })
    expect(first?.message).toContain('config.json')
    expect(existsSync(join(dataRoot, 'projects'))).toBe(false)

    const config = await check('config')
    expect(config?.ok).toBe(false)
    expect(config?.detail).toContain('config.json')
    const recorder = await check('recorder')
    expect(recorder?.ok).toBe(false)
    expect(recorder?.detail).toContain('claude-code')
    expect(recorder?.detail).toContain('2')

    writeFileSync(paths.config, valid)
    expect(recordClaude('s1')).toBe(0)
    expect(report('claude-code')).toBeUndefined()
    for (const name of ['config', 'recorder']) {
      const result = await check(name)
      expect(result?.ok, `${name}: ${result?.detail}`).toBe(true)
    }
  })

  it('reports opencode failures under its own CLI id', async () => {
    writeFileSync(paths.config, '{broken')
    expect(await recordOpencode()).toBe(false)
    expect(report('opencode')).toMatchObject({ cli: 'opencode', dropped: 1 })
    expect(report('claude-code')).toBeUndefined()
    const recorder = await check('recorder')
    expect(recorder?.ok).toBe(false)
    expect(recorder?.detail).toContain('opencode')
  })

  it('does not treat disabled or excluded targets as failures', async () => {
    writeFileSync(paths.config, JSON.stringify({ version: 1, enabledTargets: ['opencode'], exclude: [] }))
    expect(recordClaude('s1')).toBe(0)
    expect(report('claude-code')).toBeUndefined()
    const recorder = await check('recorder')
    expect(recorder?.ok, recorder?.detail).toBe(true)
  })

  it('rejects an invalid enabledTargets list in the config check', async () => {
    writeFileSync(paths.config, JSON.stringify({ version: 1, enabledTargets: 'claude-code', exclude: [] }))
    const config = await check('config')
    expect(config?.ok).toBe(false)
    expect(config?.detail).toContain('enabledTargets')
  })
})
