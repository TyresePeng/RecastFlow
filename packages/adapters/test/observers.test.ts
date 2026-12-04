import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline, Target } from '@tyrese_guo_peng/recastflow-core'
import { CLAUDE_SETTINGS_PATH, claudeCodeAdapter, opencodeAdapter } from '../src/index.js'
import { installObservers, planObservers } from '../src/flow.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-observers-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** 各 target 的 observe 安装产物路径（与 compile 里 hooks/插件段一一对应）。 */
const OBSERVER_PATHS: Record<Target, string[]> = {
  'claude-code': ['.claude/hooks/caesarflow-report.mjs', CLAUDE_SETTINGS_PATH],
  opencode: ['.opencode/plugins/caesarflow.ts'],
}

/** 最小双 target pipeline：编译产物里的 hooks/插件段 = deploy 安装段的基准。 */
const minimalPipeline = (): Pipeline => {
  const loaded = loadPipeline([
    'apiVersion: caesarflow/v1',
    'name: obs',
    'targets: [claude-code, opencode]',
    'nodes:',
    '  - id: a',
    '    type: agent',
    '    template: spec-writer',
    'edges: []',
  ].join('\n'))
  if (!loaded.ok) throw new Error(loaded.error)
  return loaded.pipeline
}

describe('planObservers', () => {
  it('rejects unknown targets as invalid-targets (zero side effects)', () => {
    const r = planObservers(root, ['nonsense'])
    expect(r.status).toBe('invalid-targets')
    if (r.status !== 'invalid-targets') return
    expect(r.error).toContain('nonsense')
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.opencode'))).toBe(false)
  })
  it('plans both targets by default (empty targets = all), with exactly the observer artifact paths', () => {
    const r = planObservers(root, [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.plans.map(p => p.target)).toEqual(['claude-code', 'opencode'])
    for (const p of r.plans) {
      expect(p.files.map(f => f.path)).toEqual(OBSERVER_PATHS[p.target])
      expect(p.counts.create).toBe(OBSERVER_PATHS[p.target].length)
    }
  })
  // 「安装即监控」单一来源钉：observe 安装产物必须与 deploy 编译产物里的
  // hooks/插件段逐字节一致——两处只要有一处漂移（改了脚本忘同步），此断言即红
  it('observer artifacts are byte-identical to the install segment of deploy compile output', () => {
    const pipeline = minimalPipeline()
    const deployed = {
      'claude-code': claudeCodeAdapter.compile(pipeline, root),
      opencode: opencodeAdapter.compile(pipeline, root),
    }
    const r = planObservers(root, [])
    if (r.status === 'invalid-targets') throw new Error('unexpected invalid-targets')
    for (const p of r.plans) {
      for (const f of p.files) {
        // 全新 root 无既有 settings.json → 合并写为恒等（null existing → verbatim）
        const fromDeploy = deployed[p.target].find(d => d.path === f.path)
        expect(fromDeploy, `deploy compile must produce ${f.path}`).toBeDefined()
        expect(f.content).toBe(fromDeploy?.content)
      }
    }
  })
  // 反向钉：deploy compile 输出里凡不是 pipeline 产物（agents/skills/commands）
  // 的文件，必须全部是已注册的 observer artifact——防止未来有人绕过
  // observerArtifacts() 直接往 compile 里追加安装段文件（那样 observe 会
  // 静默漏装，正向断言抓不到）
  it('deploy compile output contains no unregistered install-segment files', () => {
    const pipeline = minimalPipeline()
    const deployed = {
      'claude-code': claudeCodeAdapter.compile(pipeline, root),
      opencode: opencodeAdapter.compile(pipeline, root),
    }
    for (const [target, files] of Object.entries(deployed)) {
      const observerPaths = OBSERVER_PATHS[target as Target]
      const extras = files.filter(f => !observerPaths.includes(f.path))
      for (const f of extras) {
        expect(
          PIPELINE_ARTIFACT_PREFIXES.some(prefix => f.path.startsWith(prefix)),
          `${f.path} is neither a pipeline artifact nor a registered observer artifact`,
        ).toBe(true)
      }
    }
  })
})

/** pipeline 产物的路径前缀全集（compile 除 hooks/插件安装段外的全部输出类别）。 */
const PIPELINE_ARTIFACT_PREFIXES = [
  '.claude/agents/',
  '.claude/skills/',
  '.claude/commands/',
  '.opencode/agent/',
  '.opencode/commands/',
]

describe('installObservers', () => {
  it('installs hooks for both targets and creates the .caesarflow runtime dir', () => {
    const r = installObservers(root, [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.executed.map(e => e.target)).toEqual(['claude-code', 'opencode'])
    expect(r.executed.every(e => e.written > 0)).toBe(true)
    expect(existsSync(join(root, '.claude/hooks/caesarflow-report.mjs'))).toBe(true)
    expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
    // 观察模式的运行时标记目录：hook emitter 的会话落点，安装即就位
    expect(existsSync(join(root, '.caesarflow'))).toBe(true)
    const settings = JSON.parse(readFileSync(join(root, CLAUDE_SETTINGS_PATH), 'utf8')) as {
      hooks?: Record<string, unknown>
    }
    expect(settings.hooks?.PreToolUse).toBeDefined()
    expect(settings.hooks?.PostToolUse).toBeDefined()
  })
  it('preserves user keys in an existing settings.json (same merge semantics as deploy)', () => {
    mkdirAndWrite(join(root, CLAUDE_SETTINGS_PATH), JSON.stringify({ model: 'opus' }, null, 2))
    const r = installObservers(root, ['claude-code'])
    expect(r.status).toBe('planned')
    const onDisk = readFileSync(join(root, CLAUDE_SETTINGS_PATH), 'utf8')
    expect(onDisk).toContain('"model": "opus"')
    expect(onDisk).toContain('caesarflow-report.mjs')
  })
  it('is idempotent: rerun reports unchanged and writes nothing (no backup churn)', () => {
    const first = installObservers(root, [])
    if (first.status !== 'planned') throw new Error(`expected planned, got ${first.status}`)
    const second = installObservers(root, [])
    expect(second.status).toBe('unchanged')
    if (second.status === 'invalid-targets') return
    expect(second.executed.every(e => e.written === 0)).toBe(true)
    expect(second.executed.every(e => e.backupDir === null)).toBe(true)
  })
  // 监控标记（.caesarflow/）只为 ui 注册可见性服务，不是功能前提——标记
  // 丢失 + 根只读（只读挂载/受限 CI）时重跑仍须成功：安装本身成功就算
  // 成功，mkdir 失败被吞掉，绝不向外抛错（T3 语义：unchanged 重跑不要求
  // 项目根可写）
  it('succeeds on a read-only root when all artifacts are unchanged (best-effort marker, mkdir failure swallowed)', () => {
    installObservers(root, [])
    rmSync(join(root, '.caesarflow'), { recursive: true, force: true }) // 模拟标记丢失
    chmodSync(root, 0o555) // 模拟只读挂载：mkdir/写均失败
    try {
      const r = installObservers(root, [])
      expect(r.status).toBe('unchanged')
      if (r.status === 'invalid-targets') return
      expect(r.executed.every(e => e.written === 0)).toBe(true)
    } finally {
      chmodSync(root, 0o755) // 还原权限，afterEach 的 rmSync 才能清理
    }
  })
  // 吞错契约钉死（见 flow.ts 安装注释）：.caesarflow 被同名**文件**占位是
  // 唯一被静默掩盖的真实误配置形态（钩子已装但项目永不自动注册、hook 写
  // 会话也失败）——即便如此，安装本身仍必须成功（best-effort 标记不拖垮
  // 一次本已成功的安装，注册语义由 hasProjectMarker 的目录形状判定收敛）
  it('still succeeds when .caesarflow is occupied by a same-named file (misconfiguration tolerated, install untouched)', () => {
    writeFileSync(join(root, '.caesarflow'), 'file, not a dir')
    const r = installObservers(root, [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.executed.every(e => e.written > 0)).toBe(true)
    expect(existsSync(join(root, '.claude/hooks/caesarflow-report.mjs'))).toBe(true)
    expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
    // 文件占位不被改名/删除：标记修复是用户的事，安装绝不越权清理
    expect(statSync(join(root, '.caesarflow')).isDirectory()).toBe(false)
  })
  // 观察模式与编排模式的唯一安装差异：不建 pipelines/、不落 agent/skill/command
  // 产物——只装钩子，图从实际行为生长
  it('never creates pipelines/ or pipeline artifacts (observe installs hooks only)', () => {
    installObservers(root, [])
    expect(existsSync(join(root, 'pipelines'))).toBe(false)
    expect(existsSync(join(root, '.claude/agents'))).toBe(false)
    expect(existsSync(join(root, '.claude/skills'))).toBe(false)
    expect(existsSync(join(root, '.claude/commands'))).toBe(false)
    expect(existsSync(join(root, '.opencode/agent'))).toBe(false)
    expect(existsSync(join(root, '.opencode/commands'))).toBe(false)
  })
  it('single-target subset touches only the requested CLI', () => {
    const r = installObservers(root, ['opencode'])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.plans.map(p => p.target)).toEqual(['opencode'])
    expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
    expect(existsSync(join(root, '.claude'))).toBe(false)
  })
})

function mkdirAndWrite(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}
