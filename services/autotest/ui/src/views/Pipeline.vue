<script setup lang="ts">
/**
 * 流水线：按「人真正会用的顺序」把一次测试活动串起来。
 *
 * 之前每一步都要靠 Agent 或 curl 打接口，界面上只能看到产物。这一页把顺序固定成
 * 资料入库 → 解析 → 设计用例 → 评审 → 生成脚本 → 执行 → 报告，每一步给出
 * 「现在能不能跑（依赖是否满足）」「跑出来的真实数字」「下一步去哪看」。
 */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { AlertCircle, ArrowRight, Loader2, Lock, Play, RefreshCw } from 'lucide-vue-next'
import { exceptionSummary } from '@/lib/exceptionClasses'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hasHostBridge, hostRead, hostWriteOr, knowledgeRead, knowledgeWrite } from '@/lib/host'
import { RUN_STATUS, styleOf } from '@/lib/status'

const route = useRoute()
const projectId = route.params.projectId as string

type Run = {
  id: string
  module?: string
  requirement_ref?: string
  stage?: string
  status?: string
  updated_at?: string
}
type Step = { seq: number; tool: string; stage: string; status: string; summary: string }
type RunStatus = {
  run_id: string
  stage: string
  status: string
  steps: Step[]
  execution: Record<string, number>
  failures: { script_name: string; status: string; failure: string }[]
  bugs: number
}

const runs = ref<Run[]>([])
const runId = ref('')
const status = ref<RunStatus | null>(null)
const requirements = ref<{ filename: string }[]>([])
const knowledge = ref<{ filename: string; chunk_count: number }[]>([])
const caseCount = ref(0)
const scriptCount = ref(0)
const reference = ref('')

const busy = ref('')
// ③ 跳过哪些用例、为什么：这是"待补资料"清单，随设计结果一起显示。
const designGaps = ref<{ function_point: string; reason: string; case_types: string[] }[]>([])
const performanceGaps = ref<Record<string, string>>({})
// 异常覆盖面：这次设计覆盖了哪些失效模式、哪些功能点还缺异常依据
const exceptionCoverage = ref<{ byClass: Record<string, number>; gaps: Record<string, string[]> }>({
  byClass: {},
  gaps: {},
})

// 评审阶段回报的异常覆盖面（评审看到的和用例页一致）
const reviewCoverage = ref<Record<string, number>>({})

// 缺被测件契约的功能点：脚本补不上断言就卡在这里
const contractGap = ref<string[]>([])

// 汇总"还缺哪些失效模式"，同一类在多处缺失只报一次
const gapClassesText = computed(() => {
  const seen = new Set<string>()
  for (const labels of Object.values(exceptionCoverage.value.gaps)) {
    for (const label of labels) seen.add(label)
  }
  return Array.from(seen).join(' · ')
})
// 这一页的产出按哪一版固定提示词规则生成：规则在 services/autotest/prompts/ 里，改规则要升版本。
const promptRefs = ref<{ stage: string; ref: string }[]>([])
const message = useFeedbackRef('success')
const error = useFeedbackRef('error')

const GAP_REASONS: Record<string, string> = {
  no_hit: '知识库没提到这个功能点，需要补一份对应资料',
  empty_source: '资料这一节只有标题、没有正文（多为表格/图片），要补原文',
  no_clause: '命中的条款没有可判定内容（没有阈值，也没有"应/必须"）',
}

const STEPS = [
  { key: 'ingest', title: '① 资料入库', hint: '把上传的项目资料切分进知识库', to: 'requirements', tool: '' },
  { key: 'parse', title: '② 解析需求', hint: '资料 → 功能点 / 非功能 / 依赖 / 风险', to: 'requirements', tool: 'autotest_prd_parse' },
  { key: 'design', title: '③ 设计用例', hint: '按功能点生成功能与异常用例', to: 'cases', tool: 'autotest_case_design' },
  { key: 'review', title: '④ 评审用例', hint: '挑出不可测与重复用例', to: 'cases', tool: 'autotest_case_review' },
  { key: 'author', title: '⑤ 生成脚本', hint: '每条用例一个 pytest 脚本', to: 'scripts', tool: 'autotest_script_author' },
  { key: 'execute', title: '⑥ 执行', hint: '跑脚本，统计用例级结果', to: 'executions', tool: 'autotest_run_result' },
  { key: 'report', title: '⑦ 出报告', hint: '生成 Markdown 报告并归档知识库', to: 'reports', tool: 'autotest_report' },
] as const

