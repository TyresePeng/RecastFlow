import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { opencodeAdapter } from '../src/opencode.js'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'

const yaml = readFileSync(new URL('../../../pipelines/example.cf.yaml', import.meta.url), 'utf8')
const loaded = loadPipeline(yaml)
if (!loaded.ok) throw new Error('example pipeline must be valid')
const pipeline = loaded.pipeline as Pipeline
const mixed = loadPipeline(readFileSync(new URL('./fixtures/mixed.cf.yaml', import.meta.url), 'utf8'))
if (!mixed.ok) throw new Error('mixed fixture must be valid')
const mixedPipeline = mixed.pipeline as Pipeline
const conditionalPipeline: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'conditional', targets: ['opencode'],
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
// 用空临时根保证跨机器确定性
const emptyRoot = mkdtempSync(join(tmpdir(), 'cf-oc-empty-'))
afterAll(() => rmSync(emptyRoot, { recursive: true, force: true }))

describe('opencodeAdapter.compile (example)', () => {
  const files = opencodeAdapter.compile(pipeline, emptyRoot)
  const byPath = new Map(files.map(f => [f.path, f.content]))

  it('emits one agent file per agent node under .opencode/agent/', () => {
    expect(byPath.get('.opencode/agent/specify.md')).toMatch(/^---\n/)
    expect(byPath.get('.opencode/agent/plan.md')).toBeDefined()
    expect(byPath.get('.opencode/agent/implement.md')).toBeDefined()
  })
  it('emits entry command under .opencode/commands/', () => {
    expect(byPath.get('.opencode/commands/pipeline-feature-dev.md')).toContain('human-review')
    expect(byPath.get('.opencode/commands/pipeline-feature-dev.md')).toMatch(/AskUserQuestion/)
  })
  it('emits plugin source with tool.execute hooks and sessionID', () => {
    const plugin = byPath.get('.opencode/plugins/caesarflow.ts') as string
    expect(plugin).toContain("tool.execute.before")
    expect(plugin).toContain("tool.execute.after")
    expect(plugin).toContain('sessionID')
    expect(plugin).toContain('.caesarflow/sessions')
  })
  it('v2: plugin intercepts ALL tools → tool_start/tool_done (not only task/subagent)', () => {
    const plugin = byPath.get('.opencode/plugins/caesarflow.ts') as string
    expect(plugin).toContain("'tool_start'")
    expect(plugin).toContain("'tool_done'")
    expect(plugin).toContain('COMMAND_LIMIT')
    // task/subagent exclusion from the tool-event path (node path owns spawn lifecycle)
    expect(plugin).toContain("const isSpawn = (tool: string): boolean => tool === 'task' || tool === 'subagent'")
  })
  it('v2: metadata extraction is defensive multi-key (path) + bash-only command cap', () => {
    const plugin = byPath.get('.opencode/plugins/caesarflow.ts') as string
    expect(plugin).toContain("'filePath'")
    expect(plugin).toContain("'file_path'")
    expect(plugin).toContain("tool === 'bash'")
  })
  it('v2: gate spike conclusion recorded in header (no question tool; permission.ask boundary)', () => {
    const plugin = byPath.get('.opencode/plugins/caesarflow.ts') as string
    expect(plugin).toContain('GATE SPIKE')
    expect(plugin).toContain('permission.ask')
  })
  it('does NOT emit .claude/ artifacts', () => {
    for (const f of files) expect(f.path.startsWith('.claude/')).toBe(false)
  })
  it('all paths relative, no traversal', () => {
    for (const f of files) {
      expect(f.path.startsWith('/')).toBe(false)
      expect(f.path.includes('..')).toBe(false)
    }
  })
  it('GOLDEN: full compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})

describe('opencodeAdapter.compile (mixed)', () => {
  const files = opencodeAdapter.compile(mixedPipeline, emptyRoot)
  const byPath = new Map(files.map(f => [f.path, f.content]))
  it('skill/agent-template/command nodes compile correctly', () => {
    expect(byPath.get('.opencode/skills/git-workflow/SKILL.md')).toMatch(/^---\n/)
    expect(byPath.get('.opencode/agent/custom.md')).toContain('legacy-reviewer')
    expect(byPath.get('.opencode/agent/custom.md')).toContain('Ensure the "task" tool')
    expect(byPath.get('.opencode/agent/custom.md')).not.toContain('formerly')
    expect(byPath.get('.opencode/commands/pipeline-mixed-demo.md')).toContain('git checkout -b feature')
  })
  it('GOLDEN: mixed compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})

describe('opencodeAdapter.compile (conditional branches)', () => {
  const byPath = new Map(opencodeAdapter.compile(conditionalPipeline, emptyRoot).map(f => [f.path, f.content]))

  it('emits ordered entry steps with explicit success/failure skip rules and soft-constraint scope', () => {
    const entry = byPath.get('.opencode/commands/pipeline-conditional.md') ?? ''
    expect(entry.indexOf('1. verify:')).toBeGreaterThanOrEqual(0)
    expect(entry.indexOf('2. deploy:')).toBeGreaterThan(entry.indexOf('1. verify:'))
    expect(entry.indexOf('3. repair:')).toBeGreaterThan(entry.indexOf('2. deploy:'))
    expect(entry).toContain('run this step only if verify succeeded; skip it if verify failed')
    expect(entry).toContain('run this step only if verify failed; skip it if verify succeeded')
    expect(entry).toContain('prompt-level soft constraints')
    expect(entry).toContain('not server-side scheduling or execution')
  })

  it('emits outgoing and incoming branch instructions into agent Flow sections', () => {
    const verify = byPath.get('.opencode/agent/verify.md') ?? ''
    expect(verify).toContain('when this step succeeds, hand off to deploy')
    expect(verify).toContain('when this step fails, hand off to repair')
    expect(byPath.get('.opencode/agent/deploy.md')).toContain('run this step only if verify succeeded; skip it if verify failed')
    expect(byPath.get('.opencode/agent/repair.md')).toContain('run this step only if verify failed; skip it if verify succeeded')
    expect(verify).toContain('not server-side scheduling')
  })
})

describe('opencodeAdapter.compile (edge cases)', () => {
  it('agent node without template falls back to node id, never renders "undefined"', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'notpl', targets: ['opencode'],
      nodes: [{ id: 'worker', type: 'agent' }],
      edges: [],
    }
    const files = opencodeAdapter.compile(p, emptyRoot)
    const agent = files.find(f => f.path === '.opencode/agent/worker.md')
    expect(agent).toBeDefined()
    expect(agent?.content).not.toContain('undefined')
    expect(agent?.content).toContain('worker')
  })
  it('skill node without template falls back to node id in path and body', () => {
    const p: Pipeline = {
      apiVersion: 'caesarflow/v1', name: 'skl', targets: ['opencode'],
      nodes: [{ id: 'custom-skill', type: 'skill' }],
      edges: [],
    }
    const files = opencodeAdapter.compile(p, emptyRoot)
    const skill = files.find(f => f.path === '.opencode/skills/custom-skill/SKILL.md')
    expect(skill).toBeDefined()
    expect(skill?.content).not.toContain('undefined')
    expect(skill?.content).toContain('custom-skill')
    expect(skill?.content).toContain("description: 'custom-skill'")
  })
  it('rejects skill template with path separators or traversal', () => {
    for (const template of ['../evil', 'a/b', '.hidden']) {
      const p: Pipeline = {
        apiVersion: 'caesarflow/v1', name: 'evil', targets: ['opencode'],
        nodes: [{ id: 's', type: 'skill', template }],
        edges: [],
      }
      expect(() => opencodeAdapter.compile(p, emptyRoot)).toThrow(/template/)
    }
  })
})
