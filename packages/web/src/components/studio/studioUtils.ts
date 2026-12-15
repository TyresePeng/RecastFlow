import { CLI_IDS, findInputPlaceholders, ID_PATTERN, NODE_FIELD_TYPES, type NodeType, type Target } from '@recastflow/core'
import { parse as parseYaml, parseDocument } from 'yaml'
import { ApiError } from '../../lib/api'
import { slugifyNewId, type GraphData, type GraphNode } from '../../lib/graph'

export type StudioIssue = { level: 'error' | 'warning'; message: string; node?: string }
export type YamlErrorLocation = { line: number; column: number }
export type SaveConflict = { localYaml: string; remoteYaml: string; remoteRevision: string }

export function describeError(error: unknown, action: string): string {
  if (error instanceof ApiError) {
    return error.status === 0
      ? '网络错误：无法连接 recastflow server'
      : `${action} (${error.status})：${error.message}`
  }
  return error instanceof Error ? error.message : '未知错误'
}

export function cloneGraph(graph: GraphData): GraphData {
  return {
    ...graph,
    targets: [...graph.targets],
    ...(graph.inputs === undefined ? {} : { inputs: graph.inputs.map(input => ({ ...input })) }),
    ...(graph.env === undefined ? {} : { env: graph.env.map(item => ({ ...item })) }),
    ...(graph.verify === undefined ? {} : { verify: [...graph.verify] }),
    ...(graph.groups === undefined ? {} : {
      groups: graph.groups.map(group => ({
        ...group,
        nodes: group.nodes.map(node => ({
          ...node,
          ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
          ...(node.verify === undefined ? {} : { verify: [...node.verify] }),
          ...(node.outputs === undefined ? {} : { outputs: node.outputs.map(output => ({ ...output })) }),
          ...(node.retry === undefined ? {} : { retry: { ...node.retry } }),
          ...(node.until === undefined ? {} : { until: { ...node.until } }),
        })),
        edges: (group.edges ?? []).map(edge => Array.isArray(edge) ? [...edge] : { ...edge }),
      })),
    }),
    nodes: graph.nodes.map(copyNodeCollections),
    edges: graph.edges.map(edge => ({ ...edge })),
  }
}

function copyNodeCollections(node: GraphNode): GraphNode {
  return {
    ...node,
    position: { ...node.position },
    ...(node.tools === undefined ? {} : { tools: [...node.tools] }),
    ...(node.verify === undefined ? {} : { verify: [...node.verify] }),
    ...(node.outputs === undefined ? {} : { outputs: node.outputs.map(output => ({ ...output })) }),
    ...(node.retry === undefined ? {} : { retry: { ...node.retry } }),
    ...(node.until === undefined ? {} : { until: { ...node.until } }),
  }
}

export function graphPositions(graph: GraphData | null): Record<string, { x: number; y: number }> {
  return Object.fromEntries((graph?.nodes ?? []).map(node => [node.id, { ...node.position }]))
}

/** 即时预检只负责高频、可定位的问题；完整权威仍是 loadPipeline + server validate。 */
export function inspectGraph(graph: GraphData | null): StudioIssue[] {
  if (graph === null) return []
  const issues: StudioIssue[] = []
  const seen = new Set<string>()
  if (!ID_PATTERN.test(graph.name)) {
    issues.push({ level: 'error', message: `pipeline name "${graph.name}" 必须匹配 ${ID_PATTERN}` })
  }
  for (const node of graph.nodes) {
    if (!ID_PATTERN.test(node.id)) {
      issues.push({ level: 'error', node: node.id, message: `节点 id "${node.id}" 必须匹配 ${ID_PATTERN}` })
    }
    if (seen.has(node.id)) issues.push({ level: 'error', node: node.id, message: `节点 id "${node.id}" 重复` })
    seen.add(node.id)
    if (node.type === 'gate' && node.mode === undefined) {
      issues.push({ level: 'error', node: node.id, message: 'gate 节点缺少必填字段 "mode"' })
    }
    if (node.type === 'command' && !node.command?.trim()) {
      issues.push({ level: 'error', node: node.id, message: 'command 节点缺少必填字段 "command"' })
    }
    for (const [field, types] of NODE_FIELD_TYPES) {
      if (node[field] !== undefined && !types.includes(node.type)) {
        issues.push({ level: 'error', node: node.id, message: `"${field}" 不能用于 ${node.type} 节点` })
      }
    }
  }
  const ids = new Set(graph.nodes.map(node => node.id))
  for (const edge of graph.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      issues.push({ level: 'error', message: `连线 [${edge.from}, ${edge.to}] 引用了不存在的节点` })
    }
  }
  return issues
}

export function referencingNodes(graph: GraphData, name: string): string[] {
  return graph.nodes
    .filter(node => [
      node.command,
      node.instructions,
      ...(node.verify ?? []),
    ].some(text => text !== undefined && findInputPlaceholders(text).includes(name)))
    .map(node => node.id)
}

export function sanitizeIdBase(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'node' : cleaned
}

export function makeNode(graph: GraphData, type: NodeType, template?: string, position?: { x: number; y: number }): GraphNode {
  const node: GraphNode = {
    id: slugifyNewId(graph.nodes.map(item => item.id), sanitizeIdBase(template ?? type)),
    type,
    position: position ?? { x: 80 + (graph.nodes.length % 4) * 220, y: 80 + Math.floor(graph.nodes.length / 4) * 140 },
  }
  if (template !== undefined) node.template = template
  if (type === 'gate') node.mode = 'human'
  if (type === 'command') node.command = ''
  return node
}

