/**
 * listStatus 状态派生单测：central server 派生终态的采信、running 的
 * lastEventAt 空闲降级（kill -9 等无终态退出的兜底）与旧 server（无
 * status 字段）的节点状态近似回退。
 */
import { describe, expect, it } from 'vitest'
import { STALE_RUNNING_MS, listStatus } from './status'

const NOW = 1_000_000_000

const summary = (overrides: Partial<Parameters<typeof listStatus>[0]> = {}): Parameters<typeof listStatus>[0] => ({
  nodeStates: {},
  ...overrides,
})

describe('listStatus', () => {
  it('trusts server-derived terminal statuses (done/failed/blocked/unknown)', () => {
    expect(listStatus(summary({ status: 'done', lastEventAt: NOW }))).toBe('done')
    expect(listStatus(summary({ status: 'failed', lastEventAt: NOW }))).toBe('failed')
    expect(listStatus(summary({ status: 'blocked', lastEventAt: NOW }))).toBe('blocked')
    expect(listStatus(summary({ status: 'unknown', lastEventAt: NOW }))).toBe('unknown')
  })

  it('keeps running fresh and downgrades stale running to unknown (no terminal event exits)', () => {
    expect(listStatus(summary({ status: 'running', lastEventAt: NOW }), NOW)).toBe('running')
    expect(
      listStatus(summary({ status: 'running', lastEventAt: NOW - STALE_RUNNING_MS - 1 }), NOW),
    ).toBe('unknown')
    expect(listStatus(summary({ status: 'running', lastEventAt: NOW - STALE_RUNNING_MS + 1 }), NOW)).toBe('running')
    // lastEventAt 缺位无法判空闲 → 保持 running（保守，不误伤活跃会话）
    expect(listStatus(summary({ status: 'running', lastEventAt: null }), NOW)).toBe('running')
  })

  it('falls back to node-state approximation when the server omits status (single-project mode)', () => {
    expect(listStatus(summary({ nodeStates: { a: 'failed' } }))).toBe('failed')
    expect(listStatus(summary({ nodeStates: { a: 'blocked' } }))).toBe('blocked')
    expect(listStatus(summary({ nodeStates: { a: 'done' } }))).toBe('running')
    expect(listStatus(summary())).toBe('running')
  })
})
