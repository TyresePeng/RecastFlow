import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { claudeCodeAdapter } from '../src/claude-code.js'
import { loadPipeline } from '@recastflow/core'
import type { Pipeline } from '@recastflow/core'

const yaml = readFileSync(new URL('../../../pipelines/example.cf.yaml', import.meta.url), 'utf8')
const loaded = loadPipeline(yaml)
if (!loaded.ok) throw new Error('example pipeline must be valid')
const pipeline = loaded.pipeline as Pipeline
const mixed = loadPipeline(readFileSync(new URL('./fixtures/mixed.cf.yaml', import.meta.url), 'utf8'))
if (!mixed.ok) throw new Error('mixed fixture must be valid')
const mixedPipeline = mixed.pipeline as Pipeline
const runtime = loadPipeline(readFileSync(new URL('./fixtures/runtime.cf.yaml', import.meta.url), 'utf8'))
if (!runtime.ok) throw new Error('runtime fixture must be valid')
const runtimePipeline = runtime.pipeline as Pipeline
const conditionalPipeline: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'conditional', targets: ['claude-code'],
  nodes: [
    { id: 'verify', type: 'agent', template: 'verifier' },
    { id: 'repair', type: 'agent' },
    { id: 'deploy', type: 'agent' },
  ],
  edges: [
    { from: 'verify', to: 'deploy', when: 'on-success', label: 'green' },
    { from: 'verify', to: 'repair', when: 'on-failure', label: 'red' },
  ],
}

// compile 需要项目根以解析本地技能（skills/<name>/SKILL.md）；golden 快照
// 用空临时根保证跨机器确定性（机器上若存在同名本地技能不影响基线）
const emptyRoot = mkdtempSync(join(tmpdir(), 'cf-cc-empty-'))
afterAll(() => rmSync(emptyRoot, { recursive: true, force: true }))

