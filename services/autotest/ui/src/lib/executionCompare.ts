/**
 * 两次执行的差异（修复后重跑最常见的问句：哪些红转绿了、哪些本来绿现在红了）。
 *
 * 输入是 `GET /executions/:id/cases` 的行（host 读通道与引擎路由形状相同），
 * 按 case_id 对齐；结果只按 case_id 判断，不把执行顺序或行号当作身份。
 * 纯函数，页面与单测共用。
 */

export type CaseResult = {
  case_id?: string
  result?: string
  error_message?: string
  duration_ms?: number
}

export type Change = 'fixed' | 'regressed' | 'still-failing' | 'still-passing' | 'only-before' | 'only-after'

export type CompareRow = {
  case_id: string
  before: string
  after: string
  change: Change
}

/** 结果列既可能是中文标签也可能是英文枚举（历史数据两种都见过）。 */
export function isPassingResult(result: string | null | undefined): boolean {
  return ['通过', 'pass', 'passed', 'ok'].includes(String(result ?? '').trim())
}

function isFailure(result: string): boolean {
  return ['失败', '异常', '无法执行', 'fail', 'failed', 'error'].includes(result.trim())
}

export function compareExecutions(before: CaseResult[], after: CaseResult[]): CompareRow[] {
  const index = (rows: CaseResult[]) => {
    const map = new Map<string, string>()
    for (const row of rows) {
      const id = String(row.case_id ?? '').trim()
      if (id) map.set(id, String(row.result ?? ''))
    }
    return map
  }
  const left = index(before)
  const right = index(after)
  const ids = [...new Set([...left.keys(), ...right.keys()])].sort()
  return ids.map((case_id) => {
    const hasBefore = left.has(case_id)
    const hasAfter = right.has(case_id)
    const b = left.get(case_id) ?? ''
    const a = right.get(case_id) ?? ''
    let change: Change
    if (!hasBefore) change = 'only-after'
    else if (!hasAfter) change = 'only-before'
    else if (isPassingResult(b) && !isPassingResult(a)) change = 'regressed'
    else if (!isPassingResult(b) && isPassingResult(a)) change = 'fixed'
    else if (isFailure(a)) change = 'still-failing'
    else change = 'still-passing'
    return { case_id, before: b, after: a, change }
  })
}

export type CompareSummary = {
  fixed: number
  regressed: number
  stillFailing: number
  onlyBefore: number
  onlyAfter: number
}

export function compareSummary(rows: CompareRow[]): CompareSummary {
  const summary: CompareSummary = {
    fixed: 0,
    regressed: 0,
    stillFailing: 0,
    onlyBefore: 0,
    onlyAfter: 0,
  }
  for (const row of rows) {
    if (row.change === 'fixed') summary.fixed += 1
    else if (row.change === 'regressed') summary.regressed += 1
    else if (row.change === 'still-failing') summary.stillFailing += 1
    else if (row.change === 'only-before') summary.onlyBefore += 1
    else if (row.change === 'only-after') summary.onlyAfter += 1
  }
  return summary
}

export const CHANGE_LABEL: Record<Change, string> = {
  fixed: '转绿',
  regressed: '新增失败',
  'still-failing': '仍然失败',
  'still-passing': '仍然通过',
  'only-before': '仅前一次',
  'only-after': '仅后一次',
}

/**
 * 「有变化」的行：转绿、新增失败，或只出现在一次里（用例集变了）。结果一样的
 * 两种（仍然通过、仍然失败）不算变化 —— 读数卡已经给出它们的条数，表里不必再占行。
 */
export function isChangedRow(row: CompareRow): boolean {
  return row.change !== 'still-passing' && row.change !== 'still-failing'
}

export function changedCount(rows: CompareRow[]): number {
  return rows.filter(isChangedRow).length
}

/** 「只看有变化」开关：关着原样返回，开着只留变化行（行序不变）。 */
export function filterCompareRows(rows: CompareRow[], onlyChanged: boolean): CompareRow[] {
  return onlyChanged ? rows.filter(isChangedRow) : rows
}

/**
 * 读数卡点下去的那一类：六个变化里除「仍然通过」外的五个，加一个「两次都有」
 * （前一次后一次都在，也就是不是仅一侧）。页面上的四张卡各对应一个。
 */
export type ChangeFilter = Change | 'both'

const CHANGE_FILTERS: ChangeFilter[] = [
  'fixed',
  'regressed',
  'still-failing',
  'only-before',
  'only-after',
  'both',
]

/** URL 上的 `?change=` 只认这几个值；其它（拼错、手改）当作没筛。 */
export function parseChangeFilter(value: unknown): ChangeFilter | '' {
  const raw = String(value ?? '').trim()
  return (CHANGE_FILTERS as string[]).includes(raw) ? (raw as ChangeFilter) : ''
}

export function changeFilterLabel(filter: ChangeFilter): string {
  return filter === 'both' ? '两次都有' : CHANGE_LABEL[filter]
}

export function filterByChange(rows: CompareRow[], filter: ChangeFilter | ''): CompareRow[] {
  if (!filter) return rows
  if (filter === 'both') {
    return rows.filter((row) => row.change !== 'only-before' && row.change !== 'only-after')
  }
  return rows.filter((row) => row.change === filter)
}

/**
 * 用例抽屉里的「对比这两次」：历史按新 → 旧给（`ORDER BY started_at DESC`），
 * 所以后一次是第一条、前一次是第二条。不足两条就没得比，返回 null。
 */
export function lastTwoExecutionIds(
  history: Array<{ execution_id?: number | string | null }>,
): { before: string; after: string } | null {
  const ids = (history ?? [])
    .map((row) => String(row?.execution_id ?? '').trim())
    .filter((id) => id !== '')
  if (ids.length < 2) return null
  return { before: ids[1], after: ids[0] }
}

