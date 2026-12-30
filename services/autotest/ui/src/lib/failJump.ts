/**
 * 执行详情里「跳到下一个失败步骤」的纯规则（`f` 键，见 ExecutionDetail.vue）。
 *
 * 失败集合和「只看失败」筛选用同一个口径：`status !== 'pass'`——跳过、无法执行、
 * 还在跑的步骤对用户来说都是"这一条得看一眼"。循环是环形的：走到最后一个再按回到
 * 第一个，否则一屏几十个步骤时用户敲到末尾就没法回到第 1 条。
 */
export type JumpableStep = { id: string; status: string }

export function failedSteps<T extends JumpableStep>(steps: T[]): T[] {
  return steps.filter((step) => step.status !== 'pass')
}

/** 下一个要去的下标。空集合返回 -1；越界按环处理。 */
export function cycleIndex(current: number, total: number): number {
  if (total <= 0) return -1
  if (!Number.isInteger(current) || current < 0 || current >= total) return 0
  return (current + 1) % total
}
