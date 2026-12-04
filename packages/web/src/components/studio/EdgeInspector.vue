<script setup lang="ts">
import type { EdgeCondition } from '@tyrese_guo_peng/recastflow-core'
import type { GraphEdge } from '../../lib/graph'

const props = defineProps<{ edge: GraphEdge; index: number }>()
const emit = defineEmits<{
  update: [index: number, patch: Partial<Pick<GraphEdge, 'when' | 'label'>>]
  delete: [index: number]
}>()

function setWhen(event: Event): void {
  emit('update', props.index, { when: (event.target as HTMLSelectElement).value as EdgeCondition })
}

function setLabel(event: Event): void {
  emit('update', props.index, { label: (event.target as HTMLInputElement).value })
}
</script>

<template>
  <aside class="studio-inspector" data-testid="edge-selected">
    <h2>连线属性</h2>
    <p class="edge-endpoints"><code>{{ edge.from }}</code><span>→</span><code>{{ edge.to }}</code></p>
    <label>
      when
      <select data-testid="prop-edge-when" :value="edge.when ?? 'always'" aria-label="连线条件" @change="setWhen">
        <option value="always">无条件进入</option>
        <option value="on-success">成功后进入</option>
        <option value="on-failure">失败后进入</option>
      </select>
    </label>
    <label>
      label
      <input data-testid="prop-edge-label" type="text" :value="edge.label ?? ''" aria-label="连线标签" @change="setLabel" />
    </label>
    <p class="edge-help">条件会写入目标 CLI 的流程指令，由 CLI 判断是否进入下一步。</p>
    <button data-testid="delete-edge" type="button" class="danger-action" @click="emit('delete', index)">删除连线</button>
  </aside>
</template>

<style scoped>
.studio-inspector { width: 270px; flex-shrink: 0; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: var(--cf-space-3); display: flex; flex-direction: column; gap: var(--cf-space-2); }
h2 { margin: 0; font-size: 13px; text-transform: uppercase; color: var(--cf-text-tertiary); }
label { display: flex; flex-direction: column; gap: var(--cf-space-1); font-size: 12px; color: var(--cf-text-secondary); }
input, select { padding: 6px var(--cf-space-2); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); }
.edge-endpoints { display: flex; gap: 6px; margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.edge-help { margin: 0; color: var(--cf-text-tertiary); font-size: 12px; line-height: 1.5; }
button { padding: 5px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.danger-action { color: var(--cf-danger); border-color: var(--cf-danger); }
</style>
