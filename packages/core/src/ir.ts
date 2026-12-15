import { createHash } from 'node:crypto'
import {
  normalizeEdge,
  type NormalizedPipelineEdge,
  type Pipeline,
  type PipelineNode,
} from './schema.js'

export type IRInput = {
  name: string
  type: 'string' | 'list'
  required: boolean
  default?: string
  description?: string
}

export type IREnv = { name: string; required: boolean }

export type IRNode = {
  id: string
  executor: PipelineNode['type']
  deps: string[]
  spec: Record<string, unknown>
  verify: string[]
  outputs: string[]
  retry: { max: number; on: 'always' | 'transient'; backoffMs: number }
  timeoutMs: number | undefined
  continueOnError: boolean
}

export type Scope = { nodes: IRNode[]; edges: NormalizedPipelineEdge[] }

export type PipelineIR = {
  apiVersion: 'caesarflow/v1'
  name: string
  irHash: string
  inputs: IRInput[]
  env: IREnv[]
  verify: string[]
  maxParallel: number
  top: Scope
  scopes: Record<string, Scope>
}

function normalizedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizedValue)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, normalizedValue(item)]),
  )
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizedValue(value))
}

function nodeSpec(node: PipelineNode): Record<string, unknown> {
  switch (node.type) {
    case 'command':
      return { command: node.command }
    case 'gate':
      return { mode: node.mode }
    case 'foreach':
      return {
        over: node.over,
        ...(node.as === undefined ? {} : { as: node.as }),
        maxParallel: node.maxParallel ?? 1,
        body: node.body,
      }
    case 'loop':
      return {
        max: node.max,
        ...(node.until === undefined ? {} : { until: { ...node.until } }),
        body: node.body,
      }
    case 'agent':
    case 'skill':
      return {
        ...(node.template === undefined ? {} : { template: node.template }),
        ...(node.model === undefined ? {} : { model: node.model }),
        ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
        ...(node.instructions === undefined ? {} : { instructions: node.instructions }),
        ...(node.provider === undefined ? {} : { provider: node.provider }),
      }
  }
}

function compileScope(nodes: PipelineNode[], rawEdges: Pipeline['edges']): Scope {
  const edges = rawEdges.map(normalizeEdge)
  return {
    nodes: nodes.map((node): IRNode => ({
      id: node.id,
      executor: node.type,
      deps: nodes.filter(candidate => edges.some(edge => edge.from === candidate.id && edge.to === node.id)).map(candidate => candidate.id),
      spec: nodeSpec(node),
      verify: [...(node.verify ?? [])],
      outputs: (node.outputs ?? []).map(output => output.name),
      retry: {
        max: node.retry?.max ?? 0,
        on: node.retry?.on ?? 'always',
        backoffMs: node.retry?.backoffMs ?? 0,
      },
      timeoutMs: node.timeoutMs,
      continueOnError: node.continueOnError ?? false,
    })),
    edges,
  }
}

export function compilePipelineIR(pipeline: Pipeline): PipelineIR {
  const body = {
    apiVersion: pipeline.apiVersion,
    name: pipeline.name,
    inputs: (pipeline.inputs ?? []).map(input => ({
      name: input.name,
      type: input.type ?? 'string',
      required: input.required ?? false,
      ...(input.default === undefined ? {} : { default: input.default }),
      ...(input.description === undefined ? {} : { description: input.description }),
    })),
    env: (pipeline.env ?? []).map(env => ({ name: env.name, required: env.required ?? false })),
    verify: [...(pipeline.verify ?? [])],
    maxParallel: pipeline.maxParallel ?? 1,
    top: compileScope(pipeline.nodes, pipeline.edges),
    scopes: Object.fromEntries((pipeline.groups ?? []).map(group => [
      group.id,
      compileScope(group.nodes, group.edges ?? []),
    ])),
  }
  const irHash = createHash('sha256').update(canonicalJson(body)).digest('hex')
  return { ...body, irHash }
}
