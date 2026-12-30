import { computed, ref, type Ref } from 'vue'
import {
  addView,
  parseViews,
  removeView,
  sameQuery,
  snapshotQuery,
  type SavedView,
} from '@/lib/savedViews'

/**
 * 保存的筛选视图：读写 localStorage、把视图套回 `useListQuery` 的状态。
 *
 * 键按「视图名 + 项目」分：`autotest:views:<view>:<projectId>`，同一个筛选器
 * （比如执行列表的 status/q/verdict）在不同项目里各存各的，互不串味。
 * 规则在 `lib/savedViews.ts`，这里只碰存储与状态。
 */
export function useSavedViews<T extends Record<string, string>>(
  viewKey: string,
  projectId: string,
  defaults: T,
  state: Ref<T>,
) {
  const storageKey = `autotest:views:${viewKey}:${projectId}`

  function read(): SavedView[] {
    try {
      return parseViews(localStorage.getItem(storageKey))
    } catch {
      // 存储不可用：视图功能退化成「这次会话里能用」。
      return []
    }
  }

  const views = ref<SavedView[]>(read())
  const current = computed(() => snapshotQuery(state.value, defaults))
  const activeId = computed(
    () => views.value.find((view) => sameQuery(view.query, current.value))?.id ?? '',
  )

  function persist(next: SavedView[]) {
    views.value = next
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // 存不下就只在本页生效，不影响筛选本身。
    }
  }

  let counter = 0
  function nextId(): string {
    counter += 1
    return `view_${Date.now().toString(36)}_${counter}`
  }

  /** 存当前筛选为视图；返回错误文案，空串表示成功。 */
  function save(name: string): string {
    const result = addView(views.value, name, current.value, nextId())
    if (result.error) return result.error
    persist(result.list)
    return ''
  }

  /** 把视图套回筛选框：视图没提的键回到默认值。 */
  function applyById(id: string): boolean {
    const view = views.value.find((item) => item.id === id)
    if (!view) return false
    const next: Record<string, string> = {}
    for (const key of Object.keys(defaults)) next[key] = view.query[key] ?? defaults[key]
    state.value = next as T
    return true
  }

  function remove(id: string) {
    persist(removeView(views.value, id))
  }

  return { views, current, activeId, save, applyById, remove }
}
