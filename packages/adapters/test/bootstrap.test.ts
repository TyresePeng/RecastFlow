import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BOOTSTRAP_AGENTS_END,
  BOOTSTRAP_AGENTS_START,
  BOOTSTRAP_MJS_SOURCE,
  BOOTSTRAP_STATE_FILE,
  MAX_BOOTSTRAP_SKILLS,
  readBootstrapState,
  removeOpencodeBootstrap,
  renderBootstrapContext,
  renderOpencodeAgentsBlock,
  resolveBootstrapSkills,
  stripManagedBlock,
  syncOpencodeBootstrap,
  upsertManagedBlock,
  writeBootstrapState,
} from '../src/bootstrap.js'
import { LOCAL_SKILLS_DIR } from '../src/templates.js'

let root: string
let dataRoot: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-boot-'))
  dataRoot = mkdtempSync(join(tmpdir(), 'cf-bootstate-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(dataRoot, { recursive: true, force: true })
})

const deploySkill = (name: string, description: string) => {
  const dir = join(root, '.config', 'opencode', LOCAL_SKILLS_DIR, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`)
}

describe('readBootstrapState / writeBootstrapState', () => {
  it('missing file falls back to { default: normal, skills: {} }', () => {
    expect(readBootstrapState(dataRoot)).toEqual({ default: 'normal', skills: {} })
  })
  it('corrupt JSON falls back to defaults (state files never block the main flow)', () => {
    writeFileSync(join(dataRoot, BOOTSTRAP_STATE_FILE), '{oops', 'utf8')
    expect(readBootstrapState(dataRoot)).toEqual({ default: 'normal', skills: {} })
  })
  it('round-trips and drops invalid entries', () => {
    writeBootstrapState(dataRoot, { default: 'off', skills: { alpha: 'strict' } })
    expect(readBootstrapState(dataRoot)).toEqual({ default: 'off', skills: { alpha: 'strict' } })
    writeFileSync(join(dataRoot, BOOTSTRAP_STATE_FILE), JSON.stringify({
      default: 'weird',
      skills: { alpha: 'strict', beta: 'off', gamma: 'normal' },
    }), 'utf8')
    // 'weird' → normal 兜底；beta 的非法档位被丢弃
    expect(readBootstrapState(dataRoot)).toEqual({ default: 'normal', skills: { alpha: 'strict', gamma: 'normal' } })
  })
})

describe('resolveBootstrapSkills', () => {
  const deployed = [
    { name: 'beta', description: 'beta skill' },
    { name: 'alpha', description: 'alpha skill' },
  ]
  it('default off → empty list even with skill overrides (off wins)', () => {
    const resolved = resolveBootstrapSkills({ default: 'off', skills: { alpha: 'strict' } }, deployed)
    expect(resolved).toEqual([])
  })
  it('global default applies; skill override wins; output sorted by name', () => {
    const resolved = resolveBootstrapSkills({ default: 'normal', skills: { alpha: 'strict' } }, deployed)
    expect(resolved).toEqual([
      { name: 'alpha', description: 'alpha skill', intensity: 'strict' },
      { name: 'beta', description: 'beta skill', intensity: 'normal' },
    ])
  })
})

describe('renderBootstrapContext', () => {
  it('empty list renders nothing (hook stays silent)', () => {
    expect(renderBootstrapContext([])).toBe('')
  })
  it('groups normal vs strict with distinct wording', () => {
    const text = renderBootstrapContext([
      { name: 'gentle', description: 'd1', intensity: 'normal' },
      { name: 'hard', description: 'd2', intensity: 'strict' },
    ])
    expect(text).toContain('<caesarflow-skills>')
    expect(text).toContain('Before starting a task, check whether one applies')
    expect(text).toContain('- gentle: d1')
    expect(text).toContain('MUST invoke before ANY response or action')
    expect(text).toContain('- hard: d2')
    expect(text).toContain('</caesarflow-skills>')
    expect(text.indexOf('gentle')).toBeLessThan(text.indexOf('hard'))
  })
  it('capped at 20 with an omitted-count hint', () => {
    const many = Array.from({ length: MAX_BOOTSTRAP_SKILLS + 3 }, (_, i) => ({
      name: `skill-${String(i).padStart(2, '0')}`,
      description: `d${i}`,
      intensity: 'normal' as const,
    }))
    const text = renderBootstrapContext(many)
    expect(text).toContain('- skill-19: d19')
    expect(text).not.toContain('- skill-20:')
    expect(text).toContain('(3 more deployed skills omitted')
  })
})

describe('renderOpencodeAgentsBlock', () => {
  it('markers always present; empty list renders placeholder', () => {
    const text = renderOpencodeAgentsBlock([])
    expect(text).toContain(BOOTSTRAP_AGENTS_START)
    expect(text).toContain(BOOTSTRAP_AGENTS_END)
    expect(text).toContain('disabled or no skills are deployed yet')
  })
  it('non-empty list mirrors the context wording inside the managed block', () => {
    const text = renderOpencodeAgentsBlock([{ name: 'sample-update', description: 'd', intensity: 'strict' }])
    expect(text).toContain('## caesarflow deployed skills')
    expect(text).toContain('- sample-update: d')
    expect(text.indexOf(BOOTSTRAP_AGENTS_START)).toBeLessThan(text.indexOf(BOOTSTRAP_AGENTS_END))
  })
})

describe('upsertManagedBlock / stripManagedBlock', () => {
  const block = `${BOOTSTRAP_AGENTS_START}\n## caesarflow deployed skills\n${BOOTSTRAP_AGENTS_END}`
  it('no block → appended at the end', () => {
    const next = upsertManagedBlock('user intro\n', block)
    expect(next.startsWith('user intro')).toBe(true)
    expect(next).toContain(BOOTSTRAP_AGENTS_START)
    expect(next.endsWith('\n')).toBe(true)
  })
  it('existing block → replaced in place, content after the block preserved', () => {
    const existing = `head\n\n${block}\n\ntail section\n`
    const nextBlock = `${BOOTSTRAP_AGENTS_START}\nreplaced\n${BOOTSTRAP_AGENTS_END}`
    const next = upsertManagedBlock(existing, nextBlock)
    expect(next).toContain('head')
    expect(next).toContain('tail section')
    expect(next).toContain('replaced')
    expect(next).not.toContain('## caesarflow deployed skills')
  })
  it('foreign managed blocks (e.g. CodeGraph) are untouched', () => {
    const existing = '<!-- CODEGRAPH_START -->\ncodegraph rules\n<!-- CODEGRAPH_END -->\n'
    const next = upsertManagedBlock(existing, block)
    expect(next).toContain('CODEGRAPH_START')
    expect(next).toContain('codegraph rules')
    expect(next).toContain(BOOTSTRAP_AGENTS_START)
  })
  it('upsert is idempotent (second run → identical content)', () => {
    const once = upsertManagedBlock('head\n', block)
    expect(upsertManagedBlock(once, block)).toBe(once)
  })
  it('strip removes the block; surrounding content survives; empty → empty string', () => {
    expect(stripManagedBlock(`head\n\n${block}\n\ntail\n`)).toBe('head\n\ntail\n')
    expect(stripManagedBlock(block)).toBe('')
    expect(stripManagedBlock('no markers here\n')).toBe('no markers here\n')
  })
})

