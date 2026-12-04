/**
 * positions 持久化单测：画布坐标的 localStorage 存取。
 *
 * 约定：key 为 `caesarflow.pos.<pipelineName>`（pipeline 名即命名空间）；
 * 坐标不入 DSL（schema 无位置字段），仅存浏览器侧。损坏 JSON 一律降级为
 * 空对象（不抛错——localStorage 被手工污染不该拖垮画布首屏）。
 * savePositions 支持按 keepIds 裁剪：被删除节点的遗留坐标在保存时一并清除。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { loadPositions, savePositions } from './positions'

beforeEach(() => {
  localStorage.clear()
})

describe('positions storage', () => {
  it('roundtrips positions under the namespaced key', () => {
    savePositions('demo', { a: { x: 11, y: 22 }, b: { x: 33, y: 44 } })
    expect(localStorage.getItem('caesarflow.pos.demo')).toBe(JSON.stringify({ a: { x: 11, y: 22 }, b: { x: 33, y: 44 } }))
    expect(loadPositions('demo')).toEqual({ a: { x: 11, y: 22 }, b: { x: 33, y: 44 } })
  })

  it('namespaces keys per pipeline (no cross-pipeline bleed)', () => {
    savePositions('demo', { a: { x: 1, y: 2 } })
    savePositions('other', { a: { x: 9, y: 9 } })
    expect(loadPositions('demo')).toEqual({ a: { x: 1, y: 2 } })
    expect(loadPositions('other')).toEqual({ a: { x: 9, y: 9 } })
  })

  it('returns {} for missing entries and corrupt JSON', () => {
    expect(loadPositions('nothing')).toEqual({})
    localStorage.setItem('caesarflow.pos.broken', '{not json!')
    expect(loadPositions('broken')).toEqual({})
    localStorage.setItem('caesarflow.pos.notobj', '[1,2,3]')
    expect(loadPositions('notobj')).toEqual({})
  })

  it('savePositions prunes entries for removed node ids via keepIds', () => {
    savePositions('demo', { a: { x: 1, y: 1 }, b: { x: 2, y: 2 } })
    // 节点 b 已被删除：keepIds 只含 a → b 的坐标一并清除，a 被新坐标覆盖
    savePositions('demo', { a: { x: 5, y: 5 } }, ['a'])
    expect(loadPositions('demo')).toEqual({ a: { x: 5, y: 5 } })
  })
})
