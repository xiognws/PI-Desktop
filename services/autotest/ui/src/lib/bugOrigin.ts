/**
 * 缺陷单从哪儿来：一次工作流运行（`wf_...`），还是一条执行（`execution:<id>`）。
 *
 * 「记为缺陷单」那一路没有工作流运行：`bugs.run_id` / `last_run_id` 带
 * `execution:` 前缀，`repro` 存执行号。缺陷页据此把这张单链回当时的执行详情，
 * 而不是跳到 `/runs?run=execution:13` —— 那个运行根本不存在。
 *
 * 纯规则，不碰 IO；页面与单测共用同一个口径。
 */

export const EXECUTION_RUN_PREFIX = 'execution:'

export type BugOrigin = {
  run_id?: string
  last_run_id?: string
  repro?: string
}

/** 这条缺陷单对应的执行号；不是执行来源就返回 0。 */
export function executionIdOfBug(bug: BugOrigin | null | undefined): number {
  const runs = [bug?.last_run_id, bug?.run_id].map((value) => String(value ?? '').trim())
  for (const run of runs) {
    if (!run.startsWith(EXECUTION_RUN_PREFIX)) continue
    const id = Number(run.slice(EXECUTION_RUN_PREFIX.length))
    if (Number.isInteger(id) && id > 0) return id
  }
  // 合并后的单子 repro 会被更新成最近一条执行号。只有 run_id 本来带前缀时才
  // 把数字 repro 当执行号 —— 运行维度的行号不能误认成执行 id。
  const prefixed = runs.some((run) => run.startsWith(EXECUTION_RUN_PREFIX))
  const repro = Number(String(bug?.repro ?? '').trim())
  return prefixed && Number.isInteger(repro) && repro > 0 ? repro : 0
}

export function isExecutionBug(bug: BugOrigin | null | undefined): boolean {
  return executionIdOfBug(bug) > 0
}
