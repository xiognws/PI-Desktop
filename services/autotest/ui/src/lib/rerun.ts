/**
 * 「重跑」一次执行 = 把这次执行跑过的用例再跑一遍（IO 那一半）。
 *
 * 用例才是可执行单位，执行记录只是结果：一次执行在事件里记着它跑了哪条用例
 * （`run.start.caseIds`；旧记录退回事件上的 `caseId`）。执行详情页的「重跑此用例」
 * 与执行列表行内的「重跑」都走这里——两处各写一份 host/HTTP 双通道，迟早有一边
 * 漏掉 host 分支。纯规则在 `lib/rerunRules.ts`，那边不碰 IO，能单测。
 */
import { hostRead, hostWriteOr } from '@/lib/host'
import {
  attemptsUsedOf,
  batchRerunSummary,
  caseIdsFromEvents,
  newExecutionIds,
  verdictWord,
  type RerunEvent,
  type RerunResult,
} from '@/lib/rerunRules'

export type CaseRunResult = RerunResult

export { attemptsUsedOf, batchRerunSummary, caseIdsFromEvents, newExecutionIds, verdictWord }

async function eventsOfExecution(projectId: string, executionId: number): Promise<RerunEvent[]> {
  const host = hostRead<{ events?: RerunEvent[] }>('autotest.executions.get', { projectId, executionId })
  if (host) return (await host).events ?? []
  const response = await fetch(`/api/projects/${projectId}/executions/${executionId}/events`)
  if (!response.ok) throw new Error(`读取执行 #${executionId} 的事件失败：HTTP ${response.status}`)
  const payload = (await response.json()) as { events?: RerunEvent[] }
  return payload.events ?? []
}

/** 这条执行覆盖的用例编号（列表页拿不到事件，必须现查一次）。 */
export async function caseIdsOfExecution(projectId: string, executionId: number): Promise<string[]> {
  return caseIdsFromEvents(await eventsOfExecution(projectId, executionId))
}

/**
 * 跑一次这条用例（同步等结果，HTTP 与 host 同一份入参）。
 *
 * `maxAttempts` > 1 时后端按 `workflow::retry` 的规则重试失败的脚本（和计划触发
 * 同一条循环）；不给就是老行为，只跑一次。
 */
export function runCase(
  projectId: string,
  caseId: string,
  options: { maxAttempts?: number } = {},
): Promise<CaseRunResult> {
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 1))
  return hostWriteOr<CaseRunResult>(
    'autotest.cases.run',
    { projectId, caseId, background: false, maxAttempts },
    async () => {
      const query = maxAttempts > 1 ? `?max_attempts=${maxAttempts}` : ''
      const response = await fetch(`/api/projects/${projectId}/cases/${caseId}/run${query}`, {
        method: 'POST',
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
      return payload as CaseRunResult
    },
  )
}
