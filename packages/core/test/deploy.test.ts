import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deployFiles, diffCompiled, rollbackLast } from '../src/deploy.js'
import type { CompiledFile } from '../src/adapter.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-deploy-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

// mkdtempSync 只建空目录：fixture 写盘前需先补父目录
const setup = (p: string, c: string): void => {
  mkdirSync(dirname(join(root, p)), { recursive: true })
  writeFileSync(join(root, p), c)
}

const files = (c: string): CompiledFile[] => [{ path: '.claude/agents/a.md', content: c }]

describe('diffCompiled', () => {
  it('create when missing, modify when different, unchanged when same', () => {
    expect(diffCompiled(root, files('v1'))[0]).toMatchObject({ status: 'create', before: null })
    setup('.claude/agents/a.md', 'v0')
    expect(diffCompiled(root, files('v1'))[0]).toMatchObject({ status: 'modify', before: 'v0' })
    expect(diffCompiled(root, files('v0'))[0]).toMatchObject({ status: 'unchanged' })
  })
})

describe('deployFiles', () => {
  it('writes files and backs up only pre-existing ones', () => {
    setup('.claude/agents/a.md', 'v0')
    setup('.claude/agents/b.md', 'v0')
    const r = deployFiles(root, files('v1'))
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v1')
    expect(r.backupDir).toBeTruthy()
    expect(readFileSync(join(r.backupDir as string, '.claude/agents/a.md'), 'utf8')).toBe('v0')
    expect(existsSync(join(r.backupDir as string, '.claude/agents/b.md'))).toBe(false)
  })
  it('backupDir is null on first deploy', () => {
    expect(deployFiles(root, files('v1')).backupDir).toBeNull()
  })

  it('rejects path traversal and absolute paths', () => {
    expect(() => deployFiles(root, [{ path: '../escape.md', content: 'x' }])).toThrow(/unsafe deploy path/)
    expect(() => deployFiles(root, [{ path: '/etc/evil', content: 'x' }])).toThrow(/unsafe deploy path/)
    expect(() => diffCompiled(root, [{ path: '../../x.md', content: 'x' }])).toThrow(/unsafe deploy path/)
    // 混合批次：合法路径排在非法路径之前也不得落盘——guard 必须先全量校验再动盘
    expect(() => deployFiles(root, [
      { path: '.claude/agents/ok.md', content: 'x' },
      { path: '../escape.md', content: 'x' },
    ])).toThrow(/unsafe deploy path/)
    expect(existsSync(join(root, '.claude'))).toBe(false)
  })

  // 钉住刻意行为：备份按"文件已存在"判定，与内容是否变化无关——
  // unchanged 也进备份，保证任何一次部署都能完整回滚
  it('backs up unchanged files too (pinned behavior)', () => {
    setup('.claude/agents/a.md', 'v0')
    const r = deployFiles(root, files('v0'))
    expect(r.backupDir).toBeTruthy()
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v0')
  })
})

describe('rollbackLast', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('restores the last backup and removes it', () => {
    setup('.claude/agents/a.md', 'v0')
    deployFiles(root, files('v1'))
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v0')
    expect(existsSync(join(root, '.caesarflow/backup'))).toBe(false)
  })
  it('returns [] when no backup exists', () => {
    expect(rollbackLast(root)).toEqual([])
  })

  it('returns [] when backup root exists but has no children', () => {
    mkdirSync(join(root, '.caesarflow/backup'), { recursive: true })
    expect(rollbackLast(root)).toEqual([])
  })

  // 连续部署各留一层备份，rollbackLast 逐级回退：v2 → v1 → v0，
  // 依赖备份目录唯一（同毫秒部署不得碰撞）否则后层会覆盖前层
  it('supports chained rollback across successive deploys', () => {
    setup('.claude/agents/a.md', 'v0')
    deployFiles(root, files('v1'))
    deployFiles(root, files('v2'))
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v1')
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v0')
    expect(existsSync(join(root, '.caesarflow/backup'))).toBe(false)
  })

  // 备份目录名必须严格按部署先后递增（rollbackLast 按目录名排序取最后一层）：
  // 同毫秒连续部署时先后不能由随机后缀的字典序决定——这里让先部署的后缀更大
  it('rolls back in deploy order when two deploys land in the same millisecond', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.9999999).mockReturnValueOnce(0.0000001)
    setup('.claude/agents/a.md', 'v0')
    deployFiles(root, files('v1'))
    deployFiles(root, files('v2'))
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v1')
  })

  // 先后以部署顺序为准，而不是墙上时钟：时钟回拨后部署的备份仍是最新一层
  it('rolls back in deploy order when the clock steps backwards between deploys', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'))
    setup('.claude/agents/a.md', 'v0')
    deployFiles(root, files('v1'))
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    deployFiles(root, files('v2'))
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v1')
  })
})
