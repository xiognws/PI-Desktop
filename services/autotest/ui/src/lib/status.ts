/**
 * 状态词典：全工作台唯一的一份。
 *
 * 之前每个页面自己写一套状态标签和 tone（`STATUS_LABELS`、`RUN_LABEL`、
 * `statusTone()`……），同一个 `waiting_human` 在「运行记录」叫「待审批」、
 * 在总览叫「待人工确认」；漏映射的状态直接把英文枚举（`failed`、
 * `unavailable`）印到界面上。这里按域收拢成几张表：每项都有 `label`（中文）
 * 和 `tone`（徽标颜色 + 图标由 `Badge.vue` 按 tone 给，颜色永远不是唯一载体）。
 */

export type Tone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger'

export type StatusStyle = { label: string; tone: Tone }

/** 工作流 run 的生命周期（Runs / Overview / Reports / Pipeline 共用）。 */
export const RUN_STATUS: Record<string, StatusStyle> = {
  running: { label: '进行中', tone: 'accent' },
  waiting_human: { label: '待审批', tone: 'warn' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'neutral' },
}

/** 工作流内部步骤的状态。`error` 是旧记录里的写法，和 `failed` 同一档。 */
export const RUN_STEP_STATUS: Record<string, StatusStyle> = {
  ok: { label: '成功', tone: 'success' },
  warning: { label: '警告', tone: 'warn' },
  failed: { label: '失败', tone: 'danger' },
  error: { label: '失败', tone: 'danger' },
  running: { label: '执行中', tone: 'accent' },
}

/** 一次执行 / 一个步骤在事件流里的判定（pass / fail / skip / unavailable …）。 */
export const RUN_RESULT: Record<string, StatusStyle> = {
  pass: { label: '通过', tone: 'success' },
  fail: { label: '失败', tone: 'danger' },
  skip: { label: '跳过', tone: 'neutral' },
  unavailable: { label: '无法执行', tone: 'warn' },
  error: { label: '异常', tone: 'danger' },
  running: { label: '执行中', tone: 'accent' },
  cancelled: { label: '已取消', tone: 'warn' },
}

/** `executions.status` 列存的中文标签。 */
export const EXECUTION_STATUS: Record<string, StatusStyle> = {
  执行中: { label: '执行中', tone: 'accent' },
  已完成: { label: '已完成', tone: 'success' },
  失败: { label: '失败', tone: 'danger' },
  无法执行: { label: '无法执行', tone: 'warn' },
  异常: { label: '异常', tone: 'danger' },
  已取消: { label: '已取消', tone: 'warn' },
}

/** 用例的表头状态列。 */
export const CASE_STATUS: Record<string, StatusStyle> = {
  已通过: { label: '已通过', tone: 'success' },
  失败: { label: '失败', tone: 'danger' },
  未执行: { label: '未执行', tone: 'neutral' },
}

/** 用例评审结论。 */
export const REVIEW_STATUS: Record<string, StatusStyle> = {
  待评审: { label: '待评审', tone: 'warn' },
  已通过: { label: '已通过', tone: 'success' },
  已拒绝: { label: '已拒绝', tone: 'danger' },
}

/** 缺陷单状态。 */
export const BUG_STATUS: Record<string, StatusStyle> = {
  open: { label: '待修', tone: 'danger' },
  fixed: { label: '已修', tone: 'warn' },
  verified: { label: '已验证', tone: 'success' },
  wontfix: { label: '忽略', tone: 'neutral' },
}

/** 缺陷严重度。 */
export const BUG_SEVERITY: Record<string, StatusStyle> = {
  blocker: { label: '阻塞', tone: 'danger' },
  major: { label: '严重', tone: 'warn' },
  minor: { label: '一般', tone: 'neutral' },
}

/** 脚本的断言覆盖度（`script_state` 列：asserted / skeleton / missing / none）。 */
export const SCRIPT_STATE: Record<string, StatusStyle> = {
  asserted: { label: '真断言', tone: 'success' },
  skeleton: { label: '骨架', tone: 'warn' },
  missing: { label: '文件缺失', tone: 'neutral' },
  none: { label: '无脚本', tone: 'neutral' },
}

/** 测试计划（后端目前只会写 enabled）。 */
export const PLAN_STATUS: Record<string, StatusStyle> = {
  enabled: { label: '启用', tone: 'neutral' },
  paused: { label: '已暂停', tone: 'warn' },
  disabled: { label: '已停用', tone: 'neutral' },
}

/**
 * 失败归因（`execution_verdicts.kind`）。
 *
 * 词汇表跟 ReportPortal 的 triage 那四项对齐：产品缺陷 / 自动化缺陷（脚本或断言
 * 写错）/ 环境或台架问题 / 非缺陷（预期行为）。id 与后端
 * `autotest_db::verdicts::KINDS` 一一对应，中文只在这里写一份。
 */
export const FAILURE_VERDICT: Record<string, StatusStyle> = {
  product_bug: { label: '产品缺陷', tone: 'danger' },
  automation_bug: { label: '自动化缺陷', tone: 'warn' },
  environment: { label: '环境问题', tone: 'accent' },
  not_a_defect: { label: '非缺陷', tone: 'neutral' },
}

const ASCII_WORD = /^[a-z][a-z0-9_]*$/i

/** 查不到的状态：照原样显示，但至少把裸英文换成能读的样子。 */
export function styleOf(table: Record<string, StatusStyle>, raw?: string | null): StatusStyle {
  const key = String(raw ?? '').trim()
  if (!key) return { label: '—', tone: 'neutral' }
  const hit = table[key]
  if (hit) return hit
  return { label: key, tone: 'neutral' }
}

/** 只要中文标签的调用方（筛选项、toast 文案）用这个。 */
export function labelOf(table: Record<string, StatusStyle>, raw?: string | null, fallback = ''): string {
  const key = String(raw ?? '').trim()
  if (!key) return fallback
  return table[key]?.label ?? key
}

/** 走查与测试用：判断一段文字是不是漏了映射的裸枚举。 */
export function looksLikeRawEnum(text: string): boolean {
  return ASCII_WORD.test(text.trim())
}
