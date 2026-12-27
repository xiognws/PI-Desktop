/**
 * flaky 名单的证据跳转。
 *
 * 名单说「这条用例 flaky」，读者接着要问的是「哪一次？去看那次的日志」。以前每条
 * 徽章只是文字：看得到 `#12 · 失败`，点不动，只能自己记住执行号再翻执行页面。
 * 这里只放纯的路径/文案规则，跳转本身由 RouterLink 做。
 */
export type FlakyRun = {
  execution_id: number | string
  result?: string
  verdict?: string
  attempt?: number
  /** 这次失败被归成了什么（`product_bug` / `automation_bug` / `environment` / `not_a_defect`）；没归因是 null。 */
  failure_verdict?: string | null
}

/** 执行详情页：事件流、每条用例结果、尝试次数都在那一页。 */
export function executionHref(projectId: string, executionId: number | string): string {
  return `/project/${encodeURIComponent(projectId)}/executions/${encodeURIComponent(String(executionId))}`
}

/**
 * 用例页的详情抽屉（`?case=` 深链，第 32 轮接通）：flaky 卡片上的用例名点过去
 * 直接落在那条用例上 —— 名单说「它 flaky」，接着要问的是「它到底断言了什么」。
 */
export function caseHref(projectId: string, caseId: string | number): string {
  return `/project/${encodeURIComponent(projectId)}/cases?case=${encodeURIComponent(String(caseId))}`
}

/** 最近一次失败的那次执行 —— 「先看红的」。没有失败就返回 null。 */
export function lastFailedRun(runs: FlakyRun[] | null | undefined): FlakyRun | null {
  const list = runs ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (String(list[index].verdict ?? '').toLowerCase() === 'fail') return list[index]
  }
  return null
}

/**
 * 一次失败被归成了什么（`failure_verdict`，没归因是空串）。
 *
 * 名单上一行 `#13 · 失败` 只说了它坏了；归因（环境问题 / 产品缺陷 / 自动化缺陷 /
 * 非缺陷）才说明这条 flaky 值不值得追 —— 台架抖动的红是另一类红。字段可能缺席
 * （未归因，或旧响应），所以按可选读。
 */
export function failureVerdictOf(run: FlakyRun | null | undefined): string {
  return String(run?.failure_verdict ?? '').trim()
}

/** 名单一条的「最近失败被归成什么」：缺字段/没归因给空串。 */
export function lastFailureVerdict(entry: { last_failure_verdict?: string | null } | null | undefined): string {
  return String(entry?.last_failure_verdict ?? '').trim()
}

/**
 * 卡片上列出了几次失败，其中几次已被归因为「环境问题 / 非缺陷」——规则没把它们
 * 算进 flaky 判定（`dismissed_failures`），读到 0 或旧响应没这个字段就别显示。
 */
export function dismissedFailures(entry: { dismissed_failures?: number | null } | null | undefined): number {
  const count = Number(entry?.dismissed_failures ?? 0)
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
}

export function verdictTone(verdict: unknown): 'danger' | 'success' | 'neutral' {
  const word = String(verdict ?? '').toLowerCase()
  if (word === 'fail') return 'danger'
  if (word === 'pass') return 'success'
  return 'neutral'
}

/** 徽章文字：`#12 · 失败`，重试过的加一句「第 2 次尝试」（和执行页同一套说法）。 */
export function runBadgeText(run: FlakyRun): string {
  const head = `#${run.execution_id} · ${run.result ?? ''}`.trim()
  const attempt = Number(run.attempt ?? 1)
  return attempt > 1 ? `${head}（第 ${attempt} 次尝试）` : head
}

/** 名单一行读得出来的名字：有标题用标题，没有才退回 id。 */
export function caseLabel(item: { case_id: string; case_title?: string | null }): string {
  const title = String(item.case_title ?? '').trim()
  return title || item.case_id
}
