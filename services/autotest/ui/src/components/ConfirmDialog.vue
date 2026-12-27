<script setup lang="ts">
/**
 * 应用内确认对话框（替代原生 confirm）。
 *
 * 写法按 NN/g 与 WAI-ARIA APG：标题动词化并复述对象名与数量，主按钮文字是
 * 动作本身（「删除 1 条用例」），危险操作默认焦点放在「取消」，Esc 关闭，
 * 关闭后焦点回到触发它的元素。
 */
import { nextTick, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    body?: string
    confirmLabel: string
    cancelLabel?: string
    tone?: 'danger' | 'default'
  }>(),
  { body: '', cancelLabel: '取消', tone: 'danger' },
)

const emit = defineEmits<{
  (event: 'confirm'): void
  (event: 'cancel'): void
}>()

const cancelRef = ref<HTMLButtonElement | null>(null)
const confirmRef = ref<HTMLButtonElement | null>(null)
let lastFocused: HTMLElement | null = null

watch(
  () => props.open,
  async (open) => {
    if (open) {
      lastFocused = document.activeElement as HTMLElement | null
      await nextTick()
      // 危险操作把默认焦点给「取消」，避免回车直接删掉东西。
      const target = props.tone === 'danger' ? cancelRef.value : confirmRef.value
      target?.focus()
    } else {
      lastFocused?.focus?.()
      lastFocused = null
    }
  },
)

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('cancel')
    return
  }
  if (event.key !== 'Tab') return
  // 焦点只在两个按钮之间循环。
  const first = cancelRef.value
  const second = confirmRef.value
  if (!first || !second) return
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    second.focus()
  } else if (!event.shiftKey && document.activeElement === second) {
    event.preventDefault()
    first.focus()
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    @click.self="emit('cancel')"
    @keydown="onKeydown"
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-body"
      class="w-[420px] max-w-full rounded-[12px] border border-line bg-surface p-5 shadow-xl"
    >
      <h2 id="confirm-dialog-title" class="text-[15px] font-medium text-fg">{{ title }}</h2>
      <p v-if="body" id="confirm-dialog-body" class="mt-2 text-body leading-5 text-muted">{{ body }}</p>
      <div class="mt-4 flex justify-end gap-2">
        <button
          ref="cancelRef"
          type="button"
          class="h-8 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:bg-surface-3"
          @click="emit('cancel')"
        >{{ cancelLabel }}</button>
        <button
          ref="confirmRef"
          type="button"
          class="h-8 rounded-[8px] px-3 text-body text-white"
          :class="tone === 'danger' ? 'bg-danger hover:opacity-90' : 'bg-accent-solid hover:bg-accent'"
          @click="emit('confirm')"
        >{{ confirmLabel }}</button>
      </div>
    </div>
  </div>
</template>
