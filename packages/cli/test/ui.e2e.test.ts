import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../dist/index.js')

// ui 是常驻进程：不能像 deploy e2e 那样 execFileSync 等退出——spawn 拿到
// 子进程句柄，读流抓 URL 行、发信号、竞速等退出码
function spawnUi(args: string[], cwd: string): {
  child: ReturnType<typeof spawn>
  stdout: () => string
  stderr: () => string
} {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => {
    out += c
  })
  child.stderr?.on('data', (c: string) => {
    err += c
  })
  return { child, stdout: () => out, stderr: () => err }
}

// 轮询直到累计文本匹配 pattern；超时抛错并附最后输出（诊断噪音收敛到一处）
async function waitForMatch(text: () => string, pattern: RegExp, timeoutMs: number): Promise<RegExpMatchArray> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const m = text().match(pattern)
    if (m) return m
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${pattern}\nlast output: ${text()}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

// 退出码竞速：信号后 timeoutMs 内必须退出，否则测试直接失败（僵尸服务比
// 慢服务更严重——挂着的 chokidar/心跳句柄说明优雅关闭没闭环）
async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode
  let timer: NodeJS.Timeout | undefined
  const code = await Promise.race([
    new Promise<number | null>((resolve) => {
      child.once('exit', (c) => resolve(c))
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`process did not exit within ${timeoutMs}ms`)), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
  return code
}

describe('recastflow ui (e2e)', () => {
  it('starts server, serves API on the printed port and terminates on SIGTERM', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recastflow-ui-'))
    const { child, stdout } = spawnUi(['ui', '--port', '0', '--no-open'], root)
    try {
      // tmp 项目无 pipelines 目录 → /api/pipelines 应得空数组（200）
      const m = await waitForMatch(stdout, /http:\/\/127\.0\.0\.1:(\d+)/, 10_000)
      const port = Number(m[1])
      const res = await fetch(`http://127.0.0.1:${port}/api/pipelines`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([])
      child.kill('SIGTERM')
      const code = await waitForExit(child, 5_000)
      // Windows SIGTERM is forced termination; graceful shutdown is covered by server.close tests.
      if (process.platform === 'win32') expect(child.signalCode).toBe('SIGTERM')
      else expect(code).toBe(0)
    } finally {
      child.kill('SIGKILL')
      await waitForExit(child, 5_000)
      rmSync(root, { recursive: true, force: true })
    }
  })

  // 端口占用：第二个实例必须一行 error 退出 1（EADDRINUSE），不吐堆栈
  it('exits 1 with a concise error when the port is already in use', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recastflow-ui-'))
    const { createServer } = await import('node:http')
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as { port: number }).port
    const { child, stderr } = spawnUi(['ui', '--port', String(port), '--no-open'], root)
    try {
      expect(await waitForExit(child, 10_000)).toBe(1)
      expect(stderr()).toContain('EADDRINUSE')
    } finally {
      child.kill('SIGKILL')
      blocker.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
