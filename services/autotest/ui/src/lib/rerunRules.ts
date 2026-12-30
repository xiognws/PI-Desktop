/**
 * 重跑的纯规则：从执行事件里读出「这次跑了哪条用例」，从结果里读出「新生成了哪些
 * 执行号」。不碰 IO，所以能单测；`lib/rerun.ts` 负责 host / HTTP 两条通道。
 */
export type RerunEvent = { type?: string; caseId?: string; caseIds?: string[] }

export type RerunResult = {
  case_id?: string
  status?: string
  /** 单条用例运行允许的尝试次数（1 = 只跑一次，旧行为）。 */
  max_attempts?: number
  runs?: Array<{
    execution_id?: number
    status?: string
    attempt?: number
    attempts_used?: number
  }>
}

/** 这次用例运行到底用掉了几次尝试（没重试过就是 1）。 */
export function attemptsUsedOf(result: RerunResult | null | undefined): number {
  const runs = result?.runs ?? []
  return runs.reduce(
    (most, run) => Math.max(most, Number(run.attempts_used ?? run.attempt ?? 1)),
    1,
  )
}

/**
 * 这次执行覆盖的用例编号，按出现顺序去重。
 * 新记录在 `run.start.caseIds`（一次执行可以带多条用例）；更早的记录只有事件上的
 * `caseId`。两种都空说明这条记录没有可重跑的用例（例如用例已被删掉）。
 */
export function caseIdsFromEvents(events: RerunEvent[]): string[] {
  const ids: string[] = []
  const push = (id?: string) => {
    if (id && !ids.includes(id)) ids.push(id)
  }
  for (const event of events) {
    if (Array.isArray(event.caseIds) && event.caseIds.length) event.caseIds.forEach(push)
    else push(event.caseId)
  }
  return ids
}

/** 结果里新生成的执行号（可能不止一条：一条用例挂多个脚本）。 */
export function newExecutionIds(result: RerunResult): number[] {
  return (result.runs ?? [])
    .map((run) => run.execution_id)
    .filter((id): id is number => typeof id === 'number')
}

/** 把跑完的结果翻成一句话里用的判定词，详情页与列表共用。 */
export function verdictWord(status?: string): string {
  if (status === 'pass') return '通过'
  if (status === 'fail') return '失败'
  return '完成'
}

/**
 * 批量重跑后的那一句汇总（执行列表「已选 N 个 → 批量重跑」）。
 * 全成功算成功提示；只要有一条没跑起来就是错误提示——半句话的成功会让人以为都跑了。
 */
export function batchRerunSummary(
  total: number,
  created: number[],
  failed: number,
): { ok: boolean; text: string } {
  const done = Math.max(0, total - failed)
  const ids = created.map((id) => `#${id}`).join(' ')
  if (failed <= 0) {
    return { ok: true, text: ids ? `已重跑 ${done} 次执行，新生成 ${ids}` : `已重跑 ${done} 次执行` }
  }
  if (!done) return { ok: false, text: `选中的 ${failed} 次执行都没能重跑` }
  return { ok: false, text: `已重跑 ${done} 次，${failed} 次未成功` }
}
