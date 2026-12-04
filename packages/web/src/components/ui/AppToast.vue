<script setup lang="ts">
/**
 * Toast 渲染层：挂在 App 壳根部，消费 useToast 的模块级单例状态。
 * 条目可手动关闭；aria-live 让屏幕阅读器播报新通知。
 */
import { useToast, type ToastKind } from '../../composables/useToast'

const { toasts, dismiss } = useToast()

const KIND_ICON: Record<ToastKind, string> = {
  success: '✓',
  error: '✕',
  info: 'ℹ',
}
</script>

<template>
  <Teleport to="body">
    <div class="toast-region" aria-live="polite" data-testid="app-toasts">
      <TransitionGroup name="toast">
        <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" data-testid="app-toast">
          <span class="icon" aria-hidden="true">{{ KIND_ICON[t.kind] }}</span>
          <span class="message">{{ t.message }}</span>
          <button type="button" class="close" aria-label="关闭通知" @click="dismiss(t.id)">×</button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-region {
  position: fixed;
  top: var(--cf-space-4);
  right: var(--cf-space-4);
  z-index: 1100;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
  max-width: min(380px, calc(100vw - 32px));
}
.toast {
  display: flex;
  align-items: flex-start;
  gap: var(--cf-space-2);
  padding: var(--cf-space-2) var(--cf-space-3);
  background: var(--cf-surface);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius);
  box-shadow: var(--cf-shadow-md);
  font-size: var(--cf-font-size-sm);
}
.toast.success .icon {
  color: var(--cf-success);
}
.toast.error {
  border-color: var(--cf-failed);
}
.toast.error .icon {
  color: var(--cf-failed);
}
.toast.info .icon {
  color: var(--cf-accent);
}
.icon {
  font-weight: 700;
  line-height: 20px;
}
.message {
  flex: 1;
  word-break: break-word;
}
.close {
  border: none;
  background: none;
  color: var(--cf-text-tertiary);
  cursor: pointer;
  font-size: 14px;
  line-height: 20px;
  padding: 0;
}
.close:hover {
  color: var(--cf-text);
}
.toast-enter-active,
.toast-leave-active {
  transition: opacity 0.2s, transform 0.2s;
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
