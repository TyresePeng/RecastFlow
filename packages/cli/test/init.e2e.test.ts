import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../src/index.ts')
const tsxBin = resolve(here, '../node_modules/.bin/tsx')

function run(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(tsxBin, [cli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (e: unknown) {
    const err = e as { status: number; stdout: string; stderr: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

// caesarflow init 端到端测试。TTY 交互向导路径（multiselect/select提问、
// 写盘后"Deploy now?"确认）无法在 e2e 复现——子进程 stdin 已是 'ignore'，
// 模拟不了 TTY；init 落盘后复用的 runDeploy 链路已由 deploy e2e 全覆盖。
// 此用例钉住非交互分支：无 TTY 时明确拒绝并 exit 1，绝不猜测执行。
describe('caesarflow init (e2e)', () => {
  it('init requires a TTY', () => {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-init-'))
    try {
      const r = run(['init'], root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('interactive')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
