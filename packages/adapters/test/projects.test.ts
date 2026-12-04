/**
 * @file scanProjectRoots 单元测试（adapters canonical 实现）：标记形状判定。
 * 双标记（pipelines/、.caesarflow/）必须以**目录**形态存在才算项目标记——
 * 同名**文件**占位不是标记（否则注册后激活根的 watchSessions mkdir 直接
 * 500，误配置被静默放大）。容错契约（stat 失败按不存在处理）一并钉死。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanProjectRoots } from '../src/projects.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-adapters-projects-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('scanProjectRoots', () => {
  it('does not register a root whose pipelines/ marker is a same-named file', () => {
    mkdirSync(join(root, 'alpha'), { recursive: true })
    writeFileSync(join(root, 'alpha', 'pipelines'), 'file, not a dir') // 文件占位
    expect(scanProjectRoots(root)).toEqual([])
  })

  it('does not register a root whose .caesarflow/ marker is a same-named file', () => {
    mkdirSync(join(root, 'beta'), { recursive: true })
    writeFileSync(join(root, 'beta', '.caesarflow'), 'file, not a dir')
    expect(scanProjectRoots(root)).toEqual([])
  })

  it('still registers roots with directory-shaped markers (regression guard)', () => {
    mkdirSync(join(root, 'alpha/pipelines'), { recursive: true })
    mkdirSync(join(root, 'beta/.caesarflow'), { recursive: true })
    expect(scanProjectRoots(root)).toEqual([join(root, 'alpha'), join(root, 'beta')])
  })
})
