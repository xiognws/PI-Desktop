/**
 * 失败归因的纯规则：哪条执行算「失败待归因」、未归因数怎么算、筛选怎么匹配。
 *
 * 归因本身是一次判断（产品缺陷 / 自动化缺陷 / 环境问题 / 非缺陷），存在
 * `execution_verdicts`，由引擎的 `PUT …/executions/:id/verdict` 写入，列表与详情
 * 读回同一份（`autotest_db::verdicts::attach`）。这里只放不碰 IO 的判断，页面与单测
 * 共用；中文文案在 `lib/status.ts` 的 `FAILURE_VERDICT`。
 */

/** 一条执行行上的归因（后端 `verdict` 字段：对象，或没归因时的 null）。 */
export type ExecutionVerdict =
  | {
      kind?: string
      note?: string
      defect_id?: string
      created_at?: string
      updated_at?: string
    }
  | null
  | undefined

/** 归因已经记成的那张缺陷单（没记过就是空串）。 */
export function defectIdOf(verdict: ExecutionVerdict): string {
  return String(verdict?.defect_id ?? '').trim()
}

/**
 * 这条归因还能不能再记缺陷单：只有「产品缺陷」这个结论才对应一张单，已经记过的
 * 不重开（接口也会把第二次请求答成同一张单，这里只是别让按钮骗人）。
 */
export function canFileDefect(verdict: ExecutionVerdict): boolean {
  return verdictKind(verdict) === 'product_bug' && defectIdOf(verdict) === ''
}

/** 需要人给个说法的执行状态（`executions.status` 存的是中文标签）。 */
const FAILURE_STATUSES = ['失败', '无法执行', '异常']

export function isFailureStatus(status: string | null | undefined): boolean {
  return FAILURE_STATUSES.includes(String(status ?? '').trim())
}

/** 后端形状不总一样（null / 缺字段 / 空对象）：统一成「有结论的 kind」还是空串。 */
export function verdictKind(verdict: ExecutionVerdict): string {
  return String(verdict?.kind ?? '').trim()
}

/** 失败且还没有人说过为什么 —— 这才是需要归因的那一类。 */
export function needsTriage(status: string | null | undefined, verdict: ExecutionVerdict): boolean {
  return isFailureStatus(status) && verdictKind(verdict) === ''
}

/** 列表工具条上的读数：失败里还有几条没归因。 */
export function unattributedFailures(
  rows: Array<{ status?: string; verdict?: ExecutionVerdict }>,
): number {
  return rows.filter((row) => needsTriage(row.status, row.verdict)).length
}

/**
 * 用例行上的「最近一次」：`last_result` 是 `execution_cases.result` 的中文标签，
 * `last_verdict_kind` 是那次执行的归因 kind（没归因是空串）。
 */
export type CaseLastRun = {
  last_result?: string | null
  last_verdict_kind?: string | null
}

/** 用例结果里算「红」的那几种（与 Rust `flaky::verdict_of` 的 Fail 分支同一份词表）。 */
const FAILED_CASE_RESULTS = ['失败', '异常', '错误', 'fail', 'failed', 'error']

/** 这条用例最近一次是红的、而且没人给过归因 —— 它还在等一个说法。 */
export function caseNeedsTriage(row: CaseLastRun): boolean {
  const result = String(row?.last_result ?? '')
    .trim()
    .toLowerCase()
  return (
    FAILED_CASE_RESULTS.includes(result) &&
    String(row?.last_verdict_kind ?? '').trim() === ''
  )
}

/** 用例列表工具条上的读数：有几条用例最近一次是红的、还没归因。 */
export function unattributedCases(rows: CaseLastRun[]): number {
  return rows.filter((row) => caseNeedsTriage(row)).length
}

/**
 * 归因筛选：`''`/`'all'` 全部、`'unattributed'` 只看未归因的失败、其余按 kind 精确
 * 匹配。「未归因」的口径与 [`needsTriage`] 同一个 —— 一条通过的执行不会因为没写
 * 归因而出现在「未归因」里。
 */
export function matchesVerdictFilter(
  row: { status?: string; verdict?: ExecutionVerdict },
  filter: string | null | undefined,
): boolean {
  const value = String(filter ?? '').trim()
  if (!value || value === 'all') return true
  if (value === 'unattributed') return needsTriage(row.status, row.verdict)
  return verdictKind(row.verdict) === value
}

/**
 * 批量归因的结果一句话：成功几条、失败几条。全成是成功消息，全败是失败消息
 * （调用方按 `ok` 决定 toast 颜色）。
 */
export function batchTriageSummary(
  total: number,
  failed: number,
  word: string,
): { ok: boolean; text: string } {
  const done = Math.max(0, total - failed)
  if (failed <= 0) return { ok: true, text: `已把 ${done} 条失败记为「${word}」` }
  if (!done) return { ok: false, text: `选中的 ${failed} 条失败都没能记上` }
  return { ok: false, text: `已记 ${done} 条为「${word}」，${failed} 条没记上` }
}

/** 失败按归因分档的计数（概览的「失败归因」条）：总数、各档条数、未归因数。 */
export type VerdictBreakdown = {
  total: number
  byKind: Record<string, number>
  unattributed: number
}

export function verdictBreakdown(
  rows: Array<{ status?: string; verdict?: ExecutionVerdict }>,
): VerdictBreakdown {
  const byKind: Record<string, number> = {}
  let unattributed = 0
  let total = 0
  for (const row of rows) {
    if (!isFailureStatus(row.status)) continue
    total += 1
    const kind = verdictKind(row.verdict)
    if (!kind) {
      unattributed += 1
      continue
    }
    byKind[kind] = (byKind[kind] ?? 0) + 1
  }
  return { total, byKind, unattributed }
}