describe('claudeCodeAdapter.compile (example)', () => {
  const files = claudeCodeAdapter.compile(pipeline, emptyRoot)
  const byPath = new Map(files.map(f => [f.path, f.content]))

  it('emits one agent file per agent node with frontmatter', () => {
    expect(byPath.get('.claude/agents/specify.md')).toMatch(/^---\nname: 'specify'\n/)
    expect(byPath.get('.claude/agents/plan.md')).toBeDefined()
    expect(byPath.get('.claude/agents/implement.md')).toBeDefined()
  })
  it('tools whitelist lands in frontmatter', () => {
    expect(byPath.get('.claude/agents/specify.md')).toContain("- 'Read'")
  })
  it('emits entry command pipeline-<name>.md', () => {
    expect(byPath.get('.claude/commands/pipeline-feature-dev.md')).toContain('human-review')
    expect(byPath.get('.claude/commands/pipeline-feature-dev.md')).toMatch(/AskUserQuestion/)
  })
  it('emits hook script + settings.json wired for all four hook channels (v2)', () => {
    const script = byPath.get('.claude/hooks/caesarflow-report.mjs') as string
    expect(script).toContain('session_id')
    expect(script).toContain('SubagentStart')
    expect(script).toContain('subagent_type')
    // v2：PreToolUse 不再带 Task|Agent matcher（拦截全量工具），PostToolUse 新增
    const settings = JSON.parse(byPath.get('.claude/settings.json') as string) as { hooks: Record<string, Array<{ matcher?: string }>> }
    expect(settings.hooks.PreToolUse?.[0]?.matcher).toBeUndefined()
    expect(settings.hooks.PostToolUse).toBeDefined()
    expect(settings.hooks.SubagentStart).toBeDefined()
    expect(settings.hooks.SubagentStop).toBeDefined()
  })
  it('all paths relative, no traversal', () => {
    for (const f of files) {
      expect(f.path.startsWith('/')).toBe(false)
      expect(f.path.includes('..')).toBe(false)
    }
  })
  it('compiles inputs, task instructions and verification of the example', () => {
    const entry = byPath.get('.claude/commands/pipeline-feature-dev.md') ?? ''
    expect(entry).toContain('Inputs:')
    expect(entry).toContain('- branch (default "main"): 本次特性所在的分支')
    expect(entry).toContain('Pipeline verification:')
    expect(entry).toContain('- pnpm lint')
    expect(entry).toContain('Verify: run "pnpm test" after this step')
    expect(byPath.get('.claude/agents/specify.md')).toContain('## Task\n基于 ${input.branch} 分支编写规格说明\n\n## Flow')
  })
  it('GOLDEN: full compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})

describe('claudeCodeAdapter.compile (mixed)', () => {
  const files = claudeCodeAdapter.compile(mixedPipeline, emptyRoot)
  const byPath = new Map(files.map(f => [f.path, f.content]))
  it('command/skill/gate-auto nodes compile; non-builtin template delegates', () => {
    expect(byPath.get('.claude/agents/prep.md')).toBeUndefined()
    expect(byPath.get('.claude/skills/git-workflow/SKILL.md')).toMatch(/^---\nname: 'flow'\n/)
    expect(byPath.get('.claude/commands/pipeline-mixed-demo.md')).toContain('git checkout -b feature')
    expect(byPath.get('.claude/commands/pipeline-mixed-demo.md')).toContain('auto')
    expect(byPath.get('.claude/agents/custom.md')).toContain('Delegate to the existing project agent named "legacy-reviewer"')
    expect(byPath.get('.claude/agents/custom.md')).toContain('Ensure the "Agent" (formerly "Task") tool is available to this wrapper.')
  })
  it('GOLDEN: mixed compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})

describe('claudeCodeAdapter.compile (runtime fields)', () => {
  const files = claudeCodeAdapter.compile(runtimePipeline, emptyRoot)
  const byPath = new Map(files.map(f => [f.path, f.content]))

  it('task instructions land between the builtin template and the flow section', () => {
    const audit = byPath.get('.claude/agents/audit.md') ?? ''
    expect(audit).toContain('Implement exactly the assigned task from the plan. Keep changes minimal and consistent with existing style.\n\n## Task\n审查 ${input.branch} 上的变更\n\n## Flow')
  })
  it('entry command lists inputs, verification and pipeline checks', () => {
    const entry = byPath.get('.claude/commands/pipeline-runtime-demo.md') ?? ''
    expect(entry).toContain('Inputs:')
    expect(entry).toContain('Verify: run "pnpm test" after this step')
    expect(entry).toContain('On failure: continue with the next step')
    expect(entry).toContain('Pipeline verification:')
  })
  it('provider does not change the compiled files', () => {
    const withoutProvider: Pipeline = {
      ...runtimePipeline,
      nodes: runtimePipeline.nodes.map(n => {
        if (n.id !== 'audit') return n
        const stripped = { ...n }
        delete stripped.provider
        return stripped
      }),
    }
    expect(claudeCodeAdapter.compile(withoutProvider, emptyRoot)).toEqual(files)
  })
  it('GOLDEN: runtime compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})

describe('claudeCodeAdapter.compile (conditional branches)', () => {
  const byPath = new Map(claudeCodeAdapter.compile(conditionalPipeline, emptyRoot).map(f => [f.path, f.content]))

  it('emits ordered entry steps with explicit success/failure skip rules and soft-constraint scope', () => {
    const entry = byPath.get('.claude/commands/pipeline-conditional.md') ?? ''
    expect(entry.indexOf('1. verify:')).toBeGreaterThanOrEqual(0)
    expect(entry.indexOf('2. deploy:')).toBeGreaterThan(entry.indexOf('1. verify:'))
    expect(entry.indexOf('3. repair:')).toBeGreaterThan(entry.indexOf('2. deploy:'))
    expect(entry).toContain('run this step only if verify succeeded; skip it if verify failed')
    expect(entry).toContain('run this step only if verify failed; skip it if verify succeeded')
    expect(entry).toContain('prompt-level soft constraints')
    expect(entry).toContain('not server-side scheduling or execution')
  })

  it('emits outgoing and incoming branch instructions into agent Flow sections', () => {
    const verify = byPath.get('.claude/agents/verify.md') ?? ''
    expect(verify).toContain('when this step succeeds, hand off to deploy')
    expect(verify).toContain('when this step fails, hand off to repair')
    expect(byPath.get('.claude/agents/deploy.md')).toContain('run this step only if verify succeeded; skip it if verify failed')
    expect(byPath.get('.claude/agents/repair.md')).toContain('run this step only if verify failed; skip it if verify succeeded')
    expect(verify).toContain('not server-side scheduling')
  })
})

describe('claudeCodeAdapter.compile (edge cases)', () => {
  it('agent node without template falls back to node id, never renders "undefined"', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'notpl', targets: ['claude-code'],
      nodes: [{ id: 'worker', type: 'agent' }],
      edges: [],
    }
    const files = claudeCodeAdapter.compile(p, emptyRoot)
    const agent = files.find(f => f.path === '.claude/agents/worker.md')
    expect(agent).toBeDefined()
    expect(agent?.content).not.toContain('undefined')
    expect(agent?.content).toContain('worker')
  })
  it('skill node without template falls back to node id in path and body', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'skl', targets: ['claude-code'],
      nodes: [{ id: 'custom-skill', type: 'skill' }],
      edges: [],
    }
    const files = claudeCodeAdapter.compile(p, emptyRoot)
    const skill = files.find(f => f.path === '.claude/skills/custom-skill/SKILL.md')
    expect(skill).toBeDefined()
    expect(skill?.content).not.toContain('undefined')
    expect(skill?.content).toContain('custom-skill')
    expect(skill?.content).toContain("description: 'custom-skill'")
  })
  it('rejects skill template with path separators or traversal', () => {
    for (const template of ['../evil', 'a/b', '.hidden']) {
      const p: Pipeline = {
        apiVersion: 'caesarflow/v1', name: 'evil', targets: ['claude-code'],
        nodes: [{ id: 's', type: 'skill', template }],
        edges: [],
      }
      expect(() => claudeCodeAdapter.compile(p, emptyRoot)).toThrow(/template/)
    }
  })
  it('skill node with instructions puts the Task section between the skill body and the flow section', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'skilltask', targets: ['claude-code'],
      nodes: [{ id: 'flow', type: 'skill', template: 'git-workflow', instructions: '只提交相关文件' }],
      edges: [],
    }
    const skill = claudeCodeAdapter.compile(p, emptyRoot).find(f => f.path === '.claude/skills/git-workflow/SKILL.md')
    expect(skill?.content).toContain('no leftover debug code.\n\n## Task\n只提交相关文件\n\n## Flow')
  })
  it('non-builtin agent with instructions puts the Task section between the spawn hint and the flow section', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'delegatetask', targets: ['claude-code'],
      nodes: [{ id: 'custom', type: 'agent', template: 'legacy-reviewer', instructions: '只审查变更' }],
      edges: [],
    }
    const agent = claudeCodeAdapter.compile(p, emptyRoot).find(f => f.path === '.claude/agents/custom.md')
    expect(agent?.content).toContain('tool is available to this wrapper.\n\n## Task\n只审查变更\n\n## Flow')
  })
})

// —— HOOK_SCRIPT v2 真执行测试：把编译产物脚本落盘，用 node 以 stdin JSON 驱动，
// 断言 .caesarflow/sessions/<id>.jsonl 的事件形状（元数据粒度契约的最终防线）——
describe('HOOK_SCRIPT v2 (real execution)', () => {
  const runHook = (tmp: string, sessionId: string, payload: object): void => {
    writeFileSync(join(tmp, 'caesarflow-report.mjs'), claudeCodeAdapter.compile(pipeline, emptyRoot)
      .find(f => f.path === '.claude/hooks/caesarflow-report.mjs')?.content ?? '')
    const r = spawnSync('node', [join(tmp, 'caesarflow-report.mjs')], {
      input: JSON.stringify({ session_id: sessionId, ...payload }),
      cwd: tmp, encoding: 'utf8', timeout: 10000,
    })
    expect(r.status, r.stderr).toBe(0)
  }
  const readSession = (tmp: string, sessionId: string): object[] =>
    readFileSync(join(tmp, '.caesarflow/sessions', `${sessionId}.jsonl`), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l) as object)

  it('records the name of a project-local Skill call without its arguments', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'skill-1', { hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_use_id: 'call-1',
        tool_input: { skill: 'release-check', args: 'private arguments' } })
      expect(readSession(tmp, 'skill-1')).toEqual([
        { ts: expect.any(Number), event: 'tool_start', tool: 'Skill', callId: 'call-1', skill: 'release-check' },
      ])
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })

  it('PreToolUse Write → tool_start with path only (file content never leaks)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'w1', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'src/a.ts', content: 'SECRET FILE CONTENT' } })
      const events = readSession(tmp, 'w1')
      expect(events).toEqual([{ ts: expect.any(Number), event: 'tool_start', tool: 'Write', path: 'src/a.ts' }])
      expect(JSON.stringify(events)).not.toContain('SECRET')
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('PreToolUse Bash → tool_start with description and command truncated to 200 chars', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'b1', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo '.padEnd(201, 'x'), description: 'Check the directory' } })
      const events = readSession(tmp, 'b1') as Array<{ event: string; tool: string; command?: string }>
      expect(events).toHaveLength(1)
      expect(events[0]?.command).toHaveLength(200)
      expect(events[0]).toHaveProperty('description', 'Check the directory')
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('records a project-local search and correlates explicit failures', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      const call = { tool_name: 'Grep', tool_use_id: 'search-1', tool_input: { pattern: 'todo', path: '/somewhere' } }
      runHook(tmp, 'g1', { ...call, hook_event_name: 'PreToolUse' })
      runHook(tmp, 'g1', { ...call, hook_event_name: 'PostToolUseFailure', error: 'private-error' })
      expect(readSession(tmp, 'g1')).toEqual([
        { ts: expect.any(Number), event: 'tool_start', tool: 'Grep', callId: 'search-1', pattern: 'todo', scope: '/somewhere' },
        { ts: expect.any(Number), event: 'tool_done', tool: 'Grep', callId: 'search-1', status: 'failed' },
      ])
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('PostToolUse → tool_done with tool name only (no ok field: payload carries no status)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'd1', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'a.ts' } })
      expect(readSession(tmp, 'd1')).toEqual([{ ts: expect.any(Number), event: 'tool_done', tool: 'Edit' }])
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('Task/Agent spawn tools → node_start only, never tool events (no double records)', () => {
    for (const toolName of ['Task', 'Agent']) {
      const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
      try {
        runHook(tmp, 't1', { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: { subagent_type: 'implementer' } })
        expect(readSession(tmp, 't1')).toEqual([{ ts: expect.any(Number), event: 'node_start', node: 'implementer' }])
      } finally { rmSync(tmp, { recursive: true, force: true }) }
    }
  })
  it('PostToolUse for Task/Agent writes nothing (node path owns spawn lifecycle)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 't2', { hook_event_name: 'PostToolUse', tool_name: 'Task', tool_input: { subagent_type: 'implementer' } })
      expect(() => readSession(tmp, 't2')).toThrow()
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('SubagentStart/SubagentStop → node events unchanged (existing behavior preserved)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 's1', { hook_event_name: 'SubagentStart', agent_type: 'reviewer' })
      runHook(tmp, 's1', { hook_event_name: 'SubagentStop', agent_type: 'reviewer' })
      const events = readSession(tmp, 's1')
      expect(events).toEqual([
        { ts: expect.any(Number), event: 'node_start', node: 'reviewer' },
        { ts: expect.any(Number), event: 'node_done', node: 'reviewer' },
      ])
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('NotebookEdit → tool_start with notebook_path', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'n1', { hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: 'n.ipynb' } })
      expect(readSession(tmp, 'n1')).toEqual([{ ts: expect.any(Number), event: 'tool_start', tool: 'NotebookEdit', path: 'n.ipynb' }])
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('session_id is sanitized into the filename (parity with opencode writeRecord; traversal impossible)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, '../evil', { hook_event_name: 'PreToolUse', tool_name: 'Grep' })
      // `../evil` → `___evil`（非 [A-Za-z0-9_-] 一律替换为 _，与 opencode 侧同一字母表）
      expect(readSession(tmp, '___evil')).toHaveLength(1)
      // 未消毒时的落点（目录穿越目标）必须不存在
      expect(existsSync(join(tmp, '.caesarflow/evil.jsonl'))).toBe(false)
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
  it('non-string subagent_type/agent_type is skipped silently (node stays a string)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cf-hook-'))
    try {
      runHook(tmp, 'm2a', { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: { subagent_type: 42 } })
      runHook(tmp, 'm2b', { hook_event_name: 'SubagentStart', agent_type: { shape: 'violation' } })
      expect(() => readSession(tmp, 'm2a')).toThrow()
      expect(() => readSession(tmp, 'm2b')).toThrow()
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  })
})
