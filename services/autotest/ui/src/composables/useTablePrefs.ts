import { computed, ref, watch } from 'vue'
import type { DataColumn } from '@/components/dataTable'

export type TableDensity = 'comfortable' | 'compact'

type StoredPrefs = { hidden?: unknown; density?: unknown }

const STORAGE_PREFIX = 'autotest:table:'

function storageKey(view: string) {
  return `${STORAGE_PREFIX}${view}`
}

function readPrefs(view: string): { hidden: string[]; density: TableDensity } {
  const fallback = { hidden: [] as string[], density: 'comfortable' as TableDensity }
  try {
    const raw = localStorage.getItem(storageKey(view))
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as StoredPrefs | null
    if (!parsed || typeof parsed !== 'object') return fallback
    const hidden = Array.isArray(parsed.hidden)
      ? parsed.hidden.filter((item): item is string => typeof item === 'string')
      : []
    const density: TableDensity = parsed.density === 'compact' ? 'compact' : 'comfortable'
    return { hidden, density }
  } catch {
    // 存储坏了或不可用：退回默认，不影响列表本身可用。
    return fallback
  }
}

/**
 * 列表「显示选项」：哪些列显示、行距，按视图记在 localStorage。
 *
 * 键名按视图区分（executions / runs / cases），各视图互不影响；列集合变化后
 * 存着的旧列 key 会被忽略，至少保留一列，不会把表格藏空。
 */
export function useTablePrefs(view: string, columns: DataColumn[]) {
  const stored = readPrefs(view)
  const knownKeys = new Set(columns.map((column) => column.key))
  const hidden = ref<string[]>(stored.hidden.filter((key) => knownKeys.has(key)))
  const density = ref<TableDensity>(stored.density)

  watch(
    [hidden, density],
    () => {
      try {
        localStorage.setItem(
          storageKey(view),
          JSON.stringify({ hidden: hidden.value, density: density.value }),
        )
      } catch {
        // 存不了就只在本页生效。
      }
    },
    { deep: true },
  )

  const visibleColumns = computed(() => columns.filter((column) => !hidden.value.includes(column.key)))
  const visibleCount = computed(() => visibleColumns.value.length)

  function toggleColumn(key: string) {
    if (!knownKeys.has(key)) return
    if (hidden.value.includes(key)) {
      hidden.value = hidden.value.filter((item) => item !== key)
      return
    }
    if (visibleCount.value <= 1) return
    hidden.value = [...hidden.value, key]
  }

  function setDensity(next: TableDensity) {
    density.value = next === 'compact' ? 'compact' : 'comfortable'
  }

  function reset() {
    hidden.value = []
    density.value = 'comfortable'
  }

  return { hidden, density, visibleColumns, visibleCount, toggleColumn, setDensity, reset }
}
