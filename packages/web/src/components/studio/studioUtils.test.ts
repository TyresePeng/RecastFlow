import { describe, expect, it } from 'vitest'
import type { GraphData, GraphNode } from '../../lib/graph'
import { changeGraphNodeType, cloneGraph, duplicateGraphNode, inspectGraph, referencingNodes } from './studioUtils'

function runtimeAgent(): GraphNode {
  return {
    id: 'agent-a',
    type: 'agent',
    template: 'spec-writer',
    model: 'sonnet',
    tools: ['Read'],
    instructions: 'Review the change',
    verify: ['pnpm test'],
    outputs: [{ name: 'report', type: 'json' }],
    retry: { max: 3, on: 'transient', backoffMs: 5000 },
    timeoutMs: 900000,
    continueOnError: true,
    provider: 'anthropic',
    position: { x: 10, y: 20 },
  }
}

function runtimeGraph(): GraphData {
  return {
    name: 'runtime-demo',
    targets: ['claude-code'],
    inputs: [{ name: 'branch', default: 'feature/dev' }],
    nodes: [runtimeAgent()],
    edges: [],
  }
}

describe('studioUtils runtime fields', () => {
  it('referencingNodes finds command, verify and instructions that use an input', () => {
    const graph = runtimeGraph()
    graph.nodes = [
      { id: 'command-ref', type: 'command', command: 'git checkout ${input.branch}', position: { x: 0, y: 0 } },
      { id: 'verify-ref', type: 'agent', verify: ['echo ${input.branch}'], position: { x: 1, y: 1 } },
      { id: 'instructions-ref', type: 'skill', instructions: 'Review ${input.branch}', position: { x: 2, y: 2 } },
      { id: 'other-ref', type: 'agent', instructions: 'Review ${input.other}', position: { x: 3, y: 3 } },
    ]

    expect(referencingNodes(graph, 'branch')).toEqual(['command-ref', 'verify-ref', 'instructions-ref'])
  })

  it('cloneGraph deep-copies nested runtime fields', () => {
    const graph = runtimeGraph()
    const clone = cloneGraph(graph)
    clone.inputs![0]!.name = 'changed'
    clone.nodes[0]!.retry!.max = 7
    clone.nodes[0]!.outputs![0]!.name = 'changed-output'
    clone.nodes[0]!.verify!.push('pnpm lint')

    expect(graph.inputs?.[0]?.name).toBe('branch')
    expect(graph.nodes[0]?.retry?.max).toBe(3)
    expect(graph.nodes[0]?.outputs?.[0]?.name).toBe('report')
    expect(graph.nodes[0]?.verify).toEqual(['pnpm test'])
  })

  it('duplicateGraphNode deep-copies nested runtime fields', () => {
    const graph = runtimeGraph()
    const duplicate = duplicateGraphNode(graph, 'agent-a')!
    duplicate.retry!.max = 7
    duplicate.outputs![0]!.name = 'changed-output'
    duplicate.verify!.push('pnpm lint')

    expect(graph.nodes[0]?.retry?.max).toBe(3)
    expect(graph.nodes[0]?.outputs?.[0]?.name).toBe('report')
    expect(graph.nodes[0]?.verify).toEqual(['pnpm test'])
  })

  it('does not duplicate YAML-only control nodes', () => {
    const graph = runtimeGraph()
    graph.nodes = [{ id: 'each', type: 'foreach', over: 'items', body: 'body', position: { x: 0, y: 0 } }]
    expect(duplicateGraphNode(graph, 'each')).toBeNull()
  })

  it('changeGraphNodeType drops fields the new type does not allow', () => {
    expect(changeGraphNodeType(runtimeAgent(), 'gate')).toEqual({
      id: 'agent-a',
      type: 'gate',
      mode: 'human',
      position: { x: 10, y: 20 },
    })

    expect(changeGraphNodeType(runtimeAgent(), 'command')).toEqual({
      id: 'agent-a',
      type: 'command',
      command: '',
      verify: ['pnpm test'],
      outputs: [{ name: 'report', type: 'json' }],
      retry: { max: 3, on: 'transient', backoffMs: 5000 },
      timeoutMs: 900000,
      continueOnError: true,
      position: { x: 10, y: 20 },
    })

    const skill = changeGraphNodeType(runtimeAgent(), 'skill')
    expect(skill.provider).toBeUndefined()
    expect(skill.instructions).toBe('Review the change')
    expect(skill.verify).toEqual(['pnpm test'])
    expect(skill.outputs).toEqual([{ name: 'report', type: 'json' }])
    expect(skill.retry).toEqual({ max: 3, on: 'transient', backoffMs: 5000 })
    expect(skill.timeoutMs).toBe(900000)
    expect(skill.continueOnError).toBe(true)
  })

  it('changeGraphNodeType removes incompatible control fields in both directions', () => {
    const each: GraphNode = {
      id: 'each', type: 'foreach', over: 'items', as: 'item', maxParallel: 2, body: 'body', position: { x: 1, y: 2 },
    }
    expect(changeGraphNodeType(each, 'agent')).toEqual({ id: 'each', type: 'agent', position: { x: 1, y: 2 } })

    const loop: GraphNode = {
      id: 'again', type: 'loop', max: 3, body: 'body', until: { node: 'check', verify: 'pass' }, position: { x: 3, y: 4 },
    }
    expect(changeGraphNodeType(loop, 'command')).toEqual({ id: 'again', type: 'command', command: '', position: { x: 3, y: 4 } })

    const toLoop = changeGraphNodeType(runtimeAgent(), 'loop')
    expect(toLoop).toEqual({ id: 'agent-a', type: 'loop', position: { x: 10, y: 20 } })
  })

  it('inspectGraph flags runtime fields on node types that do not allow them', () => {
    const graph = runtimeGraph()
    graph.nodes.push({
      id: 'approval',
      type: 'gate',
      mode: 'human',
      verify: ['pnpm test'],
      position: { x: 30, y: 40 },
    })

    expect(inspectGraph(graph)).toContainEqual({
      level: 'error',
      node: 'approval',
      message: '"verify" 不能用于 gate 节点',
    })
    expect(inspectGraph(runtimeGraph()).filter(issue => issue.message.includes('不能用于'))).toEqual([])
  })
})
