<script setup lang="ts">
import { CheckCircle2, Info, X, XCircle } from 'lucide-vue-next'
import { dismissToast, useToasts, type ToastItem } from '@/composables/useToast'

const items = useToasts()

const STYLES: Record<string, string> = {
  success: 'border-success-line bg-success-soft text-fg',
  info: 'border-accent-line bg-accent-soft text-fg',
  error: 'border-danger-line bg-danger-soft text-fg',
}

async function copyError(item: ToastItem) {
  try {
    await navigator.clipboard.writeText(item.message)
    dismissToast(item.id)
  } catch {
    // clipboard unavailable: keep the toast so the text can still be selected
  }
}
</script>

<template>
  <!-- 右下角堆叠；每条的读屏播报走 LiveRegion，这里 role=status 仅作语义兜底 -->
  <div
    class="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[360px] flex-col gap-2"
    aria-label="通知"
  >
    <div
      v-for="item in items"
      :key="item.id"
      role="status"
      :data-tone="item.tone"
      class="pointer-events-auto flex items-start gap-2 rounded-[8px] border px-3 py-2 text-body shadow-sm"
      :class="STYLES[item.tone]"
    >
      <CheckCircle2 v-if="item.tone === 'success'" class="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />
      <XCircle v-else-if="item.tone === 'error'" class="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
      <Info v-else class="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
      <p class="min-w-0 flex-1 whitespace-pre-wrap break-words">{{ item.message }}</p>
      <button
        v-if="item.action && item.actionLabel"
        type="button"
        class="shrink-0 rounded-[4px] px-1.5 py-0.5 text-meta font-medium text-accent hover:bg-surface-3"
        @click="item.action(); dismissToast(item.id)"
      >{{ item.actionLabel }}</button>
      <button
        v-if="item.tone === 'error'"
        type="button"
        class="shrink-0 rounded-[4px] px-1.5 py-0.5 text-meta text-muted hover:bg-surface-3 hover:text-fg"
        @click="copyError(item)"
      >复制</button>
      <button
        type="button"
        class="shrink-0 rounded-[4px] p-0.5 text-muted hover:bg-surface-3 hover:text-fg"
        aria-label="关闭通知"
        title="关闭通知"
        @click="dismissToast(item.id)"
      >
        <X class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
