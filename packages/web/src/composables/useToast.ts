/**
 * 全局 toast 通知：模块级单例状态 + useToast() 供任意组件投递；
 * AppToast 挂在 App 壳根部渲染。auto-dismiss 按档位（error 停留更久）。
 */
import { ref } from 'vue'

export type ToastKind = 'success' | 'error' | 'info'

export type ToastItem = {
  id: number
  kind: ToastKind
  message: string
}

const toasts = ref<ToastItem[]>([])
let seq = 0

const DURATION_MS: Record<ToastKind, number> = {
  success: 3000,
  info: 4000,
  error: 8000,
}

export function dismissToast(id: number): void {
  const index = toasts.value.findIndex((t) => t.id === id)
  if (index >= 0) toasts.value.splice(index, 1)
}

export function pushToast(kind: ToastKind, message: string): number {
  const id = ++seq
  toasts.value.push({ id, kind, message })
  // 上限保护：极端连发时丢弃最旧条目，避免 DOM 无界增长
  if (toasts.value.length > 5) toasts.value.splice(0, toasts.value.length - 5)
  setTimeout(() => dismissToast(id), DURATION_MS[kind])
  return id
}

/** 组件用：toast(message) 默认 info；toast(message, 'error') 报错。 */
export function useToast() {
  function toast(message: string, kind: ToastKind = 'info'): number {
    return pushToast(kind, message)
  }
  return { toasts, toast, dismiss: dismissToast }
}
