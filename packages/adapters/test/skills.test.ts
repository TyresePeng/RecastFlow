import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeCodeAdapter } from '../src/claude-code.js'
import { opencodeAdapter } from '../src/opencode.js'
import { DESCRIPTION_MAX, checkTemplates, listLocalSkills, parseSkillMarkdown, resolveSkillContent, resolveSkillTemplate } from '../src/templates.js'

const LOCAL_SKILLS_DIR = 'skills'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-skills-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** 在 <root>/skills/<name>/SKILL.md 落一份本地技能（约定见 LOCAL_SKILLS_DIR）。 */
const writeLocal = (name: string, text: string) => {
  mkdirSync(join(root, LOCAL_SKILLS_DIR, name), { recursive: true })
  writeFileSync(join(root, LOCAL_SKILLS_DIR, name, 'SKILL.md'), text)
}

describe('parseSkillMarkdown', () => {
  it('parses frontmatter description and body', () => {
    const r = parseSkillMarkdown('---\nname: my-skill\ndescription: does things\n---\n\nStep one.\nStep two.\n', 'fallback')
    expect(r.body).toBe('Step one.\nStep two.')
    expect(r.description).toBe('does things')
  })
  it('no frontmatter: whole text is body (tolerant)', () => {
    const r = parseSkillMarkdown('Just plain body.\n', 'fallback')
    expect(r.body).toBe('Just plain body.')
    expect(r.description).toBe('Just plain body.')
  })
  it('description falls back to first body line, stripped of heading marks', () => {
    const r = parseSkillMarkdown('# My Title\n\nBody here.\n', 'fallback')
    expect(r.description).toBe('My Title')
    expect(r.body).toContain('Body here.')
  })
  it('frontmatter description wins over body heading', () => {
    const r = parseSkillMarkdown('---\ndescription: from frontmatter\n---\n# Heading\n', 'fallback')
    expect(r.description).toBe('from frontmatter')
  })
  it('unterminated frontmatter is treated as plain body (tolerant)', () => {
    const r = parseSkillMarkdown('---\nname: broken\nno closing marker\n', 'fallback')
    expect(r.body).toContain('broken')
  })
  it('first-line description is capped to DESCRIPTION_MAX chars', () => {
    const line = 'x'.repeat(300)
    const r = parseSkillMarkdown(`${line}\n`, 'fallback')
    expect(r.description).toHaveLength(DESCRIPTION_MAX)
  })
  it('empty body falls back to the given name for description', () => {
    const r = parseSkillMarkdown('', 'fallback')
    expect(r.body).toBe('')
    expect(r.description).toBe('fallback')
  })
  it('quoted frontmatter values are unquoted', () => {
    const r = parseSkillMarkdown("---\ndescription: 'quoted desc'\n---\nbody\n", 'fallback')
    expect(r.description).toBe('quoted desc')
  })
  it('YAML block scalars (>/|-) fold indented lines into one description', () => {
    const folded = parseSkillMarkdown("---\nname: art\ndescription: >-\n  First line of the desc.\n  Second line continues here.\nlicense: MIT\n---\nbody\n", 'fallback')
    expect(folded.description).toBe('First line of the desc. Second line continues here.')
    expect(folded.body).toBe('body')
    const literal = parseSkillMarkdown("---\ndescription: |\n  Literal line one.\n  Literal line two.\n---\nbody\n", 'fallback')
    expect(literal.description).toBe('Literal line one. Literal line two.')
    // 块后的非缩进行终止收集（不影响后续 key）
    const mixed = parseSkillMarkdown("---\ndescription: >\n  Block desc.\nother: value\n---\nbody\n", 'fallback')
    expect(mixed.description).toBe('Block desc.')
    // 单行值在块行之前仍正常解析
    const single = parseSkillMarkdown("---\ndescription: plain value\n---\nbody\n", 'fallback')
    expect(single.description).toBe('plain value')
  })
})

describe('resolveSkillContent (local > builtin)', () => {
  it('local skills/<name>/SKILL.md wins over builtin table', () => {
    writeLocal('git-workflow', '---\ndescription: local override\n---\nLOCAL BODY MARKER')
    const r = resolveSkillContent('git-workflow', root)
    expect(r?.source).toBe('local')
    expect(r?.body).toBe('LOCAL BODY MARKER')
    expect(r?.description).toBe('local override')
  })
  it('builtin table is the fallback', () => {
    const r = resolveSkillContent('git-workflow', root)
    expect(r?.source).toBe('builtin')
    expect(r?.body.length).toBeGreaterThan(0)
    expect(r?.description.length).toBeGreaterThan(0)
  })
  it('undefined when neither local nor builtin', () => {
    expect(resolveSkillContent('ghost-skill', root)).toBeUndefined()
  })
})

describe('listLocalSkills', () => {
  it('lists dirs containing SKILL.md, sorted, skipping stray/unsafe dirs', () => {
    writeLocal('b-skill', 'x')
    writeLocal('a-skill', 'x')
    mkdirSync(join(root, LOCAL_SKILLS_DIR, 'no-file')) // no SKILL.md → skipped
    mkdirSync(join(root, LOCAL_SKILLS_DIR, '.hidden'), { recursive: true })
    writeFileSync(join(root, LOCAL_SKILLS_DIR, '.hidden', 'SKILL.md'), 'x') // unsafe name → skipped
    expect(listLocalSkills(root)).toEqual(['a-skill', 'b-skill'])
  })
  it('empty/missing skills dir yields empty list', () => {
    expect(listLocalSkills(root)).toEqual([])
  })
})

describe('checkTemplates learns local skills', () => {
  it('local-only skill refs pass the gate', () => {
    writeLocal('local-only', 'x')
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'local-only' }], edges: [],
    })
    expect(issues).toEqual([])
  })
  it('resolveSkillTemplate reports local source with precedence over builtin', () => {
    writeLocal('git-workflow', 'x')
    expect(resolveSkillTemplate('git-workflow', root)?.source).toBe('local')
  })
  it('missing local+builtin+project refs still blocked', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'ghost' }], edges: [],
    })
    expect(issues).toEqual([{ node: 's', template: 'ghost' }])
  })
})

describe('compile resolves skill bodies local > builtin', () => {
  const pipeline: Pipeline = {
    apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code', 'opencode'],
    nodes: [{ id: 's', type: 'skill', template: 'git-workflow' }], edges: [],
  }
  it('claude-code skill node uses local body and description', () => {
    writeLocal('git-workflow', '---\ndescription: local desc\n---\nLOCAL BODY MARKER')
    const files = claudeCodeAdapter.compile(pipeline, root)
    const skill = files.find(f => f.path === '.claude/skills/git-workflow/SKILL.md')
    expect(skill?.content).toContain('LOCAL BODY MARKER')
    expect(skill?.content).toContain('local desc')
    expect(skill?.content).not.toContain('conventional-commit')
  })
  it('opencode skill node uses local body too', () => {
    writeLocal('git-workflow', '---\ndescription: local desc\n---\nLOCAL BODY MARKER')
    const files = opencodeAdapter.compile(pipeline, root)
    const skill = files.find(f => f.path === '.opencode/skills/git-workflow/SKILL.md')
    expect(skill?.content).toContain('LOCAL BODY MARKER')
  })
  it('no local copy → builtin body (existing golden behavior preserved)', () => {
    const files = claudeCodeAdapter.compile(pipeline, root)
    const skill = files.find(f => f.path === '.claude/skills/git-workflow/SKILL.md')
    expect(skill?.content).toContain('conventional-commit')
  })
})
