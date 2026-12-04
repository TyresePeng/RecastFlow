/**
 * @file scanProjectRoots 单元测试：纯目录形状判定（tmp fixture——含
 * pipelines/ 或 .caesarflow/ 标记的子目录、两者皆无的子目录、普通文件）。
 * 双标记契约：pipelines/ 是编排语义标记（deploy 产物），.caesarflow/ 是
 * 监控语义标记（observe 安装产物）——含其一即注册，监控-only 根（observe
 * 未 deploy）也是合法项目。容错契约（任何 fs 异常返回 []）一并覆盖：
 * 扫描失败绝不拦住 ui 启动。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { scanProjectRoots } from '../src/projects.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-cli-projects-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('scanProjectRoots', () => {
  it('returns subdirectories containing pipelines/ as absolute paths; excludes plain dirs and files', () => {
    mkdirSync(join(root, 'alpha/pipelines'), { recursive: true })
    mkdirSync(join(root, 'beta'), { recursive: true }) // 目录但无 pipelines/ → 排除
    writeFileSync(join(root, 'gamma'), 'not a dir') // 普通文件 → 排除
    const found = scanProjectRoots(root)
    expect(found).toEqual([join(root, 'alpha')])
  })

  it('registers observe-only roots (.caesarflow/ without pipelines/); dirs with neither marker stay excluded', () => {
    mkdirSync(join(root, 'observed/.caesarflow'), { recursive: true })
    mkdirSync(join(root, 'plain'), { recursive: true }) // 两种标记皆无 → 排除
    const found = scanProjectRoots(root)
    expect(found).toEqual([join(root, 'observed')])
  })

  it('registers a root bearing both markers exactly once', () => {
    mkdirSync(join(root, 'both/pipelines'), { recursive: true })
    mkdirSync(join(root, 'both/.caesarflow'), { recursive: true })
    expect(scanProjectRoots(root)).toEqual([join(root, 'both')])
  })

  it('returns [] when the scanned directory does not exist (never throws)', () => {
    expect(scanProjectRoots(join(root, 'no-such-dir'))).toEqual([])
  })
})
