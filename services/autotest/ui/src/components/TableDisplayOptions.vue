<script setup lang="ts">
/**
 * 列表「显示」按钮：列显隐 + 行距。
 *
 * 放在列表右上角的工具条里，点开是一个小面板：上半行距（舒适/紧凑），
 * 下半每列一个复选。状态由 `useTablePrefs` 持，这里只负责渲染与发事件。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Columns3 } from 'lucide-vue-next'
import type { DataColumn } from './dataTable'
import type { TableDensity } from '@/composables/useTablePrefs'

const props = defineProps<{
  columns: DataColumn[]
  hidden: string[]
  density: TableDensity
}>()

const emit = defineEmits<{
  (event: 'toggle-column', key: string): void
  (event: 'set-density', density: TableDensity): void
}>()

const open = ref(false)
const root = ref<HTMLElement | null>(null)

const visibleCount = computed(
  () => props.columns.filter((column) => !props.hidden.includes(column.key)).length,
)

function isLastVisible(column: DataColumn) {
  return !props.hidden.includes(column.key) && visibleCount.value <= 1
}

function onPointerDown(event: MouseEvent) {
  if (!open.value) return
  if (root.value?.contains(event.target as Node)) return
  open.value = false
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && open.value) open.value = false
}

onMounted(() => {
  document.addEventListener('mousedown', onPointerDown)
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onPointerDown)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="root" class="relative">
    <button
      type="button"
      class="flex h-8 items-center gap-1.5 rounded-[8px] border border-line-strong bg-surface px-2.5 text-body text-fg hover:bg-surface-3"
      :aria-expanded="open"
      aria-haspopup="dialog"
      title="选择显示哪些列、行距多大"
      @click="open = !open"
    >
      <Columns3 class="h-3.5 w-3.5" aria-hidden="true" /> 显示
    </button>

    <div
      v-if="open"
      role="dialog"
      aria-label="列表显示选项"
      class="absolute right-0 top-9 z-40 w-56 rounded-[12px] border border-line bg-surface p-3 shadow-lg"
    >
      <p class="text-meta text-muted-2">行距</p>
      <div class="mt-1.5 flex items-center gap-1" role="radiogroup" aria-label="行距">
        <button
          type="button"
          role="radio"
          :aria-checked="density === 'comfortable'"
          class="h-7 flex-1 rounded-[8px] border px-2 text-meta"
          :class="density === 'comfortable' ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong text-fg'"
          @click="emit('set-density', 'comfortable')"
        >舒适</button>
        <button
          type="button"
          role="radio"
          :aria-checked="density === 'compact'"
          class="h-7 flex-1 rounded-[8px] border px-2 text-meta"
          :class="density === 'compact' ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong text-fg'"
          @click="emit('set-density', 'compact')"
        >紧凑</button>
      </div>

      <p class="mt-3 text-meta text-muted-2">显示列</p>
      <ul class="mt-1 max-h-[220px] space-y-0.5 overflow-auto">
        <li v-for="column in columns" :key="column.key">
          <label
            class="flex cursor-pointer items-center gap-2 rounded-[4px] px-1 py-1 text-body text-fg hover:bg-surface-2"
            :title="isLastVisible(column) ? '至少保留一列' : undefined"
          >
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :checked="!hidden.includes(column.key)"
              :disabled="isLastVisible(column)"
              :title="isLastVisible(column) ? '至少保留一列，最后一列不能取消勾选' : `显示或隐藏「${column.label}」列`"
              @change="emit('toggle-column', column.key)"
            />
            {{ column.label }}
          </label>
        </li>
      </ul>
      <p v-if="hidden.length" class="mt-2 text-meta text-muted-2">
        已隐藏 {{ hidden.length }} 列 · 点上面的框恢复
      </p>
    </div>
  </div>
</template>