/**
 * 执行详情页的「对比上一次」：执行列表按新 → 旧给，紧挨在当前这一条后面的那条
 * 就是上一次；当前已是最早一条（或列表里找不到自己）就没得比，返回 null。
 * 列表行的编号两种写法都见过（`id` / `execution_id`），以 `id` 为准。
 */
export function previousExecutionId(
  rows: Array<{ id?: number | string | null; execution_id?: number | string | null }>,
  currentId: number | string,
): string | null {
  const want = String(currentId ?? '').trim()
  if (!want) return null
  const ids = (rows ?? [])
    .map((row) => String(row?.id ?? row?.execution_id ?? '').trim())
    .filter((id) => id !== '')
  const index = ids.indexOf(want)
  if (index < 0) return null
  return ids[index + 1] ?? null
}

/**
 * 执行列表每一行的「上一次」邻居：同一份（新 → 旧）执行列表里紧挨着当前这条
 * 之后的那一条。返回 `当前 id → 上一条 id`，最早一条不在表里。与详情页头部
 * 「对比上一次」同一份口径（[`previousExecutionId`]）。
 */
export function previousExecutionMap(
  rows: Array<{ id?: number | string | null; execution_id?: number | string | null }>,
): Record<string, string> {
  const out: Record<string, string> = {}
  const ids = (rows ?? [])
    .map((row) => String(row?.id ?? row?.execution_id ?? '').trim())
    .filter((id) => id !== '')
  for (let index = 0; index + 1 < ids.length; index += 1) {
    out[ids[index]] = ids[index + 1]
  }
  return out
}

/** 对比页的地址：前一次 / 后一次编号按 URL 约定的 `a` / `b` 写。 */
export function compareHref(projectId: string, beforeId: string, afterId: string): string {
  const query = new URLSearchParams({ a: String(beforeId ?? ''), b: String(afterId ?? '') })
  return `/project/${encodeURIComponent(projectId)}/compare?${query.toString()}`
}

/**
 * 对比页请人给「后一次」下结论时的一句话：比上次多了几条失败、还有几条老样子。
 * 两类都没有就返回空串 —— 没什么新失败可解释时页面不该追问。
 */
export function compareFailureLine(summary: CompareSummary): string {
  const parts: string[] = []
  if (summary.regressed > 0) parts.push(`新增失败 ${summary.regressed} 条`)
  if (summary.stillFailing > 0) parts.push(`仍然失败 ${summary.stillFailing} 条`)
  return parts.join('、')
}

/** 报告里的文件名：两次执行的编号按页面上的顺序写（前 → 后）。 */
export function compareReportName(beforeId: string, afterId: string): string {
  return `compare-${beforeId || 'a'}-${afterId || 'b'}.md`
}

/** 表头单元格转义：竖线会把列打断，换行会把行打断。 */
function mdCell(value: string): string {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 对比报告（Markdown）：读数 + 逐条对照表，直接贴进缺陷单、周报或群聊。
 *
 * 报告始终写全量行 —— 页面上的「只看有变化」是视图口径，不是报告口径；
 * 看的人在聊天里拿到的应该是两次执行的全部差异与全貌。
 */
export function compareReportMarkdown(input: {
  beforeId: string
  afterId: string
  rows: CompareRow[]
  summary: CompareSummary
  /** 后一次失败的步骤（第三十六/三十七轮的数据）：给了就写一节，空/没给不写。 */
  failedSteps?: Array<{
    label?: string
    status?: string
    durationMs?: number
    detail?: string
    failedBefore?: boolean
  }>
  /** 后一次的失败归因（中文标签由页面渲染好传进来）：没给不写行，空标签写「未归因」。 */
  verdict?: { label?: string; note?: string }
}): string {
  const { beforeId, afterId, rows, summary } = input
  const both = rows.length - summary.onlyBefore - summary.onlyAfter
  const lines = [
    `# 执行对比 #${beforeId} → #${afterId}`,
    '',
    `- 转绿 ${summary.fixed}`,
    `- 新增失败 ${summary.regressed}`,
    `- 仍然失败 ${summary.stillFailing}`,
    `- 两次都有 ${both}`,
  ]
  if (input.verdict) {
    const label = mdCell(input.verdict.label ?? '') || '未归因'
    const note = mdCell(input.verdict.note ?? '')
    lines.push(`- 后一次归因：${label}${note ? ` — ${note}` : ''}`)
  }
  lines.push(
    '',
    '| 用例 | 前一次 | 后一次 | 变化 |',
    '| --- | --- | --- | --- |',
  )
  for (const row of rows) {
    lines.push(
      `| ${mdCell(row.case_id)} | ${mdCell(row.before) || '—'} | ${mdCell(row.after) || '—'} | ${CHANGE_LABEL[row.change]} |`,
    )
  }
  const failedSteps = input.failedSteps ?? []
  if (failedSteps.length) {
    lines.push('', '## 后一次失败的步骤', '')
    for (const step of failedSteps) {
      const bits: string[] = []
      if (step.status) bits.push(step.status)
      if (step.durationMs != null) bits.push(`${Math.round(step.durationMs)} ms`)
      const meta = bits.length ? `（${bits.join('，')}）` : ''
      const history = step.failedBefore ? '上次也失败' : '上次没失败'
      lines.push(`- ${mdCell(step.label ?? '') || '一步'}${meta} — ${history}`)
      if (step.detail) lines.push(`  - 说明：${mdCell(step.detail)}`)
    }
  }
  return `${lines.join('\n')}\n`
}
