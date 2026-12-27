<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { RefreshCw, Play, Plus } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostWriteOr } from '@/lib/host'
import { FAILURE_VERDICT, PLAN_STATUS, styleOf } from '@/lib/status'
import {
  caseHref,
  caseLabel,
  dismissedFailures,
  executionHref,
  lastFailedRun,
  lastFailureVerdict,
  runBadgeText,
  verdictTone,
} from '@/lib/flakyEvidence'

const route = useRoute()
const projectId = route.params.projectId as string

type Plan = {
  id: string
  name: string
  description?: string
  cron?: string
  case_count?: number
  last_run?: string | null
  last_result?: string | null
  next_run_at?: string | null
  status?: string
  max_attempts?: number
  case_ids?: string | null
}

type FlakyCase = {
  case_id: string
  case_title?: string
  failures: number
  passes: number
  transitions: number
  runs: { execution_id: number; attempt: number; result: string; verdict: string; failure_verdict?: string | null }[]
  /** 最近一次失败的归因（`execution_verdicts.kind`）；没归因是 null。 */
  last_failure_verdict?: string | null
  /** 卡片列出的失败里，有几次已被归因为「环境问题 / 非缺陷」因而没计入判定。 */
  dismissed_failures?: number
}

// 最近一次失败被归成了什么：归过因才显示徽标。一条「环境问题」的 flaky 与一条
// 「产品缺陷」的 flaky 不是同一类红 —— 先让人看见它是哪一类。
function attribution(item: FlakyCase) {
  const kind = lastFailureVerdict(item)
  return kind ? styleOf(FAILURE_VERDICT, kind) : null
}

// flaky 名单上的每个徽章都能点开那次执行：名单只给结论，证据在执行详情页。
function failedHref(item: FlakyCase): string {
  const failed = lastFailedRun(item.runs)
  return failed ? executionHref(projectId, failed.execution_id) : ''
}

function failedId(item: FlakyCase): string {
  const failed = lastFailedRun(item.runs)
  return failed ? String(failed.execution_id) : ''
}

const plans = ref<Plan[]>([])
const flaky = ref<FlakyCase[]>([])
const rules = ref<{ window: number; min_failures: number; dismissive_kinds?: string[] }>({ window: 5, min_failures: 1 })
const dueCount = ref(0)
const loading = ref(false)
const busyId = ref('')
const error = useFeedbackRef('error')
const message = useFeedbackRef('success')

const name = ref('')
// 空态的「填写计划名称」把光标送到上面的名称输入框
const nameInput = ref<HTMLInputElement | null>(null)
const cron = ref('0 3 * * *')
const caseIds = ref('')
const resources = ref('')
const maxAttempts = ref(1)

const flakyCount = computed(() => flaky.value.length)

// 规则里「哪些归因能把一次红免责」由后端给（`rules.dismissive_kinds`）；页面只把
// id 翻成中文，规则改了词表也不会两边各说一套。
const dismissiveRule = computed(() =>
  (rules.value.dismissive_kinds ?? [])
    .map((kind) => `「${FAILURE_VERDICT[kind]?.label ?? kind}」`)
    .join(''),
)

function splitList(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    const [plansRes, flakyRes, dueRes] = await Promise.all([
      fetch(`/api/projects/${projectId}/plans`),
      fetch(`/api/projects/${projectId}/workflow/flaky`),
      fetch(`/api/projects/${projectId}/plans/due`),
    ])
    const plansBody = await plansRes.json().catch(() => ({}))
    if (!plansRes.ok) throw new Error(plansBody?.detail || `HTTP ${plansRes.status}`)
    plans.value = plansBody?.plans || []
    const flakyBody = await flakyRes.json().catch(() => ({}))
    if (flakyRes.ok) {
      flaky.value = flakyBody?.data?.cases || []
      if (flakyBody?.data?.rules) rules.value = flakyBody.data.rules
    }
    const dueBody = await dueRes.json().catch(() => ({}))
    dueCount.value = dueRes.ok ? dueBody?.data?.total || 0 : 0
    error.value = ''
  } catch (e) {
    error.value = `加载计划失败：${(e as Error).message}`
  } finally {
    loading.value = false
  }
}

