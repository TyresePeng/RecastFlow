<script setup lang="ts">
/**
 * 统一对话框：Teleport 到 body + 遮罩 + Esc 关闭 + 焦点管理（打开聚焦
 * 对话框，关闭归还触发元素）。标题与操作区用具名插槽，正文走默认插槽。
 * 不做嵌套/队列——同屏多对话框属编排反模式，调用方自行互斥。
 */
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

// dismissible 缺省 true：注意 Vue 对可选 Boolean prop 的缺席值是 false（
// boolean attribute casting），不能直接靠 `!== false` 判断缺省——必须显式
// withDefaults 给 true，否则"默认可关"的语义会静默反转成"默认锁死"。
const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    description?: string
    wide?: boolean
    /** 遮罩点击/Esc 是否可关（破坏性确认建议 false，强制走按钮）。 */
    dismissible?: boolean
  }>(),
  { dismissible: true },
)

const emit = defineEmits<{ close: [] }>()

const panel = ref<HTMLElement | null>(null)
let lastFocused: Element | null = null

function requestClose(): void {
  if (props.dismissible !== false) emit('close')
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') { requestClose(); return }
  if (e.key !== 'Tab' || panel.value === null) return
  const items = [...panel.value.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
    .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0)
  const first = items[0]
  const last = items.at(-1)
  const active = document.activeElement
  if (!first || !last) { e.preventDefault(); return }
  if (active === panel.value || !panel.value.contains(active) || (e.shiftKey ? active === first : active === last)) {
    e.preventDefault()
    const next = e.shiftKey ? last : first
    next.focus()
  }
}

function restoreFocus(): void {
  if (lastFocused instanceof HTMLElement && lastFocused.isConnected) lastFocused.focus()
  lastFocused = null
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      lastFocused = document.activeElement
      document.addEventListener('keydown', onKeydown)
      await nextTick()
      panel.value?.focus()
    } else {
      document.removeEventListener('keydown', onKeydown)
      restoreFocus()
    }
  },
  // immediate：挂载即打开的对话框也要装上 Esc 监听并聚焦（watch 缺省只在
  // 变化时触发，open 从 true 起步的场景监听会缺席）
  { immediate: true },
)

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  restoreFocus()
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="overlay" data-testid="app-modal-overlay" @click.self="requestClose">
      <div
        ref="panel"
        class="panel"
        :class="{ 'panel--wide': wide }"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        tabindex="-1"
      >
        <header class="head">
          <div>
            <h2 class="title">{{ title }}</h2>
            <p v-if="description" class="description">{{ description }}</p>
          </div>
          <button
            v-if="dismissible !== false"
            type="button"
            class="close"
            aria-label="关闭"
            data-testid="app-modal-close"
            @click="requestClose"
          >
            ×
          </button>
        </header>
        <div class="body">
          <slot />
        </div>
        <footer v-if="$slots.footer" class="foot">
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--cf-overlay);
}
.panel {
  display: flex;
  flex-direction: column;
  width: min(560px, calc(100% - 32px));
  max-height: calc(100dvh - 32px);
  box-sizing: border-box;
  background: var(--cf-surface);
  border: 1px solid var(--cf-border);
  border-radius: 16px;
  overflow: hidden;
  box-shadow: var(--cf-shadow-lg);
  outline: none;
}
.panel--wide { width: min(740px, calc(100% - 32px)); }
.head {
  display: flex;
  align-items: flex-start;
  gap: var(--cf-space-2);
  padding: 18px 22px;
  border-bottom: 1px solid var(--cf-border-soft);
}
.title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
}
.description { margin: 4px 0 0; color: var(--cf-text-secondary); font-size: 13px; }
.close {
  margin-left: auto;
  flex: 0 0 34px;
  height: 34px;
  border: 1px solid var(--cf-border);
  background: var(--cf-surface-muted);
  color: var(--cf-text-secondary);
  font-size: 20px;
  cursor: pointer;
  line-height: 1;
  padding: var(--cf-space-1);
  border-radius: var(--cf-radius-sm);
}
.close:hover {
  color: var(--cf-text);
  background: var(--cf-surface-muted);
}
.body {
  padding: 20px 22px;
  overflow: auto;
  font-size: var(--cf-font-size-md);
}
.foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--cf-space-2);
  padding: 14px 22px;
  background: var(--cf-surface-muted);
  border-top: 1px solid var(--cf-border-soft);
}
.foot :slotted(.cf-button) { min-height: 40px; padding-inline: 16px; }
@media (max-width: 520px) {
  .head, .body, .foot { padding-inline: 16px; }
}
</style>
