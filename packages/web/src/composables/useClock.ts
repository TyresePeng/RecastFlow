import { onMounted, onUnmounted, ref } from 'vue'

/** Refresh time-based filters while the workbench stays open. */
export function useClock() {
  const now = ref(Date.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  function tick(): void {
    now.value = Date.now()
    timer = setTimeout(tick, 60_000 - (now.value % 60_000))
  }
  onMounted(tick)
  onUnmounted(() => clearTimeout(timer))
  return now
}