function lastStep(tool: string): Step | null {
  const steps = status.value?.steps ?? []
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].tool === tool) return steps[index]
  }
  return null
}

function stepSummary(key: string): string {
  if (key === 'ingest') {
    if (!requirements.value.length) return '还没有项目资料'
    const missing = requirements.value.filter(
      (item) => !knowledge.value.some((doc) => doc.filename === item.filename),
    ).length
    const chunks = knowledge.value.reduce((sum, doc) => sum + (doc.chunk_count || 0), 0)
    return missing
      ? `${requirements.value.length} 份资料，${missing} 份未入库`
      : `${requirements.value.length} 份资料已全部入库，共 ${chunks} 个切片`
  }
  const step = lastStep(STEPS.find((item) => item.key === key)!.tool)
  if (!step) return '还没跑'
  return step.summary || '已完成'
}

function stepDone(key: string): boolean {
  if (key === 'ingest') {
    return (
      requirements.value.length > 0 &&
      requirements.value.every((item) => knowledge.value.some((doc) => doc.filename === item.filename))
    )
  }
  const step = lastStep(STEPS.find((item) => item.key === key)!.tool)
  return Boolean(step) && step!.status !== 'failed'
}

/** 依赖没满足就不让点，并在按钮旁说清楚缺哪一步。 */
function blocker(key: string): string {
  if (key === 'ingest' || key === 'parse') {
    return requirements.value.length ? '' : '先上传项目资料'
  }
  const order = ['parse', 'design', 'review', 'author', 'execute', 'report']
  const index = order.indexOf(key)
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (!stepDone(order[cursor])) {
      return `先完成「${STEPS.find((item) => item.key === order[cursor])!.title}」`
    }
  }
  if (key === 'execute' && !scriptCount.value) return '还没有脚本'
  return ''
}

const progress = computed(() => STEPS.filter((step) => stepDone(step.key)).length)

/** 执行完但还没出报告时，run 的 status 仍是 running（生命周期如此），界面上要说人话。 */
const statusLabel = computed(() => {
  const current = status.value
  if (!current) return '—'
  if (current.stage === 'executed' && current.status === 'running') return '执行完成，待出报告'
  return styleOf(RUN_STATUS, current.status).label
})

/**
 * One generation step through the host. The shell's channel forwards the body
 * verbatim to the engine's route; without the bridge (engine-served page) the
 * same route is called over `/api/…`.
 */
async function stageWrite<T = any>(slug: string, body: Record<string, unknown>): Promise<T> {
  const method =
    slug === 'prd-parse'
      ? 'autotest.workflow.prdParse'
      : slug === 'case-design'
        ? 'autotest.workflow.caseDesign'
        : slug === 'case-review'
          ? 'autotest.workflow.caseReview'
          : slug === 'script-author'
            ? 'autotest.workflow.scriptAuthor'
            : 'autotest.workflow.logAnalyze'
  return await hostWriteOr<T>(method, { projectId, body }, () =>
    api(`/workflow/${slug}`, { method: 'POST', body: JSON.stringify(body) }),
  )
}

async function api(path: string, init?: RequestInit) {
  const response = await fetch(`/api/projects/${projectId}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`)
  return body
}

/**
 * The shell's bridge peels both envelope layers, so a host payload arrives as
 * the innermost object (`{ runs }`, `{ run_id, steps, … }`), while the
 * engine-served page still gets `{ ok, data, summary }`. Read either shape
 * instead of assuming the engine's one.
 */