describe('syncOpencodeBootstrap', () => {
  it('no deployed skills → placeholder block still written (markers discoverable)', () => {
    const r = syncOpencodeBootstrap({ home: root, dataRoot })
    expect(r.written).toBe(true)
    expect(r.skills).toBe(0)
    const text = readFileSync(join(root, '.config', 'opencode', 'AGENTS.md'), 'utf8')
    expect(text).toContain('disabled or no skills are deployed yet')
  })
  it('deploys skills → block lists them; second run is a no-op', () => {
    deploySkill('sample-update', 'sample update flow')
    const first = syncOpencodeBootstrap({ home: root, dataRoot })
    expect(first).toEqual({ written: true, skills: 1 })
    const text = readFileSync(join(root, '.config', 'opencode', 'AGENTS.md'), 'utf8')
    expect(text).toContain('- sample-update: sample update flow')
    const second = syncOpencodeBootstrap({ home: root, dataRoot })
    expect(second.written).toBe(false)
  })
  it('intensity state file drives grouping (strict → MUST wording)', () => {
    deploySkill('sample-update', 'd')
    writeBootstrapState(dataRoot, { default: 'normal', skills: { 'sample-update': 'strict' } })
    syncOpencodeBootstrap({ home: root, dataRoot })
    expect(readFileSync(join(root, '.config', 'opencode', 'AGENTS.md'), 'utf8'))
      .toContain('MUST invoke before any response')
  })
  it('default off → placeholder (deployed skills exist but list suppressed)', () => {
    deploySkill('sample-update', 'd')
    writeBootstrapState(dataRoot, { default: 'off', skills: {} })
    syncOpencodeBootstrap({ home: root, dataRoot })
    const text = readFileSync(join(root, '.config', 'opencode', 'AGENTS.md'), 'utf8')
    expect(text).not.toContain('- sample-update:')
    expect(text).toContain('disabled or no skills are deployed yet')
  })
})

