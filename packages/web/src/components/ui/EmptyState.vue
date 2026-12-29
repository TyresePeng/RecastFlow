<script setup lang="ts">
/**
 * 空态占位：标题 + 说明 + 可选操作插槽。列表/概览无数据时统一用本组件
 * 给"直接打开 CLI 开始工作"式引导，而非空白或报错。
 */
defineProps<{
  title: string
  hint?: string
  align?: 'start' | 'center'
}>()
</script>

<template>
  <div data-testid="empty-state" class="empty" :class="{ 'align-start': align === 'start' }">
    <p class="title">{{ title }}</p>
    <p v-if="hint !== undefined && hint !== ''" class="hint">{{ hint }}</p>
    <div v-if="$slots.default" class="actions">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--cf-space-2);
  padding: var(--cf-space-4) var(--cf-space-3);
  border: 1px dashed var(--cf-border-strong);
  border-radius: var(--cf-radius);
  background: var(--cf-surface-muted);
  text-align: center;
}
.empty.align-start { align-items: flex-start; text-align: start; }
.title {
  margin: 0;
  font-size: var(--cf-font-size-md);
  font-weight: 600;
  color: var(--cf-text);
}
.hint {
  margin: 0;
  font-size: var(--cf-font-size-sm);
  color: var(--cf-text-tertiary);
}
.actions {
  display: flex;
  gap: var(--cf-space-2);
  margin-top: var(--cf-space-1);
}
</style>
