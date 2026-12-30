<script setup lang="ts">
/**
 * 状态徽标：全站只有这一种。
 *
 * 之前每页各写一套药丸（执行页一个屏幕曾经 32 个药丸），读起来像一堆标签。
 * 现在统一成小方角 + 3px 左边条 + 图标 + 文字：颜色不再是唯一载体
 * （WCAG 1.4.1），色盲与灰度打印也能分辨通过/失败/警告/进行中。
 */
import { Check, Circle, Minus, TriangleAlert, X } from 'lucide-vue-next'

withDefaults(
  defineProps<{
    tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger'
    label?: string
  }>(),
  { tone: 'neutral', label: '' },
)

const TONE_BAR: Record<string, string> = {
  neutral: 'bg-surface-4',
  accent: 'bg-accent-solid',
  success: 'bg-success',
  warn: 'bg-warn',
  danger: 'bg-danger',
}

const TONE_ICON: Record<string, string> = {
  neutral: 'text-muted-2',
  accent: 'text-accent',
  success: 'text-success',
  warn: 'text-warn',
  danger: 'text-danger',
}
</script>

<template>
  <span
    class="inline-flex items-center gap-1 rounded-[4px] border border-line bg-surface-2 px-1.5 py-0.5 text-meta leading-4"
    :data-tone="tone"
  >
    <span class="h-3 w-[3px] rounded-[1px]" :class="TONE_BAR[tone]" aria-hidden="true"></span>
    <Check v-if="tone === 'success'" class="h-3 w-3 shrink-0" :class="TONE_ICON[tone]" aria-hidden="true" />
    <X v-else-if="tone === 'danger'" class="h-3 w-3 shrink-0" :class="TONE_ICON[tone]" aria-hidden="true" />
    <TriangleAlert v-else-if="tone === 'warn'" class="h-3 w-3 shrink-0" :class="TONE_ICON[tone]" aria-hidden="true" />
    <Circle v-else-if="tone === 'accent'" class="h-3 w-3 shrink-0 fill-current" :class="TONE_ICON[tone]" aria-hidden="true" />
    <Minus v-else class="h-3 w-3 shrink-0" :class="TONE_ICON[tone]" aria-hidden="true" />
    <slot>{{ label }}</slot>
  </span>
</template>
