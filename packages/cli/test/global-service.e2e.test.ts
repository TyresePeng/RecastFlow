import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bindGlobal } from '../src/global-install.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const serverEntry = resolve(here, '../../server/dist/global.js')
let root: string
let dataRoot: string
let servicePid: number | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-global-e2e-'))
  dataRoot = join(root, 'data')
})

afterEach(async () => {
  if (servicePid !== undefined) {
    try { process.kill(servicePid, 'SIGTERM') } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
    try { process.kill(servicePid, 'SIGKILL') } catch {}
  }
  rmSync(root, { recursive: true, force: true })
})

async function waitForRuntime(): Promise<{ pid: number; port: number }> {
  const file = join(dataRoot, 'runtime.json')
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const runtime = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; port: number }
        const response = await fetch(`http://127.0.0.1:${runtime.port}/api/health`)
        if (response.ok) return runtime
      } catch {}
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
  throw new Error('global service did not become healthy')
}

describe('global recorder to server (e2e)', () => {
  it('persists first, lazily starts one server, and exposes cross-session aggregation', async () => {
    const homeDir = join(root, 'home')
    const project = join(root, 'new-project')
    mkdirSync(project, { recursive: true })
    const { paths } = bindGlobal({ homeDir, dataRoot, serverEntry, platform: 'linux' })
    const record = (sessionId: string) => spawnSync(process.execPath, [paths.recorder, 'claude'], {
      input: JSON.stringify({
        session_id: sessionId,
        cwd: project,
        hook_event_name: 'PreToolUse',
        tool_name: 'Read',
        tool_input: { file_path: join(project, 'README.md') },
      }),
      cwd: project,
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_PORT: '0' },
    })
    const first = record('first')
    expect(first.status, first.stderr).toBe(0)
    expect(existsSync(join(dataRoot, 'projects'))).toBe(true)
    const runtime = await waitForRuntime()
    servicePid = runtime.pid

    const second = record('second')
    expect(second.status, second.stderr).toBe(0)
    const url = `http://127.0.0.1:${runtime.port}`
    const deadline = Date.now() + 5_000
    let sessions: Array<{ id: string; projectId: string; projectName: string }> = []
    while (Date.now() < deadline) {
      sessions = await (await fetch(`${url}/api/sessions`)).json() as typeof sessions
      if (sessions.length === 2) break
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    expect(sessions.map((session) => session.id).sort()).toEqual(['first', 'second'])
    expect(sessions[0].projectName).toBe('new-project')
    expect(sessions[0].projectId).toMatch(/^new-project-[a-f0-9]{10}$/)
    expect((await (await fetch(`${url}/api/health`)).json() as { pid: number }).pid).toBe(runtime.pid)
    expect(existsSync(join(project, '.caesarflow'))).toBe(false)
  }, 20_000)

  // unbind 与 recorder 自解绑都会删除 runtime/service.mjs：由它唤起的后台服务必须
  // 随之退出，卸载后不留残留进程。
  it('exits the recorder-started service once its launcher is removed', async () => {
    const homeDir = join(root, 'home')
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    bindGlobal({ homeDir, dataRoot, serverEntry, platform: 'linux' })
    const first = spawnSync(process.execPath, [join(dataRoot, 'runtime', 'recorder.mjs'), 'claude'], {
      input: JSON.stringify({ session_id: 'launcher', cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } }),
      cwd: project, encoding: 'utf8', timeout: 5_000,
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_PORT: '0' },
    })
    expect(first.status, first.stderr).toBe(0)
    const runtime = await waitForRuntime()
    servicePid = runtime.pid

    rmSync(join(dataRoot, 'runtime', 'service.mjs'), { force: true })
    const deadline = Date.now() + 10_000
    let alive = true
    while (alive && Date.now() < deadline) {
      try { process.kill(runtime.pid, 0) } catch { alive = false }
      if (alive) await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    expect(alive).toBe(false)
    // 已退出的服务不能再按 pid 结束：系统可能已把这个 pid 分配给无关进程
    servicePid = undefined
    expect(existsSync(join(dataRoot, 'runtime.json'))).toBe(false)
    expect(existsSync(join(dataRoot, 'server.lock'))).toBe(false)
  }, 30_000)
})