function payloadOf<T = any>(body: any): T {
  return (body?.data ?? body) as T
}

/** Same for the envelope's `summary`, which the shell strips. */
function summaryOf(body: any, fallback: string): string {
  return body?.summary ?? body?.data?.summary ?? fallback
}

async function loadAssets() {
  // Host reads in the desktop shell (ADR 0413 step B); the routes stay for the
  // engine-served page. These four feed every step blocker below: while they
  // fall back to `/api` the shell answers 410, the asset counts stay 0, and ① is
  // never unlocked, which makes the whole seven-step chain unclickable.
  const hostRequirements = hostRead<any>('autotest.requirements.list', { projectId })
  const hostDocuments = knowledgeRead<any>('knowledge.documents.list', { scope: 'project', projectId })
  const hostCases = hostRead<any>('autotest.cases.list', { projectId })
  const hostScripts = hostRead<any>('autotest.scripts.list', { projectId })
  const [reqs, docs, cases, scripts] = await Promise.all([
    (hostRequirements ?? api('/requirements')).catch(() => ({ requirements: [] })),
    (hostDocuments ?? api('/knowledge/documents')).catch(() => ({})),
    (hostCases ?? api('/cases')).catch(() => ({ cases: [] })),
    (hostScripts ?? api('/scripts')).catch(() => ({ scripts: [] })),
  ])
  requirements.value = reqs.requirements ?? []
  knowledge.value = (docs.documents ?? docs.data?.documents ?? []) as { filename: string; chunk_count: number }[]
  caseCount.value = (cases.cases ?? []).length
  scriptCount.value = (scripts.scripts ?? []).length
  if (!reference.value && requirements.value.length) {
    reference.value = requirements.value[0].filename
  }
}

async function loadRuns() {
  const hostRuns = hostRead<any>('autotest.runs.list', { projectId, limit: 20 })
  const body = await (hostRuns ?? api('/workflow/runs?limit=20')).catch(() => ({ data: { runs: [] } }))
  runs.value = payloadOf<any>(body)?.runs ?? []
  if (!runId.value && runs.value.length) runId.value = runs.value[0].id
  if (runId.value) await loadStatus()
}

async function loadStatus() {
  if (!runId.value) {
    status.value = null
    return
  }
  // Host read in the desktop shell (ADR 0413 step B); the route stays for the
  // engine-served page.
  const hostStatus = hostRead<any>('autotest.runs.status', { projectId, runId: runId.value })
  const body = await (hostStatus ?? api(`/workflow/runs/${runId.value}/status`)).catch(() => null)
  status.value = payloadOf<any>(body) ?? null
  if (status.value?.execution) {
    caseCount.value = caseCount.value || 0
  }
}

async function refresh() {
  error.value = ''
  try {
    await loadAssets()
    await loadRuns()
  } catch (problem) {
    error.value = String((problem as Error).message ?? problem)
  }
}

