import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../src/index.ts')
const tsxBin = resolve(here, '../node_modules/.bin/tsx')

// 子进程以 pipe 捕获输出；exit 1 时 execFileSync 抛错，从异常对象中取回
// status/stdout/stderr，让非零退出像正常结果一样可断言
function run(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(tsxBin, [cli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (e: unknown) {
    const err = e as { status: number; stdout: string; stderr: string }
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

// caesarflow validate 端到端测试：不经 mock，直接以 tsx 起真实 CLI 进程，
// 断言退出码与 stdout/stderr 流向（结果走 stdout，问题走 stderr）
describe('caesarflow validate (e2e)', () => {
  const projectRoot = resolve(here, '../../../')

  it('exits 0 and prints OK for valid pipeline', () => {
    const r = run(['validate', 'pipelines/example.cf.yaml'], projectRoot)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('OK')
  })

  it('exits 1 with issues for a broken pipeline', () => {
    const bad = resolve(here, 'fixtures/broken.cf.yaml')
    const r = run(['validate', bad], projectRoot)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('INVALID')
    expect(r.stderr).toContain('CYCLE')
  })

  // 读失败分支：文件不存在 → exit 1 + stderr "cannot read file"
  it('exits 1 with cannot-read-file for a missing pipeline', () => {
    const r = run(['validate', 'nope/missing.cf.yaml'], projectRoot)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('cannot read file')
  })
})
