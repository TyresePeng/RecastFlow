/**
 * diffLines 单测：行级 LCS diff 纯函数——create/delete/modify/identical/
 * 空串/尾行无换行等边界；null 语义 = 文件不存在（全 add / 全 del），
 * 空串语义 = 存在的空文件。
 */
import { describe, expect, it } from 'vitest'
import { diffLines } from './diff'

describe('diffLines', () => {
  it('before null (file does not exist) → every after line is add', () => {
    expect(diffLines(null, 'a\nb\n')).toEqual([
      { type: 'add', text: 'a' },
      { type: 'add', text: 'b' },
    ])
  })

  it('after null (file removed) → every before line is del', () => {
    expect(diffLines('a\nb\n', null)).toEqual([
      { type: 'del', text: 'a' },
      { type: 'del', text: 'b' },
    ])
  })

  it('both null → no lines', () => {
    expect(diffLines(null, null)).toEqual([])
  })

  it('identical content → all same (trailing newline normalized away)', () => {
    expect(diffLines('a\nb\n', 'a\nb')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' },
    ])
    expect(diffLines('a\nb', 'a\nb\n')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' },
    ])
  })

  it('modify keeps common lines and pairs del before add', () => {
    expect(diffLines('line1\nline2\nline3\n', 'line1\nline2-mod\nline3\n')).toEqual([
      { type: 'same', text: 'line1' },
      { type: 'del', text: 'line2' },
      { type: 'add', text: 'line2-mod' },
      { type: 'same', text: 'line3' },
    ])
  })

  it('insertion in the middle lands between same lines', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nb\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'add', text: 'x' },
      { type: 'same', text: 'b' },
      { type: 'same', text: 'c' },
    ])
  })

  it('removal in the middle pairs del with surrounding same lines', () => {
    expect(diffLines('a\nb\nc', 'a\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'same', text: 'c' },
    ])
  })

  it('empty string before (empty file) vs content → all add', () => {
    expect(diffLines('', 'x\ny')).toEqual([
      { type: 'add', text: 'x' },
      { type: 'add', text: 'y' },
    ])
  })

  it('empty string after vs content → all del', () => {
    expect(diffLines('x\ny', '')).toEqual([
      { type: 'del', text: 'x' },
      { type: 'del', text: 'y' },
    ])
  })

  it('both empty strings → no lines', () => {
    expect(diffLines('', '')).toEqual([])
  })

  it('append at the end (before has no trailing newline)', () => {
    expect(diffLines('a\nb', 'a\nb\nc')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' },
      { type: 'add', text: 'c' },
    ])
  })

  it('single line replace', () => {
    expect(diffLines('old', 'new')).toEqual([
      { type: 'del', text: 'old' },
      { type: 'add', text: 'new' },
    ])
  })
})
