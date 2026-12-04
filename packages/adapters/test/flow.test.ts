import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'
import { executePlans, makeDeployFlow, planDeploy } from '../src/flow.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '../../../')

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-flow-'))
  mkdirSync(join(root, 'pipelines'), { recursive: true })
  writeFileSync(join(root, 'pipelines/example.cf.yaml'), readFileSync(join(repoRoot, 'pipelines/example.cf.yaml'), 'utf8'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const exampleYaml = () => readFileSync(join(root, 'pipelines/example.cf.yaml'), 'utf8')

// 两个互不相连的 agent 节点：loadPipeline 放行但带 ORPHAN_NODE warning
// （单节点图豁免孤儿检测，故必须两节点）。warnings 透传 / 不变量用例共用
const ORPHAN_YAML = [
  'apiVersion: caesarflow/v1',
  'name: orphan',
  'targets: [claude-code]',
  'nodes:',
  '  - id: a',
  '    type: agent',
  '    template: spec-writer',
  '  - id: b',
  '    type: agent',
  '    template: planner',
  'edges: []',
].join('\n')

function load(yaml: string): Pipeline {
  const loaded = loadPipeline(yaml)
  if (!loaded.ok) throw new Error(loaded.error)
  return loaded.pipeline
}

describe('planDeploy', () => {
  it('plans all pipeline targets without writing', () => {
    const r = makeDeployFlow(root, exampleYaml(), [])
    if (r.status !== 'planned') throw new Error(`expected planned, got ${r.status}`)
    expect(r.plans).toHaveLength(2)
    expect(r.plans.map((p) => p.target)).toEqual(['claude-code', 'opencode'])
    for (const p of r.plans) {
      expect(p.files.length).toBeGreaterThan(0)
      expect(p.diffs).toHaveLength(p.files.length)
      expect(p.counts.create + p.counts.modify + p.counts.unchanged).toBe(p.files.length)
    }
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.opencode'))).toBe(false)
  })

  it('invalid target is rejected', () => {
    const pipeline = load(exampleYaml())
    const r = planDeploy(root, pipeline, ['foo'])
    expect(r.status).toBe('invalid-targets')
    if (r.status !== 'invalid-targets') return
    expect(r.error).toContain('not in pipeline targets')
  })

  it('missing templates block planning', () => {
    const yaml = [
      'apiVersion: caesarflow/v1',
      'name: ghost',
      'targets: [claude-code]',
      'nodes:',
      '  - id: a',
      '    type: agent',
      '    template: ghost-template',
      'edges: []',
    ].join('\n')
    const r = makeDeployFlow(root, yaml, [])
    expect(r.status).toBe('missing-templates')
    if (r.status !== 'missing-templates') return
    expect(r.issues).toEqual([{ node: 'a', template: 'ghost-template' }])
  })

  it('invalid dsl surfaces as invalid-dsl', () => {
    const r = makeDeployFlow(root, 'not: yaml: [', [])
    expect(r.status).toBe('invalid-dsl')
    if (r.status !== 'invalid-dsl') return
    expect(r.error.length).toBeGreaterThan(0)
  })

  it('unchanged pipelines plan as unchanged', () => {
    const pipeline = load(exampleYaml())
    const first = planDeploy(root, pipeline, [])
    if (first.status !== 'planned') throw new Error(`expected planned, got ${first.status}`)
    executePlans(root, first.plans)
    const second = planDeploy(root, pipeline, [])
    expect(second.status).toBe('unchanged')
    if (second.status !== 'unchanged') return
    expect(second.plans).toHaveLength(2)
    for (const p of second.plans) {
      expect(p.counts.create).toBe(0)
      expect(p.counts.modify).toBe(0)
      expect(p.write).toHaveLength(0)
    }
  })

  it('executePlans writes and returns backup', () => {
    const pipeline = load(exampleYaml())
    const first = planDeploy(root, pipeline, [])
    if (first.status !== 'planned') throw new Error(`expected planned, got ${first.status}`)
    executePlans(root, first.plans)
    const agent = join(root, '.claude/agents/specify.md')
    writeFileSync(agent, readFileSync(agent, 'utf8') + 'tampered')
    const second = planDeploy(root, pipeline, [])
    if (second.status !== 'planned') throw new Error(`expected planned, got ${second.status}`)
    const results = executePlans(root, second.plans)
    const cc = results.find((r) => r.target === 'claude-code')
    const oc = results.find((r) => r.target === 'opencode')
    expect(cc?.written).toBeGreaterThan(0)
    expect(cc?.backupDir).toBeTruthy()
    expect(oc?.written).toBe(0)
    expect(oc?.backupDir).toBeNull()
    expect(readFileSync(agent, 'utf8')).not.toContain('tampered')
  })

  it('warnings pass through', () => {
    const r = makeDeployFlow(root, ORPHAN_YAML, [])
    if (r.status !== 'planned') throw new Error(`expected planned, got ${r.status}`)
    expect(r.warnings.some((w) => w.code === 'ORPHAN_NODE')).toBe(true)
  })

  // —— 契约钉子（评审补充）：抛错契约 / 校验优先级 / warnings 不变量 ——

  // compile 期的路径安全闸门（assertSafeSegment）对调用方是"抛错"契约：
  // skill 编译产物路径 .claude/skills/<template>/SKILL.md 直接取 template 名，
  // 含 '/' 的模板名（即使已在项目目录落盘、能过 checkTemplates）编译必炸——
  // flow 层不吞异常，调用方（cli/server）必须自行 try/catch
  it('planDeploy throws on unsafe compiled path; caller must catch', () => {
    mkdirSync(join(root, '.claude/skills/a/b'), { recursive: true })
    writeFileSync(join(root, '.claude/skills/a/b/SKILL.md'), '---\n---\n')
    const pipeline: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'unsafe-path', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'a/b' }], edges: [],
    }
    expect(() => planDeploy(root, pipeline, ['claude-code'])).toThrow(/not a safe/)
  })

  // 校验优先级契约：targets 子集校验先于模板闸门（planDeploy 内的固定顺序），
  // 双重非法时以 invalid-targets 短路——server 侧错误分类依赖此顺序
  it('invalid targets short-circuit before template check', () => {
    const pipeline: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'ghost', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'ghost' }], edges: [],
    }
    const r = planDeploy(root, pipeline, ['foo'])
    expect(r.status).toBe('invalid-targets')
  })

  // 不变量契约：warnings 只能来自 yaml 文本解析（loader），planDeploy 直调
  // （不经过文本）恒返回 warnings: []——server 若需 warnings 必须走 makeDeployFlow
  it('planDeploy (direct) returns warnings: []', () => {
    const pipeline = load(ORPHAN_YAML)
    const r = planDeploy(root, pipeline, [])
    if (r.status !== 'planned') throw new Error(`expected planned, got ${r.status}`)
    expect(r.warnings).toEqual([])
  })

  // 用户级部署（deployRoot 给定）：产物路径映射到用户目录、托管观察产物剔除、
  // diff/落盘以 deployRoot 为根——项目根（库根）只作模板/读取源，绝不被写入
  it('user-scope deploy maps paths to user dirs, drops managed files and diffs against deployRoot', () => {
    const pipeline = load(exampleYaml())
    const deployRoot = mkdtempSync(join(tmpdir(), 'cf-deploy-home-'))
    try {
      const r = planDeploy(root, pipeline, [], { deployRoot })
      if (r.status !== 'planned') throw new Error(`expected planned, got ${r.status}`)
      for (const p of r.plans) {
        for (const f of p.files) {
          if (p.target === 'opencode') {
            expect(f.path.startsWith('.config/opencode/')).toBe(true)
            expect(f.path.startsWith('.opencode/')).toBe(false)
            expect(f.path).not.toContain('plugins/caesarflow.ts')
          } else {
            expect(f.path.startsWith('.claude/settings.json') || f.path.startsWith('.claude/hooks/')).toBe(false)
          }
        }
      }
      // diff 针对 deployRoot：全新目录 → 全部 create
      const opencode = r.plans.find((p) => p.target === 'opencode')
      if (!opencode || opencode.files.length === 0) throw new Error('expected opencode artifacts')
      expect(opencode.counts.create).toBe(opencode.files.length)
      // 实写：产物落在 deployRoot，项目根零写入（库根只读纪律）
      const results = executePlans(deployRoot, r.plans)
      for (const f of opencode.files) expect(existsSync(join(deployRoot, f.path))).toBe(true)
      expect(existsSync(join(root, '.claude'))).toBe(false)
      expect(existsSync(join(root, '.opencode'))).toBe(false)
      expect(results.every((x) => x.written > 0 || x.backupDir === null)).toBe(true)
    } finally {
      rmSync(deployRoot, { recursive: true, force: true })
    }
  })

  // 项目级部署（不给 deployRoot）路径不变——userScopePath 只在显式用户级启用
  it('project-scope deploy keeps project-relative paths (regression)', () => {
    const pipeline = load(exampleYaml())
    const r = planDeploy(root, pipeline, [])
    if (r.status !== 'planned') throw new Error(`expected planned, got ${r.status}`)
    const opencode = r.plans.find((p) => p.target === 'opencode')
    if (!opencode) throw new Error('expected opencode plan')
    expect(opencode.files.some((f) => f.path.startsWith('.opencode/'))).toBe(true)
  })
})
