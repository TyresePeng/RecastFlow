/**
 * 主题三态 composable（跟随系统 / 浅色 / 深色）：把解析结果写到
 * `<html data-theme>`，tokens.css 以 `:root[data-theme='dark']` 响应。
 *
 * - 跟随系统档监听 matchMedia 变化实时翻转属性；手动档覆写系统。
 * - 用户选择持久化到 localStorage（异常存储环境静默降级为内存态）。
 * - main.ts 在 mount 前调用 initTheme()，首帧即正确主题，无闪白。
 */
import { ref } from 'vue'

export type ThemeChoice = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'cf-theme'

const choice = ref<ThemeChoice>('system')

/** matchMedia 句柄测试注入用；SSR/无 window 环境降级为恒 light。 */
function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

function apply(): void {
  if (typeof document === 'undefined') return
  const resolved = choice.value === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : choice.value
  document.documentElement.dataset.theme = resolved
}

function readStored(): ThemeChoice {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system'
  } catch {
    return 'system'
  }
}

function persist(value: ThemeChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, value)
  } catch {
    // 隐私模式/禁用 localStorage：仅内存态，本次会话仍可切换
  }
}

/** 挂载前初始化：读持久化选择并应用一次；返回 cleanup 供测试使用。 */
export function initTheme(): () => void {
  choice.value = readStored()
  apply()
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  const onChange = (): void => {
    if (choice.value === 'system') apply()
  }
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

/** 当前选择（非解析值——UI 需要展示三态本身）。 */
export function themeChoice(): typeof choice {
  return choice
}

/** 切换主题：system 档传 'system' 即回到跟随系统。 */
export function setTheme(value: ThemeChoice): void {
  choice.value = value
  persist(value)
  apply()
}
