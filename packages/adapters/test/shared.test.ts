import { describe, expect, it } from 'vitest'
import { artifactPath, renderFrontmatter, flowSection, entryCommand } from '../src/shared.js'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'

const p: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'human' },
    { id: 'c', type: 'command', command: 'git commit' },
  ],
  edges: [['a', 'g'], ['g', 'c']],
}

describe('artifactPath', () => {
  it('docs/recastflow/<pipeline>/<node>.md', () => {
    expect(artifactPath('demo', 'a')).toBe('docs/recastflow/demo/a.md')
  })
})

const autoP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'auto', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'auto' },
    { id: 'c', type: 'command', command: 'git commit' },
  ],
  edges: [['a', 'g'], ['g', 'c']],
}

const autoFinalP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'autofinal', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'auto' },
  ],
  edges: [['a', 'g']],
}

const skillP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'skillflow', targets: ['claude-code'],
  nodes: [{ id: 's', type: 'skill', template: 'my-skill' }],
  edges: [],
}

const noDescP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'nodesc', targets: ['claude-code'],
  nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }],
  edges: [],
}

const branchP: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'branch', targets: ['claude-code', 'opencode'],
  nodes: [
    { id: 'prepare', type: 'agent', template: 'spec-writer' },
    { id: 'test', type: 'command', command: 'npm test' },
    // 故意让 repair 先于 deploy 声明：拓扑出队顺序应由边声明决定。
    { id: 'repair', type: 'agent', template: 'implementer' },
    { id: 'deploy', type: 'agent', template: 'implementer' },
  ],
  edges: [
    ['prepare', 'test'],
    { from: 'test', to: 'deploy', when: 'on-success', label: 'green' },
    { from: 'test', to: 'repair', when: 'on-failure', label: 'red' },
  ],
}

describe('renderFrontmatter', () => {
  it('renders --- block, skips empty values', () => {
    const fm = renderFrontmatter({ name: 'a', tools: ['Read', 'Glob'], model: undefined, description: '' })
    expect(fm).toBe("---\nname: 'a'\ntools:\n  - 'Read'\n  - 'Glob'\n---\n")
  })
  it('single-quotes scalars and doubles embedded quotes', () => {
    expect(renderFrontmatter({ description: 'Builds a: thing' })).toContain("description: 'Builds a: thing'")
    expect(renderFrontmatter({ title: 'C# guide' })).toBe("---\ntitle: 'C# guide'\n---\n")
    expect(renderFrontmatter({ name: "it's" })).toBe("---\nname: 'it''s'\n---\n")
  })
})

describe('flowSection', () => {
  it('states upstream artifacts, own artifact, downstream handoff', () => {
    const s = flowSection(p, { id: 'a', type: 'agent', template: 'spec-writer' })
    expect(s).toContain('docs/recastflow/demo/a.md')
    expect(s).toContain('No upstream node')
    expect(s).toContain('g')
  })
  it('gate flow mentions waiting for human approval', () => {
    expect(flowSection(p, { id: 'g', type: 'gate', mode: 'human' })).toMatch(/approval/i)
  })
  it('auto gate hands off downstream without approval ask', () => {
    const s = flowSection(autoP, { id: 'g', type: 'gate', mode: 'auto' })
    expect(s).toContain('Gate (auto)')
    expect(s).toContain('proceed to c')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('auto gate as final node closes the pipeline without approval ask', () => {
    const s = flowSection(autoFinalP, { id: 'g', type: 'gate', mode: 'auto' })
    expect(s).toContain('close the pipeline')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('command node skips the artifact line', () => {
    const s = flowSection(p, { id: 'c', type: 'command', command: 'git commit' })
    expect(s).not.toContain('Your artifact')
  })
  it('compiles success/failure outgoing branches as explicit soft prompt instructions', () => {
    const s = flowSection(branchP, branchP.nodes[1]!)
    expect(s).toContain('when this step succeeds, hand off to deploy; when it fails, do not hand off to deploy')
    expect(s).toContain('when this step fails, hand off to repair; when it succeeds, do not hand off to repair')
    expect(s).toContain('on-success, label "green"')
    expect(s).toContain('on-failure, label "red"')
    expect(s).toContain('prompt-level soft constraints')
    expect(s).toContain('not server-side scheduling')
  })
  it('compiles each conditional target with its own run/skip incoming rule', () => {
    const success = flowSection(branchP, branchP.nodes.find(n => n.id === 'deploy')!)
    expect(success).toContain('run this step only if test succeeded; skip it if test failed')
    expect(success).not.toContain('run this step only if test failed')
    const failure = flowSection(branchP, branchP.nodes.find(n => n.id === 'repair')!)
    expect(failure).toContain('run this step only if test failed; skip it if test succeeded')
    expect(failure).not.toContain('run this step only if test succeeded')
  })
  it('keeps legacy tuples and explicit always objects byte-for-byte equivalent', () => {
    const alwaysP: Pipeline = {
      ...p,
      edges: [
        { from: 'a', to: 'g', when: 'always' },
        { from: 'g', to: 'c', when: 'always' },
      ],
    }
    expect(entryCommand(alwaysP)).toBe(entryCommand(p))
    for (const node of p.nodes) expect(flowSection(alwaysP, node)).toBe(flowSection(p, node))
  })
})

describe('entryCommand', () => {
  it('lists ordered steps with gate and command notes', () => {
    const s = entryCommand(p)
    expect(s).toContain('a')
    expect(s).toContain('AskUserQuestion')
    expect(s).toContain('git commit')
    expect(s).toContain('docs/recastflow/demo')
  })
  it('auto gate proceeds automatically without approval prompt', () => {
    const s = entryCommand(autoP)
    expect(s).toContain('GATE (auto')
    expect(s).not.toMatch(/approval/i)
    expect(s).not.toContain('AskUserQuestion')
  })
  it('skill node instructs following the skill, not subagent delegation', () => {
    const s = entryCommand(skillP)
    expect(s).toContain('follow the skill "my-skill"')
    expect(s).not.toContain('delegate via the subagent')
  })
  it('omits blank line when description is absent', () => {
    expect(entryCommand(noDescP)).not.toContain('\n\n\n')
  })
  it('omits the closing wait line for auto-only-gate pipelines', () => {
    expect(entryCommand(autoP)).not.toContain('stop and wait')
  })
  it('keeps the closing wait line for pipelines with human gates', () => {
    expect(entryCommand(p)).toContain('stop and wait')
  })
  it('keeps topological order and compiles both conditional paths in the entry command', () => {
    const s = entryCommand(branchP)
    const prepare = s.indexOf('1. prepare:')
    const test = s.indexOf('2. test:')
    const deploy = s.indexOf('3. deploy:')
    const repair = s.indexOf('4. repair:')
    expect(prepare).toBeGreaterThanOrEqual(0)
    expect(test).toBeGreaterThan(prepare)
    expect(deploy).toBeGreaterThan(test)
    expect(repair).toBeGreaterThan(deploy)
    expect(s).toContain('run this step only if test succeeded; skip it if test failed')
    expect(s).toContain('run this step only if test failed; skip it if test succeeded')
    expect(s).toContain('when this step succeeds, hand off to deploy')
    expect(s).toContain('when this step fails, hand off to repair')
    expect(s).toContain('prompt-level soft constraints')
    expect(s).toContain('not server-side scheduling or execution')
  })
})
