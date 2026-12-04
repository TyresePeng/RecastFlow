<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { basicSetup, EditorView } from 'codemirror'
import { yaml } from '@codemirror/lang-yaml'
import { openSearchPanel } from '@codemirror/search'
import { setDiagnostics, type Diagnostic } from '@codemirror/lint'
import type { YamlErrorLocation } from './studioUtils'

const props = defineProps<{
  value: string
  error: string | null
  errorLocation: YamlErrorLocation | null
}>()
const emit = defineEmits<{ change: [value: string] }>()
const host = ref<HTMLElement | null>(null)
let view: EditorView | null = null
let applyingExternalValue = false

function offsetAt(location: YamlErrorLocation): number {
  if (view === null) return 0
  const document = view.state.doc
  const line = document.line(Math.max(1, Math.min(location.line, document.lines)))
  return Math.max(line.from, Math.min(line.from + location.column - 1, line.to))
}

function applyDiagnostics(): void {
  if (view === null) return
  const diagnostics: Diagnostic[] = props.error !== null && props.errorLocation !== null
    ? [{
        from: offsetAt(props.errorLocation),
        to: Math.min(offsetAt(props.errorLocation) + 1, view.state.doc.length),
        severity: 'error',
        message: props.error,
      }]
    : []
  view.dispatch(setDiagnostics(view.state, diagnostics))
}

function locate(location = props.errorLocation): void {
  if (view === null || location === null) return
  const offset = offsetAt(location)
  view.dispatch({ selection: { anchor: offset }, scrollIntoView: true })
  view.focus()
}

function search(): void {
  if (view === null) return
  view.focus()
  openSearchPanel(view)
}

onMounted(() => {
  if (host.value === null) return
  view = new EditorView({
    parent: host.value,
    doc: props.value,
    extensions: [
      basicSetup,
      yaml(),
      EditorView.lineWrapping,
      EditorView.updateListener.of(update => {
        if (update.docChanged && !applyingExternalValue) emit('change', update.state.doc.toString())
      }),
      EditorView.theme({
        '&': { height: '100%', fontSize: '13px' },
        '.cm-scroller': { fontFamily: 'var(--cf-font-mono)', lineHeight: '1.6' },
        '.cm-content': { padding: '12px 0' },
        '.cm-gutters': { background: 'var(--cf-surface-muted)', color: 'var(--cf-text-tertiary)', border: 'none' },
        '&.cm-focused': { outline: 'none' },
      }),
    ],
  })
  applyDiagnostics()
})

watch(() => props.value, value => {
  if (view === null || value === view.state.doc.toString()) return
  applyingExternalValue = true
  const selection = view.state.selection.main
  const length = value.length
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: value },
    selection: { anchor: Math.min(selection.anchor, length), head: Math.min(selection.head, length) },
  })
  applyingExternalValue = false
  applyDiagnostics()
})
watch(() => [props.error, props.errorLocation] as const, applyDiagnostics)

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

defineExpose({ locate, search })
</script>

<template>
  <section class="yaml-editor" data-testid="yaml-editor">
    <header>
      <strong>YAML</strong>
      <span>合法草稿同步到画布；非法输入保留最后可用图</span>
      <button type="button" data-testid="yaml-search" title="搜索（Ctrl/⌘ F）" @click="search">搜索</button>
      <button v-if="errorLocation !== null" type="button" data-testid="yaml-error-location" @click="locate()">定位错误</button>
    </header>
    <div ref="host" class="codemirror-host" data-testid="codemirror" />
  </section>
</template>

<style scoped>
.yaml-editor { min-width: 0; min-height: 0; height: 100%; display: flex; flex-direction: column; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); overflow: hidden; background: var(--cf-surface); }
header { min-height: 38px; box-sizing: border-box; display: flex; align-items: center; gap: var(--cf-space-2); padding: 4px 10px; border-bottom: 1px solid var(--cf-border); font-size: 12px; }
header span { color: var(--cf-text-tertiary); flex: 1; }
button { padding: 3px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.codemirror-host { flex: 1; min-height: 0; overflow: hidden; }
.codemirror-host :deep(.cm-editor) { height: 100%; }
</style>
