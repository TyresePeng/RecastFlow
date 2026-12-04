import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ObserverInstallResult } from '@tyrese_guo_peng/recastflow-adapters'
import { formatObserveOutcome, parseObserveTargets, runObserve } from '../src/observe.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-observe-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('parseObserveTargets', () => {
  it('defaults to both CLIs when --targets is absent (install-as-monitor semantics)', () => {
    const r = parseObserveTargets(undefined)
    expect(r).toEqual({ ok: true, targets: ['claude-code', 'opencode'] })
  })
  it('splits on commas and trims whitespace', () => {
    expect(parseObserveTargets(' opencode , claude-code ')).toEqual({
      ok: true,
      targets: ['opencode', 'claude-code'],
    })
  })
  // dedup 保序：重复值会让 installObservers 对同一 target 规划两份 plan，
  // 第二份把刚写盘的文件再"modify"一遍并产生假备份目录——输入即清洗
  it('deduplicates repeated targets preserving first-seen order', () => {
    expect(parseObserveTargets('opencode,opencode, claude-code ,opencode')).toEqual({
      ok: true,
      targets: ['opencode', 'claude-code'],
    })
  })
  it('rejects unknown target names with an actionable message', () => {
    const r = parseObserveTargets('cursor')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain('cursor')
    expect(r.error).toContain('claude-code')
  })
  it('rejects a value that parses to nothing (e.g. only separators)', () => {
    expect(parseObserveTargets(' , ').ok).toBe(false)
    expect(parseObserveTargets('').ok).toBe(false)
  })
})

describe('runObserve', () => {
  it('installs both targets, creates .caesarflow, and never touches pipelines/', () => {
    const r = runObserve(root, parseObserveTargets(undefined).ok ? parseObserveTargets(undefined).targets : [])
    expect(r.status).toBe('planned')
    if (r.status === 'invalid-targets') return
    expect(r.executed.map(e => e.target)).toEqual(['claude-code', 'opencode'])
    expect(existsSync(join(root, '.claude/hooks/caesarflow-report.mjs'))).toBe(true)
    expect(existsSync(join(root, '.opencode/plugins/caesarflow.ts'))).toBe(true)
    expect(existsSync(join(root, '.caesarflow'))).toBe(true)
    // 观察模式红线：observe 不是 deploy——绝不创建 pipelines/ 编排目录
    expect(existsSync(join(root, 'pipelines'))).toBe(false)
  })
  it('is idempotent: second run reports unchanged', () => {
    runObserve(root, [])
    const second = runObserve(root, [])
    expect(second.status).toBe('unchanged')
  })
  it('merges into an existing user settings.json instead of overwriting it', () => {
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude/settings.json'), '{\n  "model": "opus"\n}')
    runObserve(root, ['claude-code'])
    const onDisk = readFileSync(join(root, '.claude/settings.json'), 'utf8')
    expect(onDisk).toContain('"model": "opus"')
    expect(onDisk).toContain('caesarflow-report.mjs')
  })
  it('passes unknown targets through as invalid-targets (defense in depth)', () => {
    const r = runObserve(root, ['nonsense'])
    expect(r.status).toBe('invalid-targets')
    if (r.status !== 'invalid-targets') return
    expect(r.error).toContain('nonsense')
    expect(existsSync(join(root, '.caesarflow'))).toBe(false)
  })
})

describe('formatObserveOutcome', () => {
  const planned: ObserverInstallResult = {
    status: 'planned',
    plans: [],
    executed: [
      { target: 'claude-code', written: 2, backupDir: null },
      { target: 'opencode', written: 1, backupDir: null },
    ],
  }
  it('lists per-target results and points to the web UI entry', () => {
    const lines = formatObserveOutcome(planned)
    const text = lines.join('\n')
    expect(text).toContain('claude-code')
    expect(text).toContain('opencode')
    expect(text).toContain('Monitoring enabled')
    expect(text).toContain('recastflow ui')
  })
  it('marks targets with nothing written as unchanged (idempotent rerun)', () => {
    const lines = formatObserveOutcome({
      status: 'unchanged',
      plans: [],
      executed: [{ target: 'claude-code', written: 0, backupDir: null }],
    })
    expect(lines.join('\n')).toContain('unchanged')
    expect(lines.join('\n')).toContain('Monitoring enabled')
  })
})