async function createPlan() {
  if (!name.value.trim()) {
    error.value = '计划名称不能为空'
    return
  }
  try {
    const payload = {
      name: name.value.trim(),
      cron: cron.value.trim(),
      case_ids: splitList(caseIds.value),
      resource_requirements: splitList(resources.value),
      max_attempts: maxAttempts.value,
    }
    const body = await hostWriteOr<any>(
      'autotest.plans.create',
      { projectId, plan: payload },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/plans`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const parsed = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(parsed?.detail || `HTTP ${res.status}`)
        return parsed
      },
    )
    message.value = `已建计划：${name.value.trim()}（下次 ${body?.next_run_at || '无定时'}）`
    name.value = ''
    caseIds.value = ''
    resources.value = ''
    await load(true)
  } catch (e) {
    message.value = `建计划失败：${(e as Error).message}`
  }
}

async function fire(plan: Plan) {
  busyId.value = plan.id
  message.value = ''
  try {
    const body = await hostWriteOr<any>(
      'autotest.plans.fire',
      { projectId, planId: plan.id, manual: true, background: false },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/plans/${plan.id}/fire?manual=true`, {
          method: 'POST',
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(payload?.detail || `HTTP ${res.status}`)
        return payload
      },
    )
    const data = body?.data || {}
    if (data.duplicate) {
      error.value = `计划「${plan.name}」这一分钟已经触发过，不重复执行`
    } else {
      const runs = (data.executions || []) as { status: string }[]
      message.value = `已触发「${plan.name}」：${runs.length} 个执行（${runs.map((run) => run.status).join('/') || '无用例脚本'}）`
    }
    await load(true)
  } catch (e) {
    message.value = `触发失败：${(e as Error).message}`
  } finally {
    busyId.value = ''
  }
}

