<script setup lang="ts">
defineProps<{ valid: boolean }>()
const emit = defineEmits<{ copy: []; export: []; delete: [] }>()

function choose(event: MouseEvent, action: 'copy' | 'export' | 'delete'): void {
  if (event.currentTarget instanceof HTMLButtonElement) event.currentTarget.focus()
  if (action === 'copy') emit('copy')
  else if (action === 'delete') emit('delete')
  else emit('export')
}
</script>

<template>
  <div class="pipeline-actions" @click.stop>
      <button data-testid="copy-button" type="button" aria-label="复制流水线" :disabled="!valid" @click="choose($event, 'copy')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>复制
      </button>
      <button data-testid="export-button" type="button" aria-label="导出 YAML" @click="choose($event, 'export')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" /></svg>导出
      </button>
      <button data-testid="delete-button" class="delete-action" type="button" aria-label="删除流水线" @click="choose($event, 'delete')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" /></svg>删除
      </button>
  </div>
</template>

<style scoped>
.pipeline-actions { display: inline-flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
.pipeline-actions button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); padding: 4px 9px; background: var(--cf-surface); color: var(--cf-text-secondary); font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer; }
.pipeline-actions button:hover:not(:disabled) { border-color: var(--cf-border-hover); background: var(--cf-surface-muted); color: var(--cf-text); }
.pipeline-actions button:disabled { opacity: .5; cursor: not-allowed; }
.pipeline-actions svg { flex: none; width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round; }
.pipeline-actions .delete-action { color: var(--cf-danger); }
.pipeline-actions .delete-action:hover { border-color: var(--cf-danger); background: var(--cf-danger-bg); color: var(--cf-danger); }
</style>
