
<script setup lang="ts">
/**
 * 语义数据表：所有列表页共用的 `<table>` 外壳。
 *
 * 以前的列表是 div/grid（甚至整行一个 `<button>`），读屏读不出表头、列、
 * 排序状态。这里统一成真表格：`th scope="col"` + `aria-sort` + caption，
 * 视觉仍用 Tailwind 令牌，行高与竖条沿用 `.state-row`。
 *
 * 用法：给 columns/rows/row-key/caption，用 `#cell-<key>` 插槽渲染单元格，
 * 需要展开行时用 `#sub-row` 插槽放一条 `<tr>`；点击表头触发 `sort` 事件。
 */
import { ChevronDown, ChevronUp, ChevronsUpDown } from 'lucide-vue-next'
import type { DataColumn } from './dataTable'

const props = withDefaults(
  defineProps<{
    columns: DataColumn[]
    rows: Array<any>
    /** Row property holding a stable key, or a function returning it. */
    rowKey: string | ((row: any) => string | number)
    /** Screen-reader table caption (also used as aria-label). */
    caption: string
    sortKey?: string
    sortDir?: 'asc' | 'desc'
    clickable?: boolean
    /** Row padding: `comfortable` = py-2, `compact` = py-1 (from 显示选项). */
    density?: 'comfortable' | 'compact'
    /** Optional `data-tone` for the 3px row bar. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tone?: (row: any) => string | undefined
    /**
     * Row that just appeared (a rerun's new execution): renders `data-fresh="true"`,
     * which the stylesheet flashes once so the user can follow the new row.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fresh?: (row: any) => boolean
  }>(),
  { sortKey: '', sortDir: 'asc', clickable: false, density: 'comfortable' },
)

const emit = defineEmits<{
  (event: 'sort', key: string): void
  (event: 'row-click', row: any): void
}>()

function keyOf(row: any) {
  return typeof props.rowKey === 'function' ? props.rowKey(row) : row[props.rowKey]
}

function ariaSort(column: DataColumn): 'ascending' | 'descending' | 'none' {
  if (props.sortKey !== column.key) return 'none'
  return props.sortDir === 'asc' ? 'ascending' : 'descending'
}

function onSort(column: DataColumn) {
  if (column.sortable) emit('sort', column.key)
}

function onRowClick(row: any) {
  if (props.clickable) emit('row-click', row)
}
</script>

<template>
  <div class="overflow-x-auto">
    <table class="w-full border-collapse text-left">
      <caption class="sr-only">{{ caption }}</caption>
      <colgroup>
        <col
          v-for="column in columns"
          :key="column.key"
          :style="column.width ? { width: column.width } : undefined"
        />
      </colgroup>
      <thead>
        <tr class="border-b border-line">
          <th
            v-for="column in columns"
            :key="column.key"
            scope="col"
            :aria-sort="column.sortable ? ariaSort(column) : undefined"
            class="px-2 font-normal whitespace-nowrap text-meta text-muted-2 first:pl-4 last:pr-4"
            :class="[density === 'compact' ? 'py-1.5' : 'py-2', column.align === 'right' ? 'text-right' : 'text-left']"
          >
            <!-- `#head-<key>` 用来把表头换成别的东西（例如全选复选框） -->
            <slot :name="`head-${column.key}`" :column="column">
              <button
                v-if="column.sortable"
                type="button"
                class="-mx-1 inline-flex items-center gap-1 rounded-[4px] px-1 py-0.5 text-meta text-muted-2 hover:text-fg"
                @click="onSort(column)"
              >
                {{ column.label }}
                <ChevronUp
                  v-if="sortKey === column.key && sortDir === 'asc'"
                  class="h-3 w-3"
                  aria-hidden="true"
                />
                <ChevronDown
                  v-else-if="sortKey === column.key"
                  class="h-3 w-3"
                  aria-hidden="true"
                />
                <ChevronsUpDown v-else class="h-3 w-3 opacity-40" aria-hidden="true" />
              </button>
              <template v-else>{{ column.label }}</template>
            </slot>
          </th>
        </tr>
      </thead>
      <tbody>
        <template v-for="(row, index) in rows" :key="keyOf(row)">
          <tr
            class="state-row border-b border-line-soft last:border-b-0"
            :data-tone="tone ? tone(row) : undefined"
            :data-fresh="fresh && fresh(row) ? 'true' : undefined"
            :class="clickable ? 'cursor-pointer hover:bg-surface-2' : ''"
            @click="onRowClick(row)"
          >
            <td
              v-for="column in columns"
              :key="column.key"
              class="px-2 align-middle text-body first:pl-4 last:pr-4"
              :class="[density === 'compact' ? 'py-1' : 'py-2', column.align === 'right' ? 'text-right' : '']"
            >
              <slot
                :name="`cell-${column.key}`"
                :row="row"
                :value="row[column.key]"
                :index="index"
              >
                {{ row[column.key] }}
              </slot>
            </td>
          </tr>
          <slot name="sub-row" :row="row" :index="index" />
        </template>
      </tbody>
    </table>
  </div>
</template>
