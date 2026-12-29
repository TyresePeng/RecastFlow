<script setup lang="ts">
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import type { NodeState } from '@recastflow/core'
import type { BadgeStatus } from '../lib/status'
import type { GraphData } from '../lib/graph'
import SessionGraph from './SessionGraph.vue'
import StatusBadge from './ui/StatusBadge.vue'

const props = defineProps<{ labels: string[]; states: Record<string, NodeState>; status: BadgeStatus }>()
const selected = defineModel<string | null>({ required: true })
const root = 'session'
const agentId = (label: string) => `node:${label}`
const lastNodeId = computed(() => {
  const lastLabel = props.labels.at(-1)
  return lastLabel === undefined ? root : agentId(lastLabel)
})
const graph = computed<GraphData>(() => ({
  name: 'observed', targets: [],
  nodes: [
    { id: root, type: 'agent', position: { x: 0, y: 0 } },
    ...props.labels.map(label => ({ id: agentId(label), type: 'agent' as const, template: label, position: { x: 0, y: 0 } })),
  ],
  edges: props.labels.map((label, i) => ({ from: i === 0 ? root : agentId(props.labels[i - 1]!), to: agentId(label) })),
}))
const states = computed(() => Object.fromEntries(props.labels.flatMap(label => Object.hasOwn(props.states, label)
  ? [[agentId(label), props.states[label]!]] : [])))

function select(label: string | undefined): void {
  selected.value = label === undefined || selected.value === label ? null : label
}
</script>

<template>
  <div class="observed-canvas" data-testid="session-observed-graph">
    <div class="canvas-surface">
      <SessionGraph :graph="graph" :states="states" open observed>
        <template #node="{ node, status: nodeStatus }">
          <div class="observed-node" data-testid="cf-node" :data-node-type="node.id === root ? 'session' : 'observed'">
            <Handle v-if="node.id !== root" type="target" :position="Position.Left" />
            <button type="button" class="node-card nodrag" :title="node.template ?? '查看全部会话事件'"
              :aria-label="node.template ?? '主会话：查看全部事件'"
              :aria-pressed="selected === (node.template ?? null)" :data-status="node.id === root ? status : nodeStatus ?? 'unknown'"
              @click="select(node.template)">
              <span class="node-caption">{{ node.id === root ? '会话' : '观察节点' }}</span>
              <strong>{{ node.template ?? '主会话' }}</strong>
              <StatusBadge v-if="node.id === root" :status="status" />
              <StatusBadge v-else :status="nodeStatus === 'pending' ? 'unknown' : nodeStatus ?? 'unknown'" :label="nodeStatus === 'pending' ? '待运行' : undefined" />
            </button>
            <!-- Keep the handle measurable so a later SSE node can connect to it. -->
            <Handle type="source" :position="Position.Right" :class="{ 'unused-handle': node.id === lastNodeId }" />
          </div>
        </template>
      </SessionGraph>
    </div>
    <p v-if="labels.length" class="graph-note"><span aria-hidden="true"></span>虚线表示节点首次出现的顺序。点击节点筛选事件。</p>
    <p v-else class="graph-note">这条会话暂无节点事件，仍可查看活动时间线。</p>
  </div>
</template>

<style scoped>
.observed-canvas { min-width: 0; }
.canvas-surface {
  height: clamp(220px, 32vh, 380px); display: flex;
  border-block: 1px solid var(--cf-border-soft); background-color: var(--cf-surface-muted);
  background-image: radial-gradient(var(--cf-border-strong) 0.7px, transparent 0.7px); background-size: 16px 16px;
}
.canvas-surface :deep(.session-graph) { width: 100%; min-width: 0; }
.canvas-surface :deep(.session-graph-actions) { padding: 8px 10px; }
.observed-node { position: relative; }
.unused-handle { visibility: hidden; }
.node-card {
  width: 192px; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
  column-gap: 8px; row-gap: 5px; padding: 10px 12px; border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius); color: var(--cf-text); background: var(--cf-surface);
  box-shadow: 0 2px 7px var(--cf-border-soft); text-align: left; cursor: pointer; font: inherit;
}
.node-card:hover, .node-card:focus-visible, .node-card[aria-pressed='true'] { border-color: var(--cf-accent); }
.node-card[aria-pressed='true'] { box-shadow: 0 0 0 2px var(--cf-ring-accent); }
.node-caption { grid-column: 1 / -1; font-size: 11px; color: var(--cf-text-secondary); }
.node-card strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.graph-note { display: flex; align-items: center; gap: 7px; margin: 0; padding: 9px 14px; color: var(--cf-text-secondary); font-size: 12px; }
.graph-note span { flex: none; width: 18px; border-top: 1px dashed currentColor; }
</style>
