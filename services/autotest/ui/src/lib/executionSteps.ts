/**
 * 执行事件 → 步骤行（执行详情与对比页共用一份）。
 *
 * 一次执行的事件是扁平的流：`step.start` 开一行（先给 running），`step.end` 收尾
 * 并带上状态、耗时与说明。只有 end 没有 start 的（历史数据、断线重连后补发的）
 * 也算一行 —— 少了它，失败现场会凭空少一步。
 *
 * 纯函数，不碰 DOM 也不发请求；调用方拿去喂 `failedSteps`（lib/failJump）或直接渲染。
 */
export type RunStepEvent = {
  type: string
  stepId?: string
  label?: string
  status?: string
  durationMs?: number
  detail?: Record<string, unknown>
}

export type StepRow = {
  id: string
  label: string
  status: string
  durationMs?: number
  detail?: string
}

/** 步骤说明取 stderr，其次 error；都没有就不留空串。 */
function stepDetailText(detail: Record<string, unknown> | undefined): string {
  const text = [detail?.stderr, detail?.error]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find((value) => value.length > 0)
  return text ?? ''
}

export function stepsFromEvents(events: RunStepEvent[]): StepRow[] {
  const started = new Map<string, StepRow>()
  const rows: StepRow[] = []
  for (const event of events ?? []) {
    if (event.type === 'step.start' && event.stepId) {
      const row: StepRow = {
        id: event.stepId,
        label: event.label ?? event.stepId,
        status: 'running',
      }
      started.set(event.stepId, row)
      rows.push(row)
    } else if (event.type === 'step.end' && event.stepId) {
      const row = started.get(event.stepId)
      const text = stepDetailText(event.detail)
      if (row) {
        row.status = event.status ?? 'fail'
        row.durationMs = event.durationMs
        row.detail = text
      } else {
        rows.push({
          id: event.stepId,
          label: event.stepId,
          status: event.status ?? 'fail',
          durationMs: event.durationMs,
          detail: text,
        })
      }
    }
  }
  return rows
}

export type CompareStepRow = StepRow & { failedBefore: boolean }

/**
 * 给后一次失败的步骤标上「前一次是不是也停在这」。
 *
 * 调用方自己算 beforeFailedIds（`failedSteps(stepsFromEvents(before))`，口径与
 * 「只看失败」「`f` 跳步」同源），这里只做集合判定 —— 这个 lib 不 import 兄弟
 * lib，单测能直接把它当纯函数加载。stepId 相同即同一动作。
 */
export function markFailedBefore<T extends { id: string }>(
  steps: T[],
  beforeFailedIds: Set<string>,
): Array<T & { failedBefore: boolean }> {
  return steps.map((step) => ({ ...step, failedBefore: beforeFailedIds.has(step.id) }))
}