let timer: ReturnType<typeof setInterval> | null = null
onMounted(async () => {
  await load()
  timer = setInterval(() => void load(true), 15_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[960px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">测试计划</h1>
          <p class="mt-1 text-body text-muted">
            计划带一个 cron 游标：到期才触发，立即执行不会挪动今晚的定时。
          </p>
        </div>
        <button
          class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
          :disabled="loading"
          @click="load()"
        :title="loading ? '处理中，请稍候' : undefined">
          <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" /> 刷新
        </button>
      </header>

      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <span class="num text-body text-fg">
          {{ plans.length }}<span class="text-muted"> 个计划</span>
        </span>
        <span class="num text-body" :class="dueCount ? 'text-warn' : 'text-fg'">
          {{ dueCount }}<span class="text-muted"> 个到期</span>
        </span>
        <span class="num text-body" :class="flakyCount ? 'text-danger' : 'text-fg'">
          {{ flakyCount }}<span class="text-muted"> 条 flaky</span>
        </span>
      </div>

      <section class="mt-5 rounded-[12px] border border-line bg-surface px-5 py-4">
        <h2 class="flex items-center gap-2 text-body text-fg"><Plus class="h-4 w-4" /> 新建计划</h2>
        <div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          <label class="text-meta text-muted">
            名称
            <input v-model="name" ref="nameInput" class="mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg" placeholder="夜间回归" />
          </label>
          <label class="text-meta text-muted">
            cron（分 时 日 月 周）
            <input v-model="cron" class="mono mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg" placeholder="0 3 * * *" />
          </label>
          <label class="text-meta text-muted">
            单用例最多尝试
            <input v-model.number="maxAttempts" type="number" min="1" max="5" class="num mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg" />
          </label>
          <label class="text-meta text-muted md:col-span-2">
            用例 id（逗号分隔，留空＝不带用例）
            <input v-model="caseIds" class="mono mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg" placeholder="case_xxx, case_yyy" />
          </label>
          <label class="text-meta text-muted">
            需要的设备资源
            <input v-model="resources" class="mono mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg" placeholder="bench_a" />
          </label>
        </div>
        <button
          class="mt-3 h-8 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
          @click="createPlan"
        >建计划</button>
      </section>

      <div v-if="plans.length" class="mt-5 space-y-3">
        <article v-for="plan in plans" :key="plan.id" class="rounded-[12px] border border-line bg-surface px-5 py-4">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span class="text-body text-fg">{{ plan.name }}</span>
            <Badge :tone="styleOf(PLAN_STATUS, plan.status).tone">{{ styleOf(PLAN_STATUS, plan.status).label }}</Badge>
            <span class="mono text-meta text-muted-2">{{ plan.id }}</span>
            <span class="num ml-auto text-meta text-muted-2">下次 {{ plan.next_run_at || '—' }}</span>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-meta text-muted">
            <span class="mono">{{ plan.cron || '无定时（一次性）' }}</span>
            <span class="num">{{ plan.case_count || 0 }} 条用例</span>
            <span v-if="plan.max_attempts && plan.max_attempts > 1" class="num">最多 {{ plan.max_attempts }} 次尝试</span>
            <span class="num">上次 {{ plan.last_run || '—' }}</span>
            <span v-if="plan.last_result" class="text-fg">结果 {{ plan.last_result }}</span>
          </div>
          <div class="mt-3">
            <button
              class="flex h-8 items-center gap-2 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:border-accent hover:text-accent disabled:opacity-40"
              :disabled="busyId === plan.id"
              @click="fire(plan)"
            :title="busyId === plan.id ? '处理中，请稍候' : undefined">
              <Play class="h-4 w-4" /> 立即执行
            </button>
          </div>
        </article>
      </div>
      <EmptyState
        v-else
        class="mt-5"
        title="还没有测试计划"
        hint="填一个 cron 和要跑的用例，计划会按游标到期触发"
      >
        <template #action>
          <button
            type="button"
            class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
            @click="nameInput?.focus()"
          >填写计划名称</button>
        </template>
      </EmptyState>

      <section class="mt-8">
        <h2 class="text-[15px] font-medium text-fg">flaky 判定</h2>
        <p class="mt-1 text-meta text-muted">
          规则：最近 {{ rules.window }} 次有效执行里既通过又失败（失败不少于 {{ rules.min_failures }} 次）＝ flaky；一直失败算坏，不算 flaky。<template v-if="dismissiveRule">归因为{{ dismissiveRule }}的失败不计入（仍在下面的证据里列出）。</template>
        </p>
        <div v-if="flaky.length" class="mt-3 space-y-2">
          <article v-for="item in flaky" :key="item.case_id" class="rounded-[12px] border border-danger-line bg-surface px-5 py-3">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <RouterLink
                :to="caseHref(projectId, item.case_id)"
                class="text-body text-fg underline-offset-2 hover:text-accent hover:underline"
                data-flaky-case-link
                :title="`打开用例 ${item.case_id} 的详情：断言、执行历史与版本`"
              >{{ caseLabel(item) }}</RouterLink>
              <code v-if="item.case_title" class="mono text-meta text-muted">{{ item.case_id }}</code>
              <span class="num text-meta text-danger">{{ item.failures }} 失败 / {{ item.passes }} 通过</span>
              <span class="num text-meta text-muted">来回 {{ item.transitions }} 次</span>
              <RouterLink
                v-if="failedHref(item)"
                :to="failedHref(item)"
                class="num text-meta text-danger underline-offset-2 hover:underline"
                :title="`打开最近一次失败的执行 #${failedId(item)}：事件流与每条用例的结果`"
              >最近失败 #{{ failedId(item) }} →</RouterLink>
              <Badge
                v-if="attribution(item)"
                :tone="attribution(item)?.tone"
                :title="`最近一次失败被归因为「${attribution(item)?.label}」`"
              >{{ attribution(item)?.label }}</Badge>
              <span
                v-if="dismissedFailures(item)"
                class="num text-meta text-muted"
                :title="`列出的失败里有 ${dismissedFailures(item)} 次已被归因为台架/预期问题，规则没有把它们算进去`"
              >其中 {{ dismissedFailures(item) }} 次已归因，未计入</span>
            </div>
            <div class="mt-2 flex flex-wrap gap-2 text-meta">
              <RouterLink
                v-for="run in item.runs"
                :key="run.execution_id"
                :to="executionHref(projectId, run.execution_id)"
                class="rounded-full hover:opacity-80"
                :title="`打开执行 #${run.execution_id}：事件流、每条用例的结果与尝试次数`"
              >
                <Badge :tone="verdictTone(run.verdict)">{{ runBadgeText(run) }}</Badge>
              </RouterLink>
            </div>
          </article>
        </div>
        <EmptyState
          v-else
          class="mt-3"
          title="没有 flaky 用例"
          hint="同一条用例在最近几次执行里翻来覆去通过/失败时会出现在这里"
        />
      </section>
    </div>
  </div>
</template>
