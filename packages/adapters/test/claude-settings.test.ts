import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'
import { CLAUDE_SETTINGS_PATH, claudeCodeAdapter, mergeClaudeSettings } from '../src/claude-code.js'
import { executePlans, planDeploy } from '../src/flow.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-settings-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

// compile 出的 settings.json（v2 hooks 集合）作为 merge 的"新值"输入——
// 与真实 deploy 链路同源，避免测试里手写第二份 hook 清单
const compiledSettings = (): string => {
  const empty = mkdtempSync(join(tmpdir(), 'cf-settings-src-'))
  try {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }], edges: [],
    }
    const files = claudeCodeAdapter.compile(p, empty)
    return files.find(f => f.path === CLAUDE_SETTINGS_PATH)?.content ?? ''
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
}

/** 用户既有 settings.json：一个非 hook 键 + 用户自己的 hook + 一条旧版 recastflow hook。 */
const userSettings = JSON.stringify({
  model: 'opus',
  permissions: { allow: ['Bash'] },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'bash /home/user/my-own-hook.sh' }] },
      { matcher: 'Task|Agent', hooks: [{ type: 'command', command: 'node .claude/hooks/caesarflow-report.mjs' }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'bash /home/user/stop-hook.sh' }] }],
  },
}, null, 2)

describe('mergeClaudeSettings', () => {
  it('null existing → compiled settings verbatim', () => {
    expect(mergeClaudeSettings(null, compiledSettings())).toBe(compiledSettings())
  })
  it('preserves user keys, user hooks and non-hook config; replaces caesarflow-owned entries', () => {
    const merged = JSON.parse(mergeClaudeSettings(userSettings, compiledSettings())) as {
      model?: string
      permissions?: unknown
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>
    }
    expect(merged.model).toBe('opus')
    expect(merged.permissions).toEqual({ allow: ['Bash'] })
    // 用户自己的 Stop hook 原样保留
    expect(merged.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'bash /home/user/stop-hook.sh' }] }])
    // PreToolUse：用户的 Bash 条目保留 + recastflow 新条目；旧 recastflow 条目被替换
    const pre = merged.hooks.PreToolUse
    expect(pre).toHaveLength(2)
    expect(pre[0]).toEqual({ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash /home/user/my-own-hook.sh' }] })
    expect(JSON.stringify(pre[1])).toContain('caesarflow-report.mjs')
    expect(JSON.stringify(pre)).not.toContain('Task|Agent')
    // v2 新增的 PostToolUse 通道就位
    expect(merged.hooks.PostToolUse).toBeDefined()
  })
  it('idempotent: merging an already-merged file yields identical text', () => {
    const once = mergeClaudeSettings(userSettings, compiledSettings())
    expect(mergeClaudeSettings(once, compiledSettings())).toBe(once)
  })
  it('bad JSON is treated as an empty object (deploy never blocked by user edits)', () => {
    const merged = JSON.parse(mergeClaudeSettings('{ not json', compiledSettings())) as { hooks?: Record<string, unknown> }
    expect(merged.hooks?.PreToolUse).toBeDefined()
  })
  it('non-object JSON (array/scalar) is treated as an empty object', () => {
    const merged = JSON.parse(mergeClaudeSettings('[]', compiledSettings())) as { hooks?: unknown }
    expect(typeof merged.hooks).toBe('object')
    expect(merged.hooks).toBeDefined()
  })
  it('user entry whose command path merely contains "recastflow" (no report script fingerprint) is preserved', () => {
    // 用户 hook 路径恰含 'recastflow' 字样：宽泛子串指纹会误删，强指纹
    // （部署产物脚本名 caesarflow-report.mjs）不命中 → 条目原样保留
    const user = JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node /home/user/recastflow-lab/my-own-hook.mjs' }] }],
      },
    }, null, 2)
    const merged = JSON.parse(mergeClaudeSettings(user, compiledSettings())) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
    }
    expect(merged.hooks.PreToolUse).toHaveLength(2)
    expect(JSON.stringify(merged.hooks.PreToolUse[0])).toContain('my-own-hook.mjs')
  })
})

describe('deploy-level settings merge (planDeploy → executePlans)', () => {
  const load = (yaml: string): Pipeline => {
    const loaded = loadPipeline(yaml)
    if (!loaded.ok) throw new Error(loaded.error)
    return loaded.pipeline
  }
  const yaml = [
    'apiVersion: caesarflow/v1',
    'name: merge-demo',
    'targets: [claude-code]',
    'nodes:',
    '  - id: a',
    '    type: agent',
    '    template: spec-writer',
    'edges: []',
  ].join('\n')

  it('preview shows merged content; execute preserves user keys on disk; rerun is unchanged', () => {
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude/settings.json'), userSettings, { flag: 'wx' })
    const pipeline = load(yaml)
    const first = planDeploy(root, pipeline, ['claude-code'])
    if (first.status !== 'planned') throw new Error(`expected planned, got ${first.status}`)
    const settingsDiff = first.plans[0]?.diffs.find(d => d.path === CLAUDE_SETTINGS_PATH)
    expect(settingsDiff?.status).toBe('modify')
    expect(settingsDiff?.after).toContain('"model": "opus"')
    expect(settingsDiff?.after).toContain('my-own-hook.sh')
    executePlans(root, first.plans)
    const onDisk = readFileSync(join(root, CLAUDE_SETTINGS_PATH), 'utf8')
    expect(onDisk).toContain('"model": "opus"')
    expect(onDisk).toContain('my-own-hook.sh')
    expect(onDisk).toContain('caesarflow-report.mjs')
    // 幂等：重跑无 diff
    const second = planDeploy(root, pipeline, ['claude-code'])
    if (second.status !== 'unchanged') throw new Error(`expected unchanged, got ${second.status}`)
    expect(second.plans[0]?.counts.modify).toBe(0)
    expect(second.plans[0]?.counts.create).toBe(0)
  })
  it('bad existing settings.json does not block deploy (treated as empty)', () => {
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude/settings.json'), '{ broken', { flag: 'wx' })
    const pipeline = load(yaml)
    const r = planDeploy(root, pipeline, ['claude-code'])
    expect(r.status).toBe('planned')
    if (r.status !== 'planned') return
    executePlans(root, r.plans)
    expect(readFileSync(join(root, CLAUDE_SETTINGS_PATH), 'utf8')).toContain('caesarflow-report.mjs')
  })
})
