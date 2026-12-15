import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validateGraph } from '@recastflow/core'
import { BUILTIN_AGENT_TEMPLATES, BUILTIN_PIPELINES, checkTemplates, resolveAgentTemplate } from '../src/templates.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-tpl-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('builtin tables', () => {
  it('has the four pipeline templates with valid shape', () => {
    for (const name of ['feature-dev', 'bugfix', 'refactor', 'role-pack']) {
      expect(BUILTIN_PIPELINES[name], name).toBeDefined()
    }
  })
  it('every builtin pipeline references only known agent templates', () => {
    for (const p of Object.values(BUILTIN_PIPELINES)) {
      const known = new Set(Object.keys(BUILTIN_AGENT_TEMPLATES))
      for (const n of p.nodes) {
        if (n.template) expect(known.has(n.template), `${p.name}/${n.id}`).toBe(true)
      }
    }
  })
})

describe('resolveAgentTemplate', () => {
  it('builtin first', () => {
    expect(resolveAgentTemplate('spec-writer', root)?.source).toBe('builtin')
  })
  it('project agent dir second', () => {
    mkdirSync(join(root, '.claude/agents'), { recursive: true })
    writeFileSync(join(root, '.claude/agents/custom-x.md'), '---\n---\n')
    expect(resolveAgentTemplate('custom-x', root)?.source).toBe('project')
  })
  it('finds project agents under .opencode/agent', () => {
    mkdirSync(join(root, '.opencode/agent'), { recursive: true })
    writeFileSync(join(root, '.opencode/agent/oc-x.md'), '---\n---\n')
    expect(resolveAgentTemplate('oc-x', root)?.source).toBe('project')
  })
  it('undefined when nowhere', () => {
    expect(resolveAgentTemplate('nope', root)).toBeUndefined()
  })
})

describe('checkTemplates', () => {
  it('reports missing skill template refs as issues', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'ghost-skill' }], edges: [],
    })
    expect(issues).toEqual([{ node: 's', template: 'ghost-skill' }])
  })
  it('passes for project skill templates', () => {
    mkdirSync(join(root, '.claude/skills/git-x'), { recursive: true })
    writeFileSync(join(root, '.claude/skills/git-x/SKILL.md'), '---\n---\n')
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'git-x' }], edges: [],
    })
    expect(issues).toEqual([])
  })
  it('passes for builtin skill templates', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 's', type: 'skill', template: 'git-workflow' }], edges: [],
    })
    expect(issues).toEqual([])
  })
  it('reports missing template refs as issues', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'ghost' }, { id: 'b', type: 'agent', template: 'spec-writer' }],
      edges: [],
    })
    expect(issues).toEqual([{ node: 'a', template: 'ghost' }])
  })
  it('reports missing template refs inside groups', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'each', type: 'foreach', over: 'items', body: 'body' }], edges: [],
      groups: [{ id: 'body', nodes: [{ id: 'inner', type: 'agent', template: 'group-ghost' }], edges: [] }],
    })
    expect(issues).toEqual([{ node: 'inner', template: 'group-ghost' }])
  })
  it('passes when all templates resolvable', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }], edges: [],
    })
    expect(issues).toEqual([])
  })
  it('all builtin pipelines pass validateGraph', () => {
    for (const p of Object.values(BUILTIN_PIPELINES)) {
      expect(validateGraph(p), p.name).toEqual([])
    }
  })
})
