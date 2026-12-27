import { ref, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

/**
 * 列表页筛选/排序状态 ⇄ URL query 的双向同步。
 *
 * 以前只有知识库读 `route.query`：刷新、后退或把链接发给同事，筛选就丢了。
 * 用法：
 *   const filters = useListQuery('cases', { module: '', priority: '', status: '', type: '' })
 *   filters.value.module = '动力'   // 150ms 后写进 URL
 * 默认值不写进 query；从 URL 读回来的值会直接填进状态，所以刷新/深链都能还原。
 * 只改当前页自己的 key，其他 query（例如运行记录页的 ?run=）原样保留。
 */
export function useListQuery<T extends Record<string, string>>(
  defaults: T,
  options: { debounceMs?: number } = {},
): Ref<T> {
  const route = useRoute()
  const router = useRouter()
  const state = ref({ ...defaults }) as Ref<T>

  function readFromRoute() {
    const next: Record<string, string> = { ...defaults }
    for (const key of Object.keys(defaults)) {
      const value = route.query[key]
      if (typeof value === 'string' && value !== '') next[key] = value
    }
    state.value = next as T
  }

  readFromRoute()

  let timer: ReturnType<typeof setTimeout> | null = null
  function writeToRoute() {
    const query: Record<string, string> = {}
    for (const [key, value] of Object.entries(route.query)) {
      if (typeof value === 'string') query[key] = value
    }
    for (const key of Object.keys(defaults) as Array<keyof T & string>) {
      const value = state.value[key]
      if (value && value !== defaults[key]) query[key] = value
      else delete query[key]
    }
    void router.replace({ query })
  }

  watch(
    state,
    () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(writeToRoute, options.debounceMs ?? 150)
    },
    { deep: true },
  )

  // 浏览器后退/前进或外部跳到同一页带新 query：把状态拉回来。
  watch(
    () => route.query,
    () => {
      const current = state.value as Record<string, string>
      let differs = false
      for (const key of Object.keys(defaults)) {
        const incoming = typeof route.query[key] === 'string' ? String(route.query[key]) : defaults[key]
        if (current[key] !== incoming) differs = true
      }
      if (differs) readFromRoute()
    },
  )

  return state
}
