import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { rollbackLast } from '@tyrese_guo_peng/recastflow-core'
import { deploySkills, planSkillsDeploy } from '../src/flow.js'
import { LOCAL_SKILLS_DIR, skillArtifactPath } from '../src/templates.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-skilldep-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const writeLocal = (name: string, text: string) => {
  mkdirSync(join(root, LOCAL_SKILLS_DIR, name), { recursive: true })
  writeFileSync(join(root, LOCAL_SKILLS_DIR, name, 'SKILL.md'), text)
}

describe('planSkillsDeploy', () => {
  it('rejects targets outside the Target union as invalid-targets', () => {
    const r = planSkillsDeploy(root, ['nonsense'])
    expect(r.status).toBe('invalid-targets')
    if (r.status !== 'invalid-targets') return
    expect(r.error).toContain('nonsense')
  })
  it('plans every local skill for both targets (empty targets = all)', () => {
    writeLocal('alpha', 'alpha body')
    writeLocal('beta', 'beta body')
    const r = planSkillsDeploy(root, [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.plans.map(p => p.target)).toEqual(['claude-code', 'opencode'])
    for (const p of r.plans) {
      expect(p.files.map(f => f.path)).toContain(skillArtifactPath(p.target, 'alpha'))
      expect(p.files.map(f => f.path)).toContain(skillArtifactPath(p.target, 'beta'))
      expect(p.diffs).toHaveLength(p.files.length)
      expect(p.counts.create).toBe(2)
      expect(existsSync(join(root, '.claude'))).toBe(false)
    }
  })
  it('no local skills → planned with zero files per target', () => {
    const r = planSkillsDeploy(root, ['claude-code'])
    expect(r.status).toBe('unchanged')
    if (r.status === 'invalid-targets') return
    expect(r.plans).toHaveLength(1)
    expect(r.plans[0]?.files).toEqual([])
    expect(r.plans[0]?.write).toEqual([])
  })
  it('disabled names are excluded from compilation (all disabled → unchanged no-op)', () => {
    writeLocal('alpha', 'alpha body')
    writeLocal('beta', 'beta body')
    const r = planSkillsDeploy(root, [], { disabled: ['alpha'] })
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    for (const p of r.plans) {
      const paths = p.files.map(f => f.path)
      expect(paths).not.toContain(skillArtifactPath(p.target, 'alpha'))
      expect(paths).toContain(skillArtifactPath(p.target, 'beta'))
    }
    // 全部被禁用 → 零文件计划 → unchanged（部署是合法 no-op）
    const all = planSkillsDeploy(root, ['claude-code'], { disabled: ['alpha', 'beta'] })
    expect(all.status).toBe('unchanged')
  })
  it('only whitelist locks compilation to the named skill (single-skill deploy)', () => {
    writeLocal('alpha', 'alpha body')
    writeLocal('beta', 'beta body')
    const r = planSkillsDeploy(root, [], { only: ['alpha'] })
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    for (const p of r.plans) {
      const paths = p.files.map(f => f.path)
      expect(paths).toEqual([skillArtifactPath(p.target, 'alpha')])
    }
    // only + disabled 叠加：白名单内的禁用技能仍被黑名单过滤
    const both = planSkillsDeploy(root, ['claude-code'], { only: ['alpha'], disabled: ['alpha'] })
    expect(both.status).toBe('unchanged')
    // 白名单指向不存在的技能 → 零文件计划
    const missing = planSkillsDeploy(root, ['claude-code'], { only: ['nope'] })
    expect(missing.status).toBe('unchanged')
  })
})

describe('deploySkills', () => {
  it('writes local skills to both targets with frontmatter + body', async () => {
    writeLocal('alpha', '---\ndescription: alpha desc\n---\nalpha body')
    const r = await deploySkills(root, [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.executed.map(e => e.target)).toEqual(['claude-code', 'opencode'])
    expect(r.executed.every(e => e.written > 0)).toBe(true)
    for (const dir of ['.claude/skills/alpha', '.opencode/skills/alpha']) {
      const text = readFileSync(join(root, dir, 'SKILL.md'), 'utf8')
      expect(text).toContain('alpha body')
      expect(text).toContain('description: \'alpha desc\'')
      expect(text).toContain('name: \'alpha\'')
    }
  })
  it('is idempotent: rerun reports unchanged and writes nothing', async () => {
    writeLocal('alpha', 'alpha body')
    const first = await deploySkills(root, [])
    if (first.status !== 'planned') throw new Error(`expected planned, got ${first.status}`)
    expect(first.executed.every(e => e.written > 0)).toBe(true)
    const second = await deploySkills(root, [])
    expect(second.status).toBe('unchanged')
    if (second.status === 'invalid-targets') return
    expect(second.executed.every(e => e.written === 0)).toBe(true)
    expect(second.executed.every(e => e.backupDir === null)).toBe(true)
  })
  it('same-name local skill overrides builtin content (replace on disk)', async () => {
    writeLocal('git-workflow', 'LOCAL OVERRIDE MARKER')
    await deploySkills(root, ['claude-code'])
    const text = readFileSync(join(root, '.claude/skills/git-workflow/SKILL.md'), 'utf8')
    expect(text).toContain('LOCAL OVERRIDE MARKER')
    expect(text).not.toContain('conventional-commit')
  })
  it('overwrites produce a backup and rollbackLast restores the prior file (core rollback compat)', async () => {
    // 先有一份"旧"部署产物，再部署同名本地技能 → 覆盖产生备份 → 回滚还原旧内容
    mkdirSync(join(root, '.claude/skills/old-content'), { recursive: true })
    writeFileSync(join(root, '.claude/skills/old-content/SKILL.md'), 'PREVIOUS DEPLOYED CONTENT')
    // 用 old-content 这个名字做本地技能，让 deploy 覆盖它
    writeLocal('old-content', 'NEW LOCAL CONTENT')
    const r = await deploySkills(root, ['claude-code'])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.executed[0]?.backupDir).toBeTruthy()
    const restored = rollbackLast(root)
    expect(restored).toContain('.claude/skills/old-content/SKILL.md')
    expect(readFileSync(join(root, '.claude/skills/old-content/SKILL.md'), 'utf8')).toBe('PREVIOUS DEPLOYED CONTENT')
  })
  it('skips local dirs without SKILL.md or with unsafe names, without failing', async () => {
    writeLocal('good', 'good body')
    mkdirSync(join(root, LOCAL_SKILLS_DIR, 'no-skill-file'), { recursive: true })
    mkdirSync(join(root, LOCAL_SKILLS_DIR, '.hidden'), { recursive: true })
    writeFileSync(join(root, LOCAL_SKILLS_DIR, '.hidden', 'SKILL.md'), 'hidden body')
    const r = await deploySkills(root, ['claude-code'])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    const paths = r.plans[0]?.files.map(f => f.path) ?? []
    expect(paths).toEqual(['.claude/skills/good/SKILL.md'])
    expect(existsSync(join(root, '.claude/skills/.hidden'))).toBe(false)
  })
})
