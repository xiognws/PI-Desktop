/**
 * 保存的筛选视图（Linear 的 Custom View 那一档）。
 *
 * 筛选已经进 URL（刷新、分享、后退都能还原），但「我常看的那个口径」还是要每次重敲
 * 一遍：未归因的失败、只看骨架用例、某个模块的用例。一个视图 = 起个名字存下当前这组
 * 非默认筛选条件，点一下套回去。存在 localStorage（按 视图 + 项目 分键）——它是个人
 * 习惯，不是团队配置，所以不进服务端。
 *
 * 这里只有纯规则：快照、修剪、增删、以及「当前筛选是不是正好等于某个视图」。读写和
 * 页面接线在 composables/useSavedViews.ts。
 */
export type SavedView = { id: string; name: string; query: Record<string, string> }

/** 一个视图列表的上限：再多就不是「常看的几个」了，而是一份藏在 localStorage 里的书签堆。 */
export const MAX_VIEWS = 8
/** 视图名上限（与输入框的 maxlength 同一个数）。 */
export const MAX_NAME = 24

/**
 * 当前筛选里「不是默认值」的那部分。
 *
 * 空值与默认值都不进视图 —— 与 `useListQuery` 写回 URL 的口径一致：视图存的是差异，
 * 不是整张表单，所以默认值改了以后旧视图不会被一个陈旧的字面值钉死。
 */
export function snapshotQuery(
  state: Record<string, string>,
  defaults: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = String(state[key] ?? '').trim()
    if (value && value !== fallback) out[key] = value
  }
  return out
}

/** 没有任何筛选时不值得存：存下来只会得到一个点不动的空视图。 */
export function isEmptyQuery(query: Record<string, string>): boolean {
  return Object.keys(query).length === 0
}

/** 两个筛选快照是不是同一组条件（键序无关）。 */
export function sameQuery(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

/** 读存储：坏 JSON、缺字段、非字符串值、超上限都修剪掉，绝不抛。 */
export function parseViews(raw: string | null | undefined): SavedView[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: SavedView[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const row = item as { id?: unknown; name?: unknown; query?: unknown }
    const id = String(row.id ?? '').trim()
    const name = String(row.name ?? '').trim().slice(0, MAX_NAME)
    if (!id || !name) continue
    const query: Record<string, string> = {}
    if (row.query && typeof row.query === 'object') {
      for (const [key, value] of Object.entries(row.query as Record<string, unknown>)) {
        if (typeof value === 'string' && value !== '') query[key] = value
      }
    }
    if (isEmptyQuery(query)) continue
    if (out.some((view) => view.id === id || view.name === name)) continue
    out.push({ id, name, query })
    if (out.length >= MAX_VIEWS) break
  }
  return out
}

/**
 * 存一个新视图（新的排在最前）。返回新列表与一句错误；`error` 非空时列表原样返回。
 * 空名字、空筛选、重名、超过上限都当错误而不是悄悄改写用户的东西。
 */
export function addView(
  list: SavedView[],
  name: string,
  query: Record<string, string>,
  id: string,
): { list: SavedView[]; error: string } {
  const trimmed = String(name ?? '').trim()
  if (!trimmed) return { list, error: '给这个视图起个名字' }
  if (trimmed.length > MAX_NAME) return { list, error: `视图名最多 ${MAX_NAME} 个字` }
  if (isEmptyQuery(query)) return { list, error: '当前没有筛选，先筛一下再存' }
  if (list.some((view) => view.name === trimmed)) {
    return { list, error: `已经有一个叫「${trimmed}」的视图了` }
  }
  if (list.length >= MAX_VIEWS) {
    return { list, error: `最多存 ${MAX_VIEWS} 个视图，先删掉一个` }
  }
  return { list: [{ id, name: trimmed, query: { ...query } }, ...list], error: '' }
}

/** 删一个视图（id 不存在时原样返回）。 */
export function removeView(list: SavedView[], id: string): SavedView[] {
  return list.filter((view) => view.id !== id)
}