describe('removeOpencodeBootstrap', () => {
  it('no file → no-op', () => {
    expect(removeOpencodeBootstrap({ home: root }).written).toBe(false)
  })
  it('foreign content preserved; pure block file deleted entirely', () => {
    deploySkill('sample-update', 'd')
    syncOpencodeBootstrap({ home: root, dataRoot })
    const file = join(root, '.config', 'opencode', 'AGENTS.md')
    writeFileSync(file, 'keep me\n\n' + readFileSync(file, 'utf8'), 'utf8')
    expect(removeOpencodeBootstrap({ home: root }).written).toBe(true)
    const text = readFileSync(file, 'utf8')
    expect(text).toBe('keep me\n')
    expect(text).not.toContain(BOOTSTRAP_AGENTS_START)

    const pure = join(mkdtempSync(join(tmpdir(), 'cf-bootpure-')), '.config', 'opencode', 'AGENTS.md')
    mkdirSync(join(pure, '..'), { recursive: true })
    writeFileSync(pure, renderOpencodeAgentsBlock([]), 'utf8')
    const home = pure.slice(0, pure.indexOf('.config'))
    expect(removeOpencodeBootstrap({ home }).written).toBe(true)
    expect(existsSync(pure)).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })
})

describe('BOOTSTRAP_MJS_SOURCE (generated hook script)', () => {
  const runHook = (home: string, extraEnv: Record<string, string> = {}): string => {
    const script = join(home, 'bootstrap-hook.mjs')
    writeFileSync(script, BOOTSTRAP_MJS_SOURCE, 'utf8')
    return execFileSync(process.execPath, [script], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CAESARFLOW_HOME: join(home, '.caesarflow'), ...extraEnv },
      encoding: 'utf8',
    })
  }
  const makeHome = (): string => mkdtempSync(join(tmpdir(), 'cf-hookhome-'))

  it('no skills dir → silent exit (no output, code 0)', () => {
    const home = makeHome()
    try {
      expect(runHook(home)).toBe('')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  it('deployed skills → SessionStart additionalContext JSON with skill lines', () => {
    const home = makeHome()
    try {
      const dir = join(home, '.claude', 'skills', 'sample-update')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: sample-update\ndescription: sample update flow\n---\n\nbody\n')
      const out = runHook(home)
      const parsed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
      expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart')
      expect(parsed.hookSpecificOutput.additionalContext).toContain('- sample-update: sample update flow')
      // 与 TS 渲染器对拍：同一输入应产出一致的 additionalContext
      const expected = renderBootstrapContext([{ name: 'sample-update', description: 'sample update flow', intensity: 'normal' }])
      expect(parsed.hookSpecificOutput.additionalContext).toBe(expected)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  it('intensity state file respected: default off → silent; strict override → MUST wording', () => {
    const home = makeHome()
    try {
      const dir = join(home, '.claude', 'skills', 'sample-update')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: sample-update\ndescription: d\n---\nbody\n')
      mkdirSync(join(home, '.caesarflow'), { recursive: true })
      writeFileSync(join(home, '.caesarflow', BOOTSTRAP_STATE_FILE), JSON.stringify({ default: 'off', skills: {} }), 'utf8')
      expect(runHook(home)).toBe('')
      writeFileSync(join(home, '.caesarflow', BOOTSTRAP_STATE_FILE), JSON.stringify({ default: 'normal', skills: { 'sample-update': 'strict' } }), 'utf8')
      const out = JSON.parse(runHook(home)) as { hookSpecificOutput: { additionalContext: string } }
      expect(out.hookSpecificOutput.additionalContext).toContain('MUST invoke')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  it('corrupt skills dir entries are skipped (non-directory, hidden, missing SKILL.md)', () => {
    const home = makeHome()
    try {
      const skills = join(home, '.claude', 'skills')
      mkdirSync(join(skills, 'real'), { recursive: true })
      writeFileSync(join(skills, 'real', 'SKILL.md'), '---\ndescription: real d\n---\n')
      mkdirSync(join(skills, 'noskill'), { recursive: true })
      writeFileSync(join(skills, 'flatfile.md'), 'not a dir', 'utf8')
      mkdirSync(join(skills, '.hidden'), { recursive: true })
      writeFileSync(join(skills, '.hidden', 'SKILL.md'), 'hidden', 'utf8')
      const out = JSON.parse(runHook(home)) as { hookSpecificOutput: { additionalContext: string } }
      expect(out.hookSpecificOutput.additionalContext).toContain('- real: real d')
      expect(out.hookSpecificOutput.additionalContext).not.toContain('hidden')
      expect(out.hookSpecificOutput.additionalContext).not.toContain('flatfile')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
