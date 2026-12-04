<script setup lang="ts">
import { computed, ref } from 'vue'
import type { NodeType } from '@tyrese_guo_peng/recastflow-core'
import type { Templates } from '../../lib/api'

type PaletteItem = { type: 'agent' | 'skill'; template: string; description?: string }
const props = defineProps<{ templates: Templates | null }>()
const emit = defineEmits<{ add: [type: NodeType, template?: string] }>()
const query = ref('')

const items = computed<PaletteItem[]>(() => [
  ...(props.templates?.agents ?? []).map(item => ({ type: 'agent' as const, template: item.name, description: item.description })),
  ...(props.templates?.skills ?? []).map(item => ({ type: 'skill' as const, template: item.name, description: item.description })),
])
const filtered = computed(() => {
  const needle = query.value.trim().toLowerCase()
  if (needle === '') return items.value
  return items.value.filter(item => `${item.type} ${item.template} ${item.description ?? ''}`.toLowerCase().includes(needle))
})

function onDragStart(event: DragEvent, item: PaletteItem): void {
  event.dataTransfer?.setData('application/recastflow-node', JSON.stringify({ type: item.type, template: item.template }))
  if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = 'copy'
}
</script>

<template>
  <aside class="studio-palette" data-testid="palette">
    <h2>模板</h2>
    <input v-model="query" data-testid="template-search" type="search" placeholder="搜索 agent / skill" aria-label="搜索节点模板" />
    <p v-if="filtered.length === 0" class="empty">没有匹配模板</p>
    <ul>
      <li v-for="item in filtered" :key="`${item.type}-${item.template}`">
        <button
          type="button"
          draggable="true"
          data-testid="palette-item"
          :title="item.description ?? item.template"
          @click="emit('add', item.type, item.template)"
          @dragstart="onDragStart($event, item)"
        >{{ item.type }} · {{ item.template }}</button>
      </li>
    </ul>
    <h2>快捷节点</h2>
    <div class="quick-nodes">
      <button type="button" data-testid="palette-gate" @click="emit('add', 'gate')">gate</button>
      <button type="button" data-testid="palette-command" @click="emit('add', 'command')">command</button>
    </div>
    <p class="palette-help">点击插入，或拖入画布指定位置。</p>
  </aside>
</template>

<style scoped>
.studio-palette { width: 220px; flex-shrink: 0; overflow-y: auto; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: var(--cf-space-3); }
h2 { margin: 0 0 var(--cf-space-2); font-size: 13px; text-transform: uppercase; color: var(--cf-text-tertiary); }
input { box-sizing: border-box; width: 100%; margin-bottom: var(--cf-space-2); padding: 6px 8px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); }
ul { list-style: none; margin: 0 0 var(--cf-space-3); padding: 0; display: grid; gap: 6px; }
button { width: 100%; text-align: left; padding: 6px 10px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: grab; font-size: 13px; }
button:hover { border-color: var(--cf-border-hover); }
.quick-nodes { display: flex; gap: 6px; }
.empty, .palette-help { color: var(--cf-text-tertiary); font-size: 12px; }
.palette-help { margin-bottom: 0; line-height: 1.5; }
</style>
