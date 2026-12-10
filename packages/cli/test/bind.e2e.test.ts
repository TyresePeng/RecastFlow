import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../dist/index.js')
const projectRoot = resolve(here, '../../../')
const TOKEN_KEYS = ['CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']

// 子进程以 pipe 捕获输出；exit 1 时 execFileSync 抛错，从异常对象中取 status/stdout/stderr
function run(args: string[], env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cli, ...args], { cwd: projectRoot, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (e: unknown) {
    const err = e as { status: number; stdout: string; stderr: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

describe('recastflow bind --global (e2e)', () => {
  let home: string
  let env: NodeJS.ProcessEnv
  let settingsFile: string
  const envBlock = (): Record<string, string> =>
    (JSON.parse(readFileSync(settingsFile, 'utf8')) as { env?: Record<string, string> }).env ?? {}

  // darwin 的 bind 会调用真实 launchctl，这里不注入隔离，故只在其余平台运行
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cf-bind-e2e-'))
    env = { ...process.env, HOME: home, USERPROFILE: home, CAESARFLOW_HOME: join(home, 'data') }
    settingsFile = join(home, '.claude', 'settings.json')
  })
  afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  it.skipIf(process.platform === 'darwin')('configures Claude Code token usage and honours the opt-out and port flags', () => {
    const bound = run(['bind', '--global'], env)
    expect(bound.status, bound.stderr).toBe(0)
    expect(bound.stdout).toContain('token usage: Claude Code reports to http://127.0.0.1:4317/api/token-usage/otlp/v1/logs')
    expect(envBlock()).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:4317/api/token-usage/otlp/v1/logs',
    })

    const disabled = run(['bind', '--global', '--no-token-usage', '--port', '5000'], env)
    expect(disabled.status, disabled.stderr).toBe(0)
    expect(disabled.stdout).toContain('token usage: disabled')
    expect(TOKEN_KEYS.filter((key) => key in envBlock())).toEqual([])

    const moved = run(['bind', '--global', '--port', '5000'], env)
    expect(moved.stdout).toContain('http://127.0.0.1:5000/api/token-usage/otlp/v1/logs')

    const invalid = run(['bind', '--global', '--port', 'abc'], env)
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toContain('invalid port')

    const unbound = run(['unbind', '--global'], env)
    expect(unbound.status, unbound.stderr).toBe(0)
    expect(TOKEN_KEYS.filter((key) => key in envBlock())).toEqual([])
    expect(existsSync(join(home, 'data', 'install.json'))).toBe(false)
  })
})
