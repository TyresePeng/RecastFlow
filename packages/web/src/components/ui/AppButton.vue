<script setup lang="ts">
/**
 * 统一按钮：变体（primary/secondary/danger/ghost）+ 尺寸档位收敛到
 * token，替代各屏散落的原生 button 样式。保留原生语义（type/disabled/
 * title 透传），不拦截事件。
 */
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'danger' | 'ghost'
    size?: 'md' | 'sm'
    type?: 'button' | 'submit'
    disabled?: boolean
    /** 原生 title；另兼作无可见文字时的 aria-label 依赖。 */
    title?: string
  }>(),
  { variant: 'secondary', size: 'md', type: 'button' },
)

const cls = computed(() => [props.variant, props.size])
</script>

<template>
  <button
    :type="type"
    :class="cls"
    :disabled="disabled"
    :title="title"
    :aria-label="title"
    class="app-button"
  >
    <slot />
  </button>
</template>

<style scoped>
.app-button {
  height: var(--cf-control-h);
  padding: 0 var(--cf-space-3);
  border: 1px solid transparent;
  border-radius: var(--cf-radius-sm);
  font-size: var(--cf-font-size-md);
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.app-button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.app-button:focus-visible {
  outline: 2px solid var(--cf-accent);
  outline-offset: 1px;
}
.app-button.sm {
  height: var(--cf-control-h-sm);
  padding: 0 var(--cf-space-2);
  font-size: var(--cf-font-size-sm);
}
.app-button.primary {
  color: var(--cf-text-on-fill);
  background: var(--cf-accent-fill);
}
.app-button.primary:hover:not(:disabled) {
  background: var(--cf-accent);
}
.app-button.secondary {
  color: var(--cf-text);
  background: var(--cf-surface);
  border-color: var(--cf-border-strong);
}
.app-button.secondary:hover:not(:disabled) {
  border-color: var(--cf-border-hover);
  background: var(--cf-surface-muted);
}
.app-button.danger {
  color: var(--cf-text-on-fill);
  background: var(--cf-failed-fill);
}
.app-button.danger:hover:not(:disabled) {
  background: var(--cf-failed-strong);
}
.app-button.ghost {
  color: var(--cf-text-secondary);
  background: transparent;
}
.app-button.ghost:hover:not(:disabled) {
  color: var(--cf-text);
  background: var(--cf-surface-muted);
}
</style>
