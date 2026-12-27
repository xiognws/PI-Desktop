/**
 * 单条用例运行的「失败重试次数」偏好（用例页的「失败重试」下拉）。
 *
 * 存在 localStorage 里（和表格显示选项同一套做法：它是这一台机器的偏好，不是项目数据），
 * 取用时夹到 1..3 —— 后端上限是 5，界面上给 3 档就够：一次失败的命令跑 5 遍已经要几分钟。
 */
export const RETRY_BUDGET_KEY = 'autotest:case-retry-attempts'
export const RETRY_BUDGET_MAX = 3

export function clampRetryBudget(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(RETRY_BUDGET_MAX, Math.max(1, Math.trunc(parsed)))
}

export function loadRetryBudget(): number {
  try {
    return clampRetryBudget(window.localStorage.getItem(RETRY_BUDGET_KEY) ?? '1')
  } catch {
    return 1
  }
}

export function saveRetryBudget(value: unknown): number {
  const budget = clampRetryBudget(value)
  try {
    window.localStorage.setItem(RETRY_BUDGET_KEY, String(budget))
  } catch {
    // 隐私模式之类存不住也不该拦住运行
  }
  return budget
}

/** 运行结果要不要在提示里提一句「重试过」。 */
export function retryNote(attemptsUsed: unknown): string {
  const used = clampRetryBudget(Number(attemptsUsed ?? 1))
  if (used <= 1) return ''
  return `（第 ${used} 次尝试才出结果）`
}
