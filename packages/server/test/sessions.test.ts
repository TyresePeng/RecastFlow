/**
 * @file SessionStore 单元测试：纯内存聚合（不涉及 chokidar/watcher）——
 * 直接喂原始 JSONL 行，验证宽容解析（坏行跳过）、applyEvent 状态机折叠、
 * 幂等重放、startedAt 排序语义与 reloadFromDisk 磁盘恢复。
 *
 * fixture 约定：session_start 必须携带合法 cli（core schema 为必填枚举
 * claude-code/opencode），否则宽容解析会把该行当坏行丢弃。
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SessionStore } from '../src/sessions.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-sessions-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const SESSION_START = (ts: number, pipeline = 'feature-dev'): string =>
  JSON.stringify({ ts, event: 'session_start', pipeline, cli: 'claude-code' })
const NODE_START = (ts: number, node: string): string =>
  JSON.stringify({ ts, event: 'node_start', node })
const NODE_DONE = (ts: number, node: string): string =>
  JSON.stringify({ ts, event: 'node_done', node })

describe('SessionStore.appendLines', () => {
  it('aggregates events into a SessionRun', () => {
    const store = new SessionStore()
    store.appendLines('s1', [SESSION_START(1), NODE_START(2, 'specify')])
    const run = store.get('s1')
    expect(run).toBeDefined()
    expect(run?.id).toBe('s1')
    expect(run?.pipeline).toBe('feature-dev')
    expect(run?.cli).toBe('claude-code')
    expect(run?.startedAt).toBe(1)
    expect(run?.nodeStates.specify).toBe('running')
  })

  it('drives the core state machine; nodes never mentioned stay absent (= pending)', () => {
    const store = new SessionStore()
    store.appendLines('s1', [SESSION_START(1), NODE_START(2, 'specify'), NODE_DONE(3, 'specify')])
    expect(store.get('s1')?.nodeStates.specify).toBe('done')
    // 未出现过的节点缺席于 nodeStates——消费方以 nodeStates[id] ?? 'pending' 语义处理
    expect(store.get('s1')?.nodeStates.plan).toBeUndefined()
  })

  it('skips bad lines silently (empty / non-JSON / unknown event shape)', () => {
    const store = new SessionStore()
    store.appendLines('s1', ['', 'not json', JSON.stringify({ ts: 3, event: 'bogus' }), NODE_START(4, 'specify')])
    expect(() => store.get('s1')).not.toThrow()
    expect(store.get('s1')?.nodeStates.specify).toBe('running')
    expect(store.get('s1')?.events).toHaveLength(1)
  })

  it('is idempotent for duplicate lines (nodeStates unchanged, no crash)', () => {
    const store = new SessionStore()
    const line = NODE_START(2, 'specify')
    store.appendLines('s1', [SESSION_START(1), line, line])
    expect(store.get('s1')?.nodeStates.specify).toBe('running')
    // 时间线 immutable 追加（重复行也留痕：1×session_start + 2×重复行），但节点状态收敛一致
    expect(store.get('s1')?.events).toHaveLength(3)
  })

  it('get() returns undefined for unknown sessions', () => {
    expect(new SessionStore().get('ghost')).toBeUndefined()
  })
})

describe('SessionStore.list', () => {
  it('sorts by startedAt descending; sessions without session_start go last', () => {
    const store = new SessionStore()
    store.appendLines('later', [SESSION_START(200)])
    store.appendLines('no-start', [NODE_START(1, 'a')])
    store.appendLines('earlier', [SESSION_START(100)])
    expect(store.list().map((r) => r.id)).toEqual(['later', 'earlier', 'no-start'])
  })
})

describe('SessionStore.ingestFile', () => {
  it('handles a split UTF-8 event and an equal-length log recreated at the same path', () => {
    const root = mkdtempSync(join(tmpdir(), 'cf-recreated-'))
    try {
      const store = new SessionStore()
      const file = join(root, 'session.jsonl')
      const bytes = Buffer.from(NODE_START(1, '中文') + '\n')
      const cut = bytes.indexOf(Buffer.from('中')) + 1
      writeFileSync(file, bytes.subarray(0, cut))
      store.ingestFile(file)
      expect(store.get('session')?.events).toEqual([])
      appendFileSync(file, bytes.subarray(cut))
      store.ingestFile(file)
      expect(store.get('session')?.nodeStates).toEqual({ 中文: 'running' })
      rmSync(file)
      store.removeFile(file)
      expect(store.get('session')).toBeUndefined()
      writeFileSync(file, NODE_START(2, '新建') + '\n')
      store.ingestFile(file)
      expect(store.get('session')?.nodeStates).toEqual({ 新建: 'running' })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('parses only newly appended lines (offset advances; no whole-file replay)', () => {
    const dir = join(root, '.caesarflow/sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'inc.jsonl')
    writeFileSync(file, [SESSION_START(1), NODE_START(2, 'specify')].join('\n') + '\n')
    const store = new SessionStore()
    store.ingestFile(file)
    appendFileSync(file, NODE_START(3, 'review') + '\n')
    store.ingestFile(file)
    const run = store.get('inc')
    // 两次摄取恰为 3 事件——若整文件重放会 >= 4（时间线重复堆积）
    expect(run?.events).toHaveLength(3)
    expect(run?.nodeStates).toEqual({ specify: 'running', review: 'running' })
  })

  it('replays from scratch when the file shrinks (truncated rewrite resets the run)', () => {
    const dir = join(root, '.caesarflow/sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'shrunk.jsonl')
    writeFileSync(
      file,
      [SESSION_START(1), NODE_START(2, 'specify'), NODE_START(3, 'review')].join('\n') + '\n',
    )
    const store = new SessionStore()
    store.ingestFile(file)
    // 截断重写：盘上现状只剩 1 个事件——历史以文件为准，会话必须从零重建
    writeFileSync(file, NODE_START(9, 'only') + '\n')
    store.ingestFile(file)
    const run = store.get('shrunk')
    expect(run?.events).toHaveLength(1)
    expect(run?.events[0]).toEqual({ ts: 9, event: 'node_start', node: 'only' })
    expect(run?.nodeStates).toEqual({ only: 'running' })
  })
})

describe('SessionStore.reloadFromDisk', () => {
  it('restores runs from <root>/.caesarflow/sessions/*.jsonl', () => {
    const dir = join(root, '.caesarflow/sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'a.jsonl'),
      [SESSION_START(1), NODE_START(2, 'specify'), NODE_DONE(3, 'specify')].join('\n'),
    )
    writeFileSync(
      join(dir, 'b.jsonl'),
      [SESSION_START(10, 'refactor'), NODE_START(11, 'impl')].join('\n'),
    )
    const store = new SessionStore()
    store.reloadFromDisk(root)
    const a = store.get('a')
    expect(a?.pipeline).toBe('feature-dev')
    expect(a?.nodeStates.specify).toBe('done')
    const b = store.get('b')
    expect(b?.pipeline).toBe('refactor')
    expect(b?.nodeStates.impl).toBe('running')
    expect(store.list().map((r) => r.id).sort()).toEqual(['a', 'b'])
  })
})

describe('SessionStore.reset', () => {
  it('clears runs and read offsets but keeps listeners registered', () => {
    const store = new SessionStore()
    store.appendLines('s1', [SESSION_START(1), NODE_START(2, 'specify')])
    const updates: string[] = []
    store.onUpdate((id) => updates.push(id))

    store.reset()
    expect(store.get('s1')).toBeUndefined()
    expect(store.list()).toEqual([])

    // listeners 保留：reset 后新事件照常通知（SSE 客户端不因项目切换掉线）
    store.appendLines('s2', [SESSION_START(2, 'beta')])
    expect(updates).toEqual(['s2'])
  })

  it('re-ingests a file from scratch after reset (stale offsets would skip it entirely)', () => {
    const dir = join(root, '.caesarflow/sessions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'r.jsonl')
    writeFileSync(file, [SESSION_START(1), NODE_START(2, 'specify')].join('\n') + '\n')
    const store = new SessionStore()
    store.ingestFile(file)
    store.reset()
    store.ingestFile(file)
    // 偏移已随 reset 清空：第二次摄取从零重放——若偏移残留，chunk 为空，
    // run 不会被重建（get 返回 undefined）
    expect(store.get('r')?.events).toHaveLength(2)
  })
})
