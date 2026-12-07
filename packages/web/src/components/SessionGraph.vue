<script setup lang="ts">
import { computed, nextTick, shallowRef, watch } from 'vue'
import { VueFlow, useVueFlow, type Node, type NodeMouseEvent } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import type { NodeState } from '@tyrese_guo_peng/recastflow-core'
import type { GraphData } from '../lib/graph'
import { dagLayout } from './studio/studioUtils'
import FlowNode from './FlowNode.vue'

const props = defineProps<{ graph: GraphData; states: Record<string, NodeState>; open: boolean }>()
const emit = defineEmits<{ nodeClick: [event: NodeMouseEvent] }>()
const flow = useVueFlow()
const spacing = { x: 304, y: 120 }
const nodes = shallowRef<Node[]>([])
const edges = computed(() => props.graph.edges.map((edge, i) => ({ id: `session-edge-${i}`, source: edge.from, target: edge.to })))

function arrange(keep: boolean): void {
  const defaults = dagLayout(props.graph, spacing).nodes
  const positions = new Map<string, { x: number; y: number }>(keep ? defaults.flatMap(node => {
    const current = flow.findNode(node.id)
    return current === undefined ? [] : [[node.id, { ...current.position }] as const]
  }) : [])
  nodes.value = defaults.map(node => {
    const position = positions.get(node.id) ?? { ...node.position }
    if (!positions.has(node.id)) {
      // Preserve every existing position when a new observation extends the graph.
      while ([...positions.values()].some(other => Math.abs(other.x - position.x) < 248 && Math.abs(other.y - position.y) < 92)) {
        position.y += spacing.y
      }
      positions.set(node.id, position)
    }
    return { id: node.id, type: 'cf', position, data: { node, invalid: false, warning: false, issues: [] } }
  })
}

// Node status updates do not replace the Vue Flow nodes or reset the viewport.
watch(() => JSON.stringify([props.graph.nodes.map(node => node.id), props.graph.edges]), () => arrange(true), { immediate: true })

async function fit(): Promise<void> {
  await nextTick()
  if (props.open) await flow.fitView({ padding: 0.18, maxZoom: 1 })
}
async function reset(): Promise<void> {
  arrange(false)
  await fit()
}

let fitted = false
async function fitOnOpen(): Promise<void> {
  if (fitted || !props.open || flow.getNodes.value.some(node => !node.dimensions.width || !node.dimensions.height)) return
  await fit()
  fitted = true
}
watch(() => props.open, fitOnOpen, { flush: 'post' })
</script>

<template>
  <div class="session-graph">
    <div class="session-graph-actions">
      <button class="cf-button" type="button" @click="reset">自动排列</button>
      <button class="cf-button" type="button" @click="fit">适应画布</button>
    </div>
    <div class="session-graph-viewport">
      <VueFlow :nodes="nodes" :edges="edges" :nodes-draggable="true" :nodes-connectable="false"
        :delete-key-code="null" :min-zoom="0.1" @init="fitOnOpen" @nodes-initialized="fitOnOpen" @node-click="emit('nodeClick', $event)">
        <template #node-cf="nodeProps">
          <FlowNode :data="nodeProps.data" :selected="nodeProps.selected" :status="states[nodeProps.id] ?? 'pending'" />
        </template>
      </VueFlow>
    </div>
  </div>
</template>

<style scoped>
.session-graph { display: flex; flex: 1; min-height: 0; flex-direction: column; }
.session-graph-actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 8px; }
.session-graph-actions button { min-height: 28px; padding: 3px 8px; font-size: 12px; }
.session-graph-viewport { flex: 1; min-height: 0; }
</style>
