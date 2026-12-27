/**
 * 批量动作的汇总句（运行记录页：批量执行用例 / 批量生成报告）。
 *
 * 与执行页的 `batchRerunSummary` 同一条规矩：只要有一条没成功，整句就按错误报，
 * 不能写成「已为 3 个运行投递执行」让人以为全投上了。
 */
export type BatchKind = 'execute' | 'report'

export function batchOutcomeSummary(
  kind: BatchKind,
  total: number,
  failed: number,
): { ok: boolean; text: string } {
  const done = Math.max(0, total - failed)
  const verb = kind === 'execute' ? '投递执行' : '生成报告'
  const noun = kind === 'execute' ? '投递' : '生成'
  if (failed <= 0) {
    return { ok: true, text: kind === 'execute' ? `已为 ${done} 个运行投递执行` : `已为 ${done} 个运行生成报告` }
  }
  if (done === 0) return { ok: false, text: `选中的 ${total} 个运行都没能${noun}` }
  return { ok: false, text: `已${verb} ${done} 个，${failed} 个没成功` }
}
