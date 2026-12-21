import type { GraphData } from './graph'

/** Lay out the read-only graph by longest dependency path. */
export function layoutNodes(graph: GraphData, spacing: { x: number; y: number }) {
  const incoming = new Map(graph.nodes.map(node => [node.id, 0]))
  const outgoing = new Map(graph.nodes.map(node => [node.id, [] as string[]]))
  for (const { from, to } of graph.edges) {
    if (!incoming.has(from) || !incoming.has(to) || from === to) continue
    outgoing.get(from)!.push(to)
    incoming.set(to, incoming.get(to)! + 1)
  }
  const depth = new Map<string, number>()
  const queue = [...incoming.keys()].filter(id => incoming.get(id) === 0)
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!
    for (const next of outgoing.get(id)!) {
      depth.set(next, Math.max(depth.get(next) ?? 0, (depth.get(id) ?? 0) + 1))
      const remaining = incoming.get(next)! - 1
      incoming.set(next, remaining)
      if (remaining === 0) queue.push(next)
    }
  }
  const rows = new Map<number, number>()
  return graph.nodes.map((node, i) => {
    const cyclic = queue.length !== graph.nodes.length
    const level = cyclic ? i % 4 : depth.get(node.id) ?? 0
    const row = rows.get(level) ?? 0
    rows.set(level, row + 1)
    return { ...node, position: { x: 80 + level * spacing.x, y: 80 + row * spacing.y } }
  })
}
