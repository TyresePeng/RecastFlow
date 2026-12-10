import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bindGlobal, diagnoseGlobal, globalPaths, unbindGlobal } from '../src/global-install.js'

const TOKEN_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:4317/api/token-usage/otlp/v1/logs',
}
const TOKEN_KEYS = Object.keys(TOKEN_ENV)

let root: string
let homeDir: string
let dataRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-token-usage-'))
  homeDir = join(root, 'home')
  dataRoot = join(root, 'data')
  mkdirSync(homeDir, { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

type Settings = { env?: Record<string, string>; [key: string]: unknown }

function seedSettings(settings: Settings): ReturnType<typeof globalPaths> {
  const paths = globalPaths({ homeDir, dataRoot })
  mkdirSync(join(homeDir, '.claude'), { recursive: true })
  writeFileSync(paths.claudeSettings, JSON.stringify(settings, null, 2) + '\n')
  return paths
}

function readSettings(paths: ReturnType<typeof globalPaths>): Settings {
  return JSON.parse(readFileSync(paths.claudeSettings, 'utf8')) as Settings
}

function bind(extra: Partial<Parameters<typeof bindGlobal>[0]> = {}) {
  return bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux', ...extra })
}

function manifest(paths: ReturnType<typeof globalPaths>): Record<string, unknown> {
  return JSON.parse(readFileSync(paths.installManifest, 'utf8')) as Record<string, unknown>
}

describe('Claude Code token usage configuration', () => {
  it('configures the managed env block, records ownership and stays idempotent', async () => {
    const paths = seedSettings({ model: 'opus', env: { OTHER: 'keep' } })
    const result = bind()
    const settings = readSettings(paths)
    expect(settings.model).toBe('opus')
    expect(settings.env).toEqual({ OTHER: 'keep', ...TOKEN_ENV })
    expect(result.tokenUsage).toEqual({ status: 'managed', endpoint: TOKEN_ENV.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT })
    expect(manifest(paths).managedEnv).toEqual(TOKEN_ENV)
    expect(bind().changed).toEqual([])
    const { checks } = await diagnoseGlobal({ homeDir, dataRoot, platform: 'linux' })
    const check = checks.find((item) => item.name === 'token-usage')
    expect(check?.ok, check?.detail).toBe(true)
  })

  it('keeps a user-managed OpenTelemetry setting untouched and reports the conflict', async () => {
    const userEnv = { OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://otel.example.com/logs' }
    const paths = seedSettings({ env: userEnv })
    const result = bind()
    expect(readSettings(paths).env).toEqual(userEnv)
    expect(result.tokenUsage).toMatchObject({ status: 'conflict', keys: ['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'] })
    expect(manifest(paths)).not.toHaveProperty('managedEnv')
    const { checks } = await diagnoseGlobal({ homeDir, dataRoot, platform: 'linux' })
    const check = checks.find((item) => item.name === 'token-usage')
    expect(check?.ok).toBe(false)
    expect(check?.detail).toContain('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT')
  })

  it('stops collecting on opt-out and remembers the choice for automatic rebinds', async () => {
    const paths = seedSettings({ env: { OTHER: 'keep' } })
    bind()
    const disabled = bind({ tokenUsage: false })
    expect(readSettings(paths).env).toEqual({ OTHER: 'keep' })
    expect(disabled.tokenUsage).toEqual({ status: 'disabled' })
    expect(JSON.parse(readFileSync(paths.config, 'utf8'))).toMatchObject({ tokenUsage: false })
    bind({ preserveConfig: true, version: '9.9.9' })
    expect(readSettings(paths).env).toEqual({ OTHER: 'keep' })
    const { checks } = await diagnoseGlobal({ homeDir, dataRoot, platform: 'linux' })
    const check = checks.find((item) => item.name === 'token-usage')
    expect(check?.ok, check?.detail).toBe(true)
    expect(check?.detail).toContain('disabled')
  })

  it('restores token usage on an explicit default bind', () => {
    const paths = seedSettings({})
    bind({ tokenUsage: false })
    bind({ tokenUsage: true })
    expect(readSettings(paths).env).toEqual(TOKEN_ENV)
    expect(JSON.parse(readFileSync(paths.config, 'utf8'))).not.toHaveProperty('tokenUsage')
  })

  it('unbind removes only the managed values it still owns', () => {
    const paths = seedSettings({ env: { OTHER: 'keep' } })
    bind()
    writeFileSync(paths.claudeSettings, JSON.stringify({ ...readSettings(paths), env: { ...TOKEN_ENV, OTHER: 'keep', OTEL_LOGS_EXPORTER: 'console' } }))
    unbindGlobal({ homeDir, dataRoot, platform: 'linux' })
    expect(readSettings(paths).env).toEqual({ OTHER: 'keep', OTEL_LOGS_EXPORTER: 'console' })
  })

  it('follows a custom port and moves a managed endpoint when the port changes', () => {
    const paths = seedSettings({})
    expect(bind({ port: 5000 }).tokenUsage).toEqual({ status: 'managed', endpoint: 'http://127.0.0.1:5000/api/token-usage/otlp/v1/logs' })
    bind({ port: 5001 })
    expect(readSettings(paths).env?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe('http://127.0.0.1:5001/api/token-usage/otlp/v1/logs')
    expect(TOKEN_KEYS.filter((key) => key in (readSettings(paths).env ?? {}))).toEqual(TOKEN_KEYS)
    expect(() => bind({ port: 70_000 })).toThrow(/invalid port/)
  })

  it('leaves the env block alone when claude-code is not a target', () => {
    const paths = seedSettings({ env: { OTHER: 'keep' } })
    const result = bind({ targets: ['opencode'] })
    expect(result.tokenUsage).toBeUndefined()
    expect(readSettings(paths).env).toEqual({ OTHER: 'keep' })
    expect(existsSync(join(dataRoot, 'install.json'))).toBe(true)
  })
})
