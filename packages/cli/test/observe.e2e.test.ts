/**
 * observe 命令端到端（真进程 tsx 直跑 src/index.ts）。
 *
 * 前置条件：cli e2e 经包 main 解析依赖 @caesarflow/adapters 的 **dist 产物**——
 * 改 adapters 源码后须先 `pnpm build` 再跑本文件（根 `pnpm test` 的
 * `pnpm -r build && vitest run` 已保证顺序；全新 clone 直接单包跑会假失败）。
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// observe 端到端测试：observe 无交互分支（无 confirm），tsx 子进程直跑命令，
// 在临时项目根里走完「--targets 解析 → 安装钩子 → 结果呈现」全链路
describe('caesarflow observe (e2e)', () => {
  it('installs monitoring for both targets by default, without creating pipelines/', () => {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-observe-'))
    try {
      const r = run(['observe'], root)
      expect(r.status).toBe(0)
      expect(existsSync(join(root, '.claude/hooks/caesarflow-report.mjs'))).toBe(true)
      expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
      expect(existsSync(join(root, '.caesarflow'))).toBe(true)
      expect(existsSync(join(root, 'pipelines'))).toBe(false)
      expect(r.stdout).toContain('claude-code')
      expect(r.stdout).toContain('opencode')
      expect(r.stdout).toContain('Monitoring enabled')
      expect(r.stdout).toContain('caesarflow ui')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('is idempotent: rerun reports unchanged and still exits 0', () => {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-observe-'))
    try {
      expect(run(['observe'], root).status).toBe(0)
      const second = run(['observe'], root)
      expect(second.status).toBe(0)
      expect(second.stdout).toContain('unchanged')
      expect(second.stdout).toContain('Monitoring enabled')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects unknown targets with exit 1 and zero side effects', () => {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-observe-'))
    try {
      const r = run(['observe', '--targets', 'cursor'], root)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('cursor')
      expect(existsSync(join(root, '.claude'))).toBe(false)
      expect(existsSync(join(root, '.opencode'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('honors a single-target subset via --targets', () => {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-observe-'))
    try {
      const r = run(['observe', '--targets', 'opencode'], root)
      expect(r.status).toBe(0)
      expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
      expect(existsSync(join(root, '.claude'))).toBe(false)
      expect(r.stdout).not.toContain('claude-code')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// deploy 语义统一（安装即监控）：deploy 成功写盘后必须提示监控已随部署开启；
// 幂等重跑（全 unchanged）走 "nothing to deploy" 早退分支，不追加该行
describe('caesarflow deploy monitoring notice (e2e)', () => {
  function makeProject(): string {
    const root = mkdtempSync(join(tmpdir(), 'caesarflow-depmon-'))
    mkdirSync(join(root, 'pipelines'), { recursive: true })
    return root
  }

  it('deploy success output mentions that monitoring is enabled', () => {
    const repoRoot = resolve(here, '../../../')
    const root = makeProject()
    try {
      const example = readFileSync(join(repoRoot, 'pipelines/example.cf.yaml'), 'utf8')
      writeFileSync(join(root, 'pipelines/example.cf.yaml'), example)
      const r = run(['deploy', 'pipelines/example.cf.yaml', '--yes'], root)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('deployed')
      expect(r.stdout).toContain('Monitoring enabled')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