async function runStage(key: string) {
  busy.value = key
  message.value = ''
  error.value = ''
  try {
    if (key === 'ingest') {
      const payload = { module: '', tags: '项目资料' }
      const body = await (knowledgeWrite<any>('knowledge.documents.importFromSpecs', {
        projectId,
        ...payload,
      }) ??
        api('/knowledge/documents/from-specs', {
          method: 'POST',
          body: JSON.stringify(payload),
        }))
      message.value = summaryOf(body, '已入库')
    } else if (key === 'parse') {
      const body = await stageWrite('prd-parse', {
        requirement_ref: reference.value,
        module: '',
        run_id: runId.value || undefined,
      })
      runId.value = payloadOf<any>(body)?.run_id || runId.value
      message.value = summaryOf(body, '解析完成')
    } else if (key === 'design') {
      const body = await stageWrite('case-design', { run_id: runId.value })
      const design = payloadOf<any>(body)
      designGaps.value = design?.uncovered || []
      performanceGaps.value = design?.stats?.performance_gaps || {}
      exceptionCoverage.value = {
        byClass: design?.by_exception_class || {},
        gaps: design?.exception_gaps || {},
      }
      message.value = summaryOf(body, '用例已生成')
    } else if (key === 'review') {
      const body = await stageWrite('case-review', { run_id: runId.value })
      reviewCoverage.value = payloadOf<any>(body)?.exception_coverage || {}
      message.value = summaryOf(body, '评审完成')
    } else if (key === 'author') {
      const body = await stageWrite('script-author', { run_id: runId.value })
      contractGap.value = payloadOf<any>(body)?.contract_missing_points || []
      message.value = summaryOf(body, '脚本已生成')
    } else if (key === 'execute') {
      await hostWriteOr(
        'autotest.runs.execute',
        { projectId, runId: runId.value, body: { timeout_s: 180 } },
        async () => {
          return await api(`/workflow/runs/${runId.value}/execute`, {
            method: 'POST',
            body: JSON.stringify({ timeout_s: 180 }),
          })
        },
      )
      await waitForExecution()
      message.value = '执行完成'
    } else if (key === 'report') {
      // Host write in the desktop shell (ADR 0413 step D); the route stays for
      // the engine-served page.
      const body = await hostWriteOr<any>(
        'autotest.runs.report',
        { projectId, runId: runId.value, body: {} },
        () => api(`/workflow/runs/${runId.value}/report`, { method: 'POST', body: '{}' }),
      )
      message.value = summaryOf(body, '报告已生成')
    }
    await loadAssets()
    await loadStatus()
  } catch (problem) {
    error.value = `${key} 失败：${String((problem as Error).message ?? problem)}`
  } finally {
    busy.value = ''
  }
}

/** 执行是后台线程：轮询到出现新的 run_result 步骤（或 run 结束）为止。 */
async function waitForExecution() {
  const before = (status.value?.steps ?? []).filter((s) => s.tool === 'autotest_run_result').length
  const deadline = Date.now() + 6 * 60 * 1000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    await loadStatus()
    const after = (status.value?.steps ?? []).filter((s) => s.tool === 'autotest_run_result').length
    if (after > before) return
    if (status.value?.status === 'done' || status.value?.status === 'failed') return
  }
  throw new Error('执行超时（6 分钟未返回结果）')
}

async function loadPrompts() {
  // No host read for prompts yet (only a save), and the shell answers 410 to
  // `/api`, so the list stays empty there instead of firing a request that can
  // only fail. The engine-served page keeps its route.
  if (hasHostBridge()) {
    promptRefs.value = []
    return
  }
  try {
    const body = await api('/workflow/prompts')
    promptRefs.value = (body.data?.prompts || []).map((item: { stage: string; ref: string }) => ({
      stage: item.stage,
      ref: item.ref,
    }))
  } catch {
    promptRefs.value = []
  }
}

async function loadContractGap() {
  // 进页面就把"缺被测件契约"的功能点摆出来：这是骨架补不上断言的真正原因，
  // 不该只有点过「执行」之后才看得到。
  // Same as `loadPrompts`: there is no host read for the scaffold yet, so the
  // shell shows "no gap list" rather than firing a request that ends in 410.
  if (hasHostBridge()) {
    contractGap.value = []
    return
  }
  try {
    const body = await api('/workflow/dut-contract/scaffold')
    contractGap.value = (body.data?.entries ?? []).map((item: { function_point: string }) => item.function_point)
  } catch {
    contractGap.value = []
  }
}

