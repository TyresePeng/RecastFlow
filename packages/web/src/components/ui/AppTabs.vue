<script setup lang="ts">
/**
 * 统一标签页：横向 tab 条 + 激活态，v-model 绑定当前 tab id。
 * 编排器"画布 / YAML / 分栏"等模式切换共用本组件。
 */
import { computed } from 'vue'

export type AppTab = { id: string; label: string }

const props = defineProps<{
  tabs: AppTab[]
  modelValue: string
}>()

const emit = defineEmits<{ 'update:modelValue': [id: string] }>()

const active = computed(() => props.tabs.some((t) => t.id === props.modelValue))

function select(id: string): void {
  emit('update:modelValue', id)
}
</script>

<template>
  <div class="tabs" role="tablist" data-testid="app-tabs">
    <button
      v-for="tab in tabs"
      :key="tab.id"
      type="button"
      role="tab"
      class="tab"
      :class="{ active: modelValue === tab.id }"
      :aria-selected="modelValue === tab.id"
      :data-testid="`tab-${tab.id}`"
      @click="select(tab.id)"
    >
      {{ tab.label }}
    </button>
  </div>
  <div v-if="!active" class="fallback">未知视图</div>
</template>

<style scoped>
.tabs {
  display: flex;
  gap: var(--cf-space-1);
  border-bottom: 1px solid var(--cf-border-soft);
}
.tab {
  height: var(--cf-control-h);
  padding: 0 var(--cf-space-3);
  border: none;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--cf-text-secondary);
  font-size: var(--cf-font-size-md);
  font-family: inherit;
  cursor: pointer;
}
.tab:hover {
  color: var(--cf-text);
}
.tab.active {
  color: var(--cf-accent);
  border-bottom-color: var(--cf-accent);
  font-weight: 600;
}
.tab:focus-visible {
  outline: 2px solid var(--cf-accent);
  outline-offset: -2px;
}
.fallback {
  padding: var(--cf-space-3);
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-sm);
}
</style>
