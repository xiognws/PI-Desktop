import { ref } from 'vue'

/**
 * 一条全局的状态播报（`role=status` / `aria-live=polite`）。
 *
 * 之前全站没有 live region：保存成功、触发了执行、审批已记录这些状态变化，
 * 读屏用户完全听不到。调用 `announce('已触发「夜间回归」：1 个执行')` 即可，
 * `<LiveRegion />` 挂在 App.vue 上负责落到 DOM。
 */
const current = ref('')
let clearTimer: ReturnType<typeof setTimeout> | null = null

export function announce(text: string) {
  const value = String(text || '').trim()
  if (!value) return
  // 先清空再写，保证连续两条相同文案也会被读一次。
  current.value = ''
  setTimeout(() => {
    current.value = value
  }, 30)
  if (clearTimer) clearTimeout(clearTimer)
  clearTimer = setTimeout(() => {
    current.value = ''
  }, 8000)
}

export function useAnnounced() {
  return current
}
