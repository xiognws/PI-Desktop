/**
 * 阶段草稿的合并规则：保存之后那次「重读阶段列表」不能把用户刚改的下拉/输入框冲掉。
 *
 * `current` 是页面里正在编辑的草稿，`baseline` 是上一次从服务端读回来时的原样，
 * `fresh` 是这次重读到的服务端值。三者同键比较：
 * - 当前值 == 基线（用户没动过这一格）→ 用服务端的 `fresh`；
 * - 当前值 != 基线（用户改过、还没保存）→ 保留用户的 `current`；
 * - `fresh` 里没有的阶段（服务端删了）→ 丢掉；
 * - 没有基线的阶段（第一次加载）→ 用 `fresh`。
 */
export type StageDraftLike = {
  kind: string
  target: string
  tool: string
  timeout_s: number
  manualText: string
}

export function sameDraft(a: StageDraftLike, b: StageDraftLike): boolean {
  return (
    a.kind === b.kind &&
    a.target === b.target &&
    a.tool === b.tool &&
    a.timeout_s === b.timeout_s &&
    a.manualText === b.manualText
  )
}

export function mergeDrafts<T extends StageDraftLike>(
  current: Record<string, T>,
  baseline: Record<string, T>,
  fresh: Record<string, T>,
): Record<string, T> {
  const merged: Record<string, T> = {}
  for (const [key, server] of Object.entries(fresh)) {
    const now = current[key]
    const was = baseline[key]
    if (now && was && !sameDraft(now, was)) {
      merged[key] = now
    } else {
      merged[key] = server
    }
  }
  return merged
}
