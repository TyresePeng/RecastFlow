import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../src/index.ts')
const tsxBin = resolve(here, '../node_modules/.bin/tsx')
const repoRoot = resolve(here, '../../../')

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

// 每个用例独立 mkdtemp 项目根：deploy/rollback 会真实写盘，互相不能污染；
// 仓库内 example.cf.yaml 原样拷入，保持与真实用户项目一致的相对路径
function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'caesarflow-deploy-'))
  mkdirSync(join(root, 'pipelines'), { recursive: true })
  const example = readFileSync(join(repoRoot, 'pipelines/example.cf.yaml'), 'utf8')
  writeFileSync(join(root, 'pipelines/example.cf.yaml'), example)
  return root
}

// caesarflow deploy / rollback 端到端测试：不经 mock，直接以 tsx 起真实 CLI
// 进程，在临时项目根里走完「编译 → diff 预览 → 确认 → 写盘 → 备份 → 回滚」全链路
describe('caesarflow deploy (e2e)', () => {
  it('deploys to all pipeline targets with --yes', () => {
    const root = makeProject()
    try {
      const r = run(['deploy', 'pipelines/example.cf.yaml', '--yes'], root)
      expect(r.status).toBe(0)
      expect(existsSync(join(root, '.claude/agents/specify.md'))).toBe(true)
      expect(existsSync(join(root, '.claude/commands/pipeline-feature-dev.md'))).toBe(true)
      expect(existsSync(join(root, '.opencode/agent/specify.md'))).toBe(true)
      expect(r.stdout).toContain('claude-code')
      expect(r.stdout).toContain('opencode')
      expect(r.stdout).toContain('create')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('second deploy reports unchanged; tampered file gets backed up and rollback restores it', () => {
    const root = makeProject()
    try {
      // 首次部署：全新创建
      const first = run(['deploy', 'pipelines/example.cf.yaml', '--yes'], root)
      expect(first.status).toBe(0)
      // 二次部署：内容一致 → 全部 unchanged，无 create/modify 动作
      const second = run(['deploy', 'pipelines/example.cf.yaml', '--yes'], root)
      expect(second.status).toBe(0)
      expect(second.stdout).toContain('unchanged')
      expect(second.stdout).not.toContain('create')
      // 篡改已部署文件后重部署：diff 报 modify，写盘前备份旧值（篡改版），
      // 再用编译产物覆盖 → 磁盘上篡改内容被清除
      const agent = join(root, '.claude/agents/specify.md')
      writeFileSync(agent, readFileSync(agent, 'utf8') + 'tampered')
      const third = run(['deploy', 'pipelines/example.cf.yaml', '--yes'], root)
      expect(third.status).toBe(0)
      expect(third.stdout).toContain('backup')
      expect(readFileSync(agent, 'utf8')).not.toContain('tampered')
      // 回滚 = 撤销最近一次部署：还原部署前磁盘状态（含篡改版 specify.md）。
      // 语义与 core/deploy.test.ts 的 chained-rollback 用例一致：备份即部署前
      // 现场，restore 原样取回
      const rb = run(['rollback'], root)
      expect(rb.status).toBe(0)
      expect(readFileSync(agent, 'utf8')).toContain('tampered')
      expect(rb.stdout).toContain('restored')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects target not in pipeline.targets', () => {
    const root = makeProject()
    try {
      const r = run(['deploy', 'pipelines/example.cf.yaml', '--yes', '--targets', 'foo'], root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('not in pipeline targets')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('blocks deploy when template missing', () => {
    const root = makeProject()
    try {
      const ghost = readFileSync(join(here, 'fixtures/ghost.cf.yaml'), 'utf8')
      writeFileSync(join(root, 'pipelines/ghost.cf.yaml'), ghost)
      const r = run(['deploy', 'pipelines/ghost.cf.yaml', '--yes'], root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('missing template')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // 交互取消路径（TTY 里选 no / Ctrl-C / esc）无法在 e2e 复现（子进程 stdin
  // 已是 'ignore'，模拟不了 TTY）；isCancel 守卫由代码检视覆盖：
  // @clack/prompts dist/index.d.mts:337 confirm 返回
  // Promise<boolean | typeof CANCEL_SYMBOL>，CANCEL_SYMBOL 是 truthy symbol，
  // 只判 !ok 会漏掉取消继续写盘（v1.9.0 实测）。此用例钉住非交互分支：
  // 无 --yes 且 stdin 非 TTY → 明确提示放弃、零落盘、exit 1——要求的工作
  // 没有发生，CI 必须能看到失败
  it('aborts without writing when stdin is non-interactive and --yes is absent', () => {
    const root = makeProject()
    try {
      const r = run(['deploy', 'pipelines/example.cf.yaml'], root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('aborted')
      expect(existsSync(join(root, '.claude'))).toBe(false)
      expect(existsSync(join(root, '.opencode'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // --targets 子集：只编译/写盘请求的 target，其余 target 零接触
  it('deploys only the requested target subset with --targets', () => {
    const root = makeProject()
    try {
      const r = run(['deploy', 'pipelines/example.cf.yaml', '--yes', '--targets', 'claude-code'], root)
      expect(r.status).toBe(0)
      expect(existsSync(join(root, '.claude/agents/specify.md'))).toBe(true)
      expect(existsSync(join(root, '.opencode'))).toBe(false)
      expect(r.stdout).toContain('claude-code')
      expect(r.stdout).not.toContain('opencode')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rollback with no backup exits 0 with message', () => {
    const root = makeProject()
    try {
      const r = run(['rollback'], root)
      expect(r.status).toBe(0)
      expect(r.stdout).toMatch(/nothing/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