export function duplicateGraphNode(graph: GraphData, id: string): GraphNode | null {
  const source = graph.nodes.find(node => node.id === id)
  if (source === undefined || source.type === 'foreach' || source.type === 'loop') return null
  return {
    ...copyNodeCollections(source),
    id: slugifyNewId(graph.nodes.map(node => node.id), `${source.id}-copy`),
    position: { x: source.position.x + 48, y: source.position.y + 48 },
  }
}

export function changeGraphNodeType(node: GraphNode, type: NodeType): GraphNode {
  const next: GraphNode = { ...node, type, position: { ...node.position } }
  for (const field of ['template', 'model', 'tools', 'mode', 'command', 'over', 'as', 'maxParallel', 'body', 'max', 'until'] as const) {
    delete next[field]
  }
  if (type === 'agent') {
    if (node.template !== undefined) next.template = node.template
    if (node.model !== undefined) next.model = node.model
    if (node.tools !== undefined) next.tools = [...node.tools]
  } else if (type === 'skill') {
    if (node.template !== undefined) next.template = node.template
  } else if (type === 'gate') {
    next.mode = node.mode === 'auto' ? 'auto' : 'human'
  } else if (type === 'command') {
    next.command = node.command ?? ''
  } else if (type === 'foreach') {
    if (node.type === 'foreach') {
      next.over = node.over
      next.as = node.as
      next.maxParallel = node.maxParallel
      next.body = node.body
    }
  } else if (node.type === 'loop') {
    next.max = node.max
    next.body = node.body
    next.until = node.until === undefined ? undefined : { ...node.until }
  }
  for (const [field, types] of NODE_FIELD_TYPES) {
    if (!types.includes(type)) delete next[field]
  }
  return next
}

/** 按最长路径分层；有环时退回稳定网格，布局本身不修改 DSL。 */
export function dagLayout(graph: GraphData, spacing?: { x: number; y: number }): GraphData {
  const next = cloneGraph(graph)
  const ids = next.nodes.map(node => node.id)
  const known = new Set(ids)
  const indegree = new Map(ids.map(id => [id, 0]))
  const outgoing = new Map(ids.map(id => [id, [] as string[]]))
  for (const edge of next.edges) {
    if (!known.has(edge.from) || !known.has(edge.to) || edge.from === edge.to) continue
    outgoing.get(edge.from)?.push(edge.to)
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
  }
  const depth = new Map(ids.map(id => [id, 0]))
  const queue = ids.filter(id => indegree.get(id) === 0)
  const visited = new Set<string>()
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor]
    if (id === undefined) continue
    visited.add(id)
    for (const target of outgoing.get(id) ?? []) {
      depth.set(target, Math.max(depth.get(target) ?? 0, (depth.get(id) ?? 0) + 1))
      const remaining = (indegree.get(target) ?? 1) - 1
      indegree.set(target, remaining)
      if (remaining === 0) queue.push(target)
    }
  }
  const ranks = new Map<number, number>()
  next.nodes.forEach((node, index) => {
    const level = visited.size === ids.length ? depth.get(node.id) ?? 0 : Math.floor(index / 4)
    const row = ranks.get(level) ?? 0
    ranks.set(level, row + 1)
    node.position = visited.size === ids.length
      ? { x: 80 + level * (spacing?.x ?? 260), y: 80 + row * (spacing?.y ?? 160) }
      : { x: 80 + (index % 4) * (spacing?.x ?? 220), y: 80 + level * (spacing?.y ?? 140) }
  })
  return next
}

export function salvageTargets(rawText: string): Target[] | null {
  try {
    const doc: unknown = parseYaml(rawText)
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null
    const targets = (doc as { targets?: unknown }).targets
    if (!Array.isArray(targets) || targets.length === 0
      || !targets.every(target => typeof target === 'string' && (CLI_IDS as readonly string[]).includes(target))) {
      return null
    }
    return targets as Target[]
  } catch {
    return null
  }
}

/** 优先使用 yaml AST 的精确位置；旧格式错误串则回退解析 line/column 文本。 */
export function yamlErrorLocation(text: string, error: string | null): YamlErrorLocation | null {
  if (error === null) return null
  try {
    const document = parseDocument(text, { prettyErrors: true })
    const position = document.errors[0]?.linePos?.[0]
    if (position !== undefined) return { line: position.line, column: position.col }
  } catch {
    // loadPipeline 已给出用户可读错误，定位失败不应再抛异常。
  }
  const match = /line\s+(\d+),\s*column\s+(\d+)/i.exec(error)
  if (match !== null) return { line: Number(match[1]), column: Number(match[2]) }
  return null
}

export function edgeIndex(id: string): number | null {
  if (!id.startsWith('e-')) return null
  const index = Number(id.slice(2))
  return Number.isInteger(index) && index >= 0 ? index : null
}

export function narrowSaveConflict(error: unknown, localYaml: string): SaveConflict | null {
  if (!(error instanceof ApiError) || error.status !== 409 || typeof error.payload !== 'object' || error.payload === null) {
    return null
  }
  const payload = error.payload as { yaml?: unknown; revision?: unknown; latest?: unknown }
  const latest = typeof payload.latest === 'object' && payload.latest !== null
    ? payload.latest as { yaml?: unknown; revision?: unknown }
    : payload
  if (typeof latest.yaml !== 'string' || typeof latest.revision !== 'string') return null
  return { localYaml, remoteYaml: latest.yaml, remoteRevision: latest.revision }
}

export function isTextEntryTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.matches('input, textarea, select, [contenteditable]') || target.closest('.cm-editor, .cf-picker, .cf-picker-popup') !== null
  )
}
