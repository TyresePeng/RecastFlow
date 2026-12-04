<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import {
  VueFlow,
  useVueFlow,
  SelectionMode,
  type Connection,
  type EdgeMouseEvent,
  type NodeDragEvent,
  type NodeMouseEvent,
} from '@vue-flow/core'
import { Background } from '@vue-flow/background'
import { Controls } from '@vue-flow/controls'
import { MiniMap } from '@vue-flow/minimap'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import '@vue-flow/controls/dist/style.css'
import '@vue-flow/minimap/dist/style.css'
import { NODE_TYPES, type NodeType } from '@tyrese_guo_peng/recastflow-core'
import type { GraphData } from '../../lib/graph'
import FlowNode from '../FlowNode.vue'
import type { StudioIssue } from './studioUtils'

const props = defineProps<{
  graph: GraphData
  issuesByNode: Map<string, StudioIssue[]>
  selectedNodeId: string | null
  selectedEdgeId: string | null
}>()
const emit = defineEmits<{
  connect: [connection: Connection]
  selectNode: [id: string | null]
  selectEdge: [id: string | null]
  moveNode: [id: string, position: { x: number; y: number }]
  add: [type: NodeType, template?: string, position?: { x: number; y: number }]
  duplicate: []
  layout: []
}>()

const selectionMode = ref(false)
const { fitView, screenToFlowCoordinate } = useVueFlow()

const flowNodes = computed(() => props.graph.nodes.map(node => {
  const issues = props.issuesByNode.get(node.id) ?? []
  const invalid = issues.some(issue => issue.level === 'error')
  return {
    id: node.id,
    type: 'cf',
    position: node.position,
    selected: node.id === props.selectedNodeId,
    data: {
      node,
      invalid,
      warning: !invalid && issues.some(issue => issue.level === 'warning'),
      issues: issues.map(issue => issue.message),
    },
  }
}))
const flowEdges = computed(() => props.graph.edges.map((edge, index) => {
  const condition = edge.when ?? 'always'
  const label = [condition === 'always' ? null : condition, edge.label ?? null].filter(Boolean).join(' · ')
  return {
    id: `e-${index}`,
    source: edge.from,
    target: edge.to,
    label,
    selected: `e-${index}` === props.selectedEdgeId,
    class: `edge-when-${condition}`,
  }
}))

function onConnect(connection: Connection): void {
  emit('connect', connection)
}
function onNodeClick({ node }: NodeMouseEvent): void {
  emit('selectNode', node.id)
}
function onEdgeClick({ edge }: EdgeMouseEvent): void {
  emit('selectEdge', edge.id)
}
function onDragStop({ node }: NodeDragEvent): void {
  emit('moveNode', node.id, { x: node.position.x, y: node.position.y })
}
function onDrop(event: DragEvent): void {
  const raw = event.dataTransfer?.getData('application/recastflow-node')
  if (raw === undefined || raw === '') return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return
    const item = parsed as { type?: unknown; template?: unknown }
    if (typeof item.type !== 'string' || !(NODE_TYPES as readonly string[]).includes(item.type)) return
    emit('add', item.type as NodeType, typeof item.template === 'string' ? item.template : undefined,
      screenToFlowCoordinate({ x: event.clientX, y: event.clientY }))
  } catch {
    // 非本面板拖入的数据不进入 DSL。
  }
}
async function layout(): Promise<void> {
  emit('layout')
  await nextTick()
  await fitView({ padding: 0.16, duration: 180 })
}
async function fit(): Promise<void> {
  await fitView({ padding: 0.16, duration: 180 })
}

defineExpose({ fit })
</script>

<template>
  <section class="graph-editor" data-testid="graph-editor">
    <div class="graph-toolbar">
      <button type="button" data-testid="graph-duplicate" :disabled="selectedNodeId === null" @click="emit('duplicate')">复制节点</button>
      <button type="button" data-testid="auto-layout" @click="layout">DAG 自动布局</button>
      <button type="button" data-testid="fit-view" @click="fit">适应画布</button>
      <button
        type="button"
        data-testid="selection-mode"
        :class="{ 'is-active': selectionMode }"
        :aria-pressed="selectionMode"
        @click="selectionMode = !selectionMode"
      >{{ selectionMode ? '框选已开启' : '框选' }}</button>
      <details class="shortcut-help" data-testid="shortcut-help">
        <summary>快捷键</summary>
        <div>
          <p><kbd>Ctrl/⌘ S</kbd> 保存 · <kbd>Ctrl/⌘ Z</kbd> 撤销 · <kbd>Shift Ctrl/⌘ Z</kbd> 重做</p>
          <p><kbd>Ctrl/⌘ D</kbd> 复制节点 · <kbd>Delete</kbd> 删除所选 · <kbd>Ctrl/⌘ F</kbd> 搜索 YAML</p>
          <p>开启框选后左键拖动框选，右键/中键平移；普通模式左键拖动平移。</p>
        </div>
      </details>
    </div>
    <div class="flow-wrap" @dragover.prevent @drop.prevent="onDrop">
      <VueFlow
        :nodes="flowNodes"
        :edges="flowEdges"
        :delete-key-code="null"
        :min-zoom="0.1"
        :selection-on-drag="selectionMode"
        :pan-on-drag="selectionMode ? [1, 2] : true"
        :selection-mode="SelectionMode.Partial"
        fit-view-on-init
        @connect="onConnect"
        @node-click="onNodeClick"
        @edge-click="onEdgeClick"
        @pane-click="emit('selectNode', null); emit('selectEdge', null)"
        @node-drag-stop="onDragStop"
      >
        <template #node-cf="nodeProps">
          <FlowNode :data="nodeProps.data" :selected="nodeProps.selected" />
        </template>
        <Background />
        <Controls />
        <MiniMap pannable zoomable />
      </VueFlow>
    </div>
  </section>
</template>

<style scoped>
.graph-editor { height: 100%; min-width: 0; min-height: 0; display: flex; flex-direction: column; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); overflow: hidden; }
.graph-toolbar { min-height: 38px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-bottom: 1px solid var(--cf-border); background: var(--cf-surface); }
.graph-toolbar button { padding: 3px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; font-size: 12px; }
.graph-toolbar button.is-active { border-color: var(--cf-accent); color: var(--cf-accent); background: var(--cf-accent-bg); }
.graph-toolbar button:disabled { opacity: 0.5; cursor: not-allowed; }
.flow-wrap { flex: 1; min-height: 0; }
.shortcut-help { margin-left: auto; position: relative; font-size: 12px; color: var(--cf-text-secondary); }
.shortcut-help summary { cursor: pointer; }
.shortcut-help > div { position: absolute; z-index: 20; right: 0; top: 24px; width: 390px; padding: 8px 12px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); box-shadow: 0 8px 30px var(--cf-ring-accent-soft); }
.shortcut-help p { margin: 4px 0; line-height: 1.6; }
kbd { padding: 1px 4px; border: 1px solid var(--cf-border); border-radius: 3px; background: var(--cf-surface-muted); font-family: var(--cf-font-mono); }
:deep(.vue-flow__edge.edge-when-on-success .vue-flow__edge-path) { stroke: var(--cf-success); }
:deep(.vue-flow__edge.edge-when-on-failure .vue-flow__edge-path) { stroke: var(--cf-failed); stroke-dasharray: 6 4; }
:deep(.vue-flow__edge-text) { fill: var(--cf-text-secondary); font-size: 11px; }
:deep(.vue-flow__edge-textbg) { fill: var(--cf-surface); }
</style>