onMounted(async () => {
  await refresh()
  await loadPrompts()
  await loadContractGap()
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1100px] px-8 py-7">
      <!-- 页头：标题 + 一句说清这一页做什么。不放按钮，动作在轨道上 -->
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">流水线</h1>
          <p class="mt-1 text-body text-muted">
            一次性走完 7 步：资料入库 → 解析需求 → 设计用例 → 评审用例 → 生成脚本 → 执行 → 出报告。每一步都用真实数据，前一步没完成就不让点下一步，产物落库；定时或单条触发去「测试计划」，历史记录在「运行记录」。
          </p>
        </div>
        <div class="flex items-center gap-2 pt-1">
          <select
            v-model="runId"
            class="h-9 min-w-[260px] rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg"
            @change="loadStatus"
          >
            <option value="">选择一次运行</option>
            <option v-for="run in runs" :key="run.id" :value="run.id">
              {{ run.id }} · {{ run.requirement_ref || '未选资料' }}
            </option>
          </select>
          <button
            class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3"
            @click="refresh"
          >
            <RefreshCw class="h-4 w-4" /> 刷新
          </button>
        </div>
      </header>

      <!-- 运行摘要：一行等宽读数（这是页面上唯一的"仪表"位置） -->
      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <label class="flex items-center gap-2 text-body text-muted">
          解析哪份资料
          <select
            v-model="reference"
            class="h-8 min-w-[240px] rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg"
          >
            <option v-for="item in requirements" :key="item.filename" :value="item.filename">
              {{ item.filename }}
            </option>
          </select>
        </label>
        <span class="mono text-body text-fg">
          {{ progress }}<span class="text-muted">/{{ STEPS.length }} 步</span>
        </span>
        <span v-if="status" class="mono text-meta text-muted">
          {{ status.run_id }} · {{ status.stage || '—' }} · {{ statusLabel }}
        </span>
      </div>

      <!-- 七步轨道：每步一行，左侧 3px 状态竖条 + 等宽序号 -->
      <ol class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <li
          v-for="(step, index) in STEPS"
          :key="step.key"
          class="state-bar flex items-start gap-4 border-b border-line-soft px-5 py-4 last:border-b-0"
          :data-tone="
            busy === step.key
              ? 'accent'
              : stepDone(step.key)
                ? 'success'
                : blocker(step.key)
                  ? 'neutral'
                  : 'accent'
          "
        >
          <span class="mono w-6 shrink-0 pt-0.5 text-meta text-muted-2">
            {{ String(index + 1).padStart(2, '0') }}
          </span>

          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-baseline gap-x-2">
              <span class="text-[14px] text-fg">{{ step.title.replace(/^[①-⑦]\s*/, '') }}</span>
              <span class="text-meta text-muted-2">{{ step.hint }}</span>
            </div>
            <p class="mt-1 text-body text-muted">{{ stepSummary(step.key) }}</p>

            <!-- 按钮为什么是灰的，写在卡片上，别只藏在 title 里：读屏和触屏都读不到 title。 -->
            <p
              v-if="blocker(step.key)"
              class="mt-1 flex items-start gap-1 text-meta text-muted-2"
            >
              <Lock class="mt-0.5 h-3 w-3 shrink-0" />
              <span>还不能执行：{{ blocker(step.key) }}</span>
            </p>

            <p
              v-if="step.key === 'execute' && status?.execution?.total"
              class="mono mt-1 text-meta text-muted"
            >
              用例 {{ status.execution.total }} · 通过 {{ status.execution.pass ?? 0 }} · 跳过
              {{ status.execution.skip ?? 0 }} · 失败 {{ status.execution.fail ?? 0 }} · 脚本
              {{ status.execution.scripts ?? 0 }}
            </p>
            <p v-if="step.key === 'design'" class="mono mt-1 text-meta text-muted">
              用例库 {{ caseCount }} 条
            </p>
            <p v-if="step.key === 'author'" class="mono mt-1 text-meta text-muted">
              脚本库 {{ scriptCount }} 个
            </p>
            <div v-if="step.key === 'author' && contractGap.length" class="mt-2">
              <p class="text-meta text-warn">
                {{ contractGap.length }} 个功能点还没接入被测件，对应脚本只能停在骨架
              </p>
              <p class="mt-0.5 text-meta text-muted-2">
                {{ contractGap.slice(0, 4).join(' · ') }}<span v-if="contractGap.length > 4"> …</span>
              </p>
              <router-link
                :to="`/project/${projectId}/contract`"
                class="mt-1 inline-flex h-7 items-center rounded-[4px] border border-line px-2 text-meta text-fg hover:bg-surface-3"
              >去填契约</router-link>
            </div>

            <p
              v-if="step.key === 'review' && Object.keys(reviewCoverage).length"
              class="mt-2 text-meta text-muted"
            >
              评审覆盖 {{ exceptionSummary(reviewCoverage) }}
            </p>

            <div
              v-if="step.key === 'design' && Object.keys(exceptionCoverage.byClass).length"
              class="mt-2"
            >
              <p class="text-meta text-fg-2">
                异常覆盖 {{ exceptionSummary(exceptionCoverage.byClass) }}
              </p>
              <p
                v-if="Object.keys(exceptionCoverage.gaps).length"
                class="mt-0.5 text-meta text-muted-2"
              >
                {{ Object.keys(exceptionCoverage.gaps).length }} 个功能点还有失效模式因资料没写到而没出用例：
                {{ gapClassesText }}
              </p>
            </div>

            <div v-if="step.key === 'design' && designGaps.length" class="mt-2">
              <p class="text-meta text-warn">待补资料：这些功能点没有原文依据，未生成用例</p>
              <ul class="mt-1 space-y-0.5">
                <li v-for="gap in designGaps" :key="gap.function_point" class="text-meta text-muted">
                  <span class="text-fg-2">{{ gap.function_point }}</span>
                  <span class="text-muted-2"> — {{ GAP_REASONS[gap.reason] || gap.reason }}</span>
                </li>
              </ul>
            </div>

            <div v-if="step.key === 'design' && Object.keys(performanceGaps).length" class="mt-2">
              <p class="text-meta text-warn">性能条款缺少可测阈值，未生成用例：</p>
              <ul class="mt-1 space-y-0.5">
                <li v-for="(text, key) in performanceGaps" :key="key" class="text-meta text-muted">
                  <span class="text-fg-2">{{ key }}</span>
                  <span class="text-muted-2"> — {{ text }}</span>
                </li>
              </ul>
            </div>

            <ul v-if="step.key === 'execute' && status?.failures?.length" class="mt-2 space-y-1">
              <li
                v-for="(item, i) in status.failures"
                :key="i"
                class="flex items-start gap-2 text-meta text-danger"
              >
                <AlertCircle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span class="truncate">{{ item.script_name }}：{{ item.failure }}</span>
              </li>
            </ul>
          </div>

          <div class="flex shrink-0 items-center gap-1">
            <button
              class="flex h-8 items-center gap-2 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
              :disabled="Boolean(busy) || Boolean(blocker(step.key))"
              :title="blocker(step.key) || (busy ? '正在执行，请稍候' : '执行这一步')"
              @click="runStage(step.key)"
            >
              <Loader2 v-if="busy === step.key" class="h-3.5 w-3.5 animate-spin" />
              <Play v-else class="h-3.5 w-3.5" />
              {{ busy === step.key ? '进行中' : stepDone(step.key) ? '重跑' : '执行' }}
            </button>
            <router-link
              :to="`/project/${projectId}/${step.to}`"
              class="flex h-8 items-center gap-1 rounded-[8px] px-2 text-body text-muted hover:bg-surface-3 hover:text-fg"
            >
              查看 <ArrowRight class="h-3.5 w-3.5" />
            </router-link>
          </div>
        </li>
      </ol>

      <footer class="mt-4 space-y-1">
        <p class="text-meta text-muted-2">
          ⑤ 生成的是 pytest 骨架（每条用例一个文件、断言待补）；补完断言的脚本执行时才得到真实通过/失败。
        </p>
        <p v-if="promptRefs.length" class="mono text-meta text-muted-2">
          规则 {{ promptRefs.map((item) => item.ref).join(' · ') }}
        </p>
      </footer>
    </div>

  </div>
</template>
