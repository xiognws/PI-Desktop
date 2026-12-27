/**
 * 用例抽屉「执行历史」行间的 ↑/↓ 焦点移动。
 *
 * 历史行是普通的 `<button>`：Tab 能到，但一屏十来行要按很多次 Tab。这里只做
 * 索引计算 —— 到第一条/最后一条就停住（不绕回），`count<=0` 或当前索引不在
 * 列表里时给一个安全答案；真正的 focus 交给页面。
 */
export function neighborIndex(current: number, count: number, step: number): number {
  if (count <= 0) return current
  if (current < 0) return 0
  const next = current + step
  return Math.max(0, Math.min(count - 1, next))
}

/** Home / End：首条或末条的索引；空表给 -1（没什么可聚焦的）。 */
export function edgeIndex(count: number, edge: 'first' | 'last'): number {
  if (count <= 0) return -1
  return edge === 'first' ? 0 : count - 1
}
