import { ref } from 'vue'

export type ToastTone = 'success' | 'info' | 'error'

export type ToastItem = {
  id: number
  tone: ToastTone
  message: string
  actionLabel?: string
  action?: () => void
}

/**
 * 全站唯一的轻提示队列（右下角堆叠，最多 3 条）。
 *
 * 时长按 NN/g / Material 的口径：成功 4s；带「撤销」的 9s；错误不自动消失
 * （`ToastHost` 给它一个「复制」按钮，方便贴给同事或 Agent）。
 * 由 `<ToastHost />` 在 App.vue 落 DOM；读屏的播报走 `announce()`。
 */
const items = ref<ToastItem[]>([])
let nextId = 1

export type ToastOptions = {
  actionLabel?: string
  action?: () => void
  timeoutMs?: number
}

function dismiss(id: number) {
  items.value = items.value.filter((item) => item.id !== id)
}

function push(tone: ToastTone, message: string, options: ToastOptions = {}) {
  const id = nextId++
  const item: ToastItem = {
    id,
    tone,
    message,
    actionLabel: options.actionLabel,
    action: options.action,
  }
  // 同屏最多 3 条：新的进来，最老的让位。
  items.value = [...items.value.slice(-2), item]
  const timeout = options.timeoutMs ?? (tone === 'error' ? 0 : options.action ? 9000 : 4000)
  if (timeout > 0) window.setTimeout(() => dismiss(id), timeout)
  return id
}

export const toast = {
  success: (message: string, options: ToastOptions = {}) => push('success', message, options),
  info: (message: string, options: ToastOptions = {}) => push('info', message, options),
  error: (message: string, options: ToastOptions = {}) => push('error', message, options),
  /** 可撤销的操作：9 秒内可点「撤销」 */
  undo: (message: string, undo: () => void) => push('info', message, { actionLabel: '撤销', action: undo }),
}

export function useToasts() {
  return items
}

export { dismiss as dismissToast }
