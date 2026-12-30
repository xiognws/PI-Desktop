<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { RefreshCw } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import { announce } from '@/composables/useAnnounce'
import { toast } from '@/composables/useToast'
import { hostRead } from '@/lib/host'
import { EXECUTION_STATUS, FAILURE_VERDICT, RUN_RESULT, styleOf } from '@/lib/status'
import { failedSteps } from '@/lib/failJump'
import { markFailedBefore, stepsFromEvents, type RunStepEvent } from '@/lib/executionSteps'
import {
  canFileDefect,
  defectIdOf,
  isFailureStatus,
  verdictKind,
  type ExecutionVerdict,
} from '@/lib/verdictRules'
import {
  CHANGE_LABEL,
  changeFilterLabel,
  changedCount,
  compareExecutions,
  compareFailureLine,
  compareReportMarkdown,
  compareReportName,
  compareSummary,
  filterByChange,
  filterCompareRows,
  isPassingResult,
  parseChangeFilter,
  type CaseResult,
  type ChangeFilter,
} from '@/lib/executionCompare'

type ExecutionRow = {
  id?: number
  status?: string
  verdict?: ExecutionVerdict
  started_at?: string
  finished_at?: string
  passed?: number
  failed?: number
}

const route = useRoute()
const router = useRouter()
const projectId = route.params.projectId as string
const beforeId = computed(() => String(route.query.a ?? ''))
const afterId = computed(() => String(route.query.b ?? ''))

const beforeCases = ref<CaseResult[]>([])
const afterCases = ref<CaseResult[]>([])
const beforeExecution = ref<ExecutionRow | null>(null)
const afterExecution = ref<ExecutionRow | null>(null)
const error = ref('')
const loading = ref(false)

const rows = computed(() => compareExecutions(beforeCases.value, afterCases.value))
const summary = computed(() => compareSummary(rows.value))
const failureLine = computed(() => compareFailureLine(summary.value))

// 「只看有变化」存在 URL 里（?changed=1）：刷新、返回、把链接发给别人时口径不丢。
const onlyChanged = computed(() => String(route.query.changed ?? '') === '1')
const changedRows = computed(() => changedCount(rows.value))
// 读数卡也是筛子（?change=regressed）：点一类只留那一类，与「只看有变化」不能同时生效。
const changeFilter = computed<ChangeFilter | ''>(() => parseChangeFilter(route.query.change))
const visibleRows = computed(() =>
  filterCompareRows(filterByChange(rows.value, changeFilter.value), onlyChanged.value),
)

function toggleChanged() {
  const query = { ...route.query }
  if (onlyChanged.value) delete query.changed
  else query.changed = '1'
  void router.replace({ query })
}

function applyChangeFilter(kind: ChangeFilter) {
  const query = { ...route.query }
  if (changeFilter.value === kind) delete query.change
  else {
    query.change = kind
    // 单类筛选比「只看有变化」更细，选它时把那个粗开关收掉，免得叠出 0 行。
    delete query.changed
  }
  void router.replace({ query })
}

const beforeVerdict = computed<ExecutionVerdict>(() => beforeExecution.value?.verdict ?? null)
const afterVerdict = computed<ExecutionVerdict>(() => afterExecution.value?.verdict ?? null)
// 后一次停在哪一步：事件流与执行详情页共用 stepsFromEvents，失败口径共用 failedSteps；
// 再给每步标上「前一次是否也停在这」（stepId 相同即同一动作）。
const beforeEvents = ref<RunStepEvent[]>([])
const afterEvents = ref<RunStepEvent[]>([])
const afterFailedSteps = computed(() => {
  const beforeFailedIds = new Set(
    failedSteps(stepsFromEvents(beforeEvents.value)).map((step) => step.id),
  )
  return markFailedBefore(failedSteps(stepsFromEvents(afterEvents.value)), beforeFailedIds)
})
const sharedFailedSteps = computed(() => afterFailedSteps.value.filter((step) => step.failedBefore).length)
const beforeVerdictStyle = computed(() => styleOf(FAILURE_VERDICT, verdictKind(beforeVerdict.value)))
const afterVerdictStyle = computed(() => styleOf(FAILURE_VERDICT, verdictKind(afterVerdict.value)))
const verdictStamp = computed(() => {
  const raw = String(afterVerdict.value?.updated_at ?? afterVerdict.value?.created_at ?? '')
  return raw ? raw.replace('T', ' ') : ''
})

// 后一次红了（或者已经有人给它下过结论）才需要这张卡片；两次都绿没什么可解释的。
const showTriageCard = computed(
  () => isFailureStatus(afterExecution.value?.status) || verdictKind(afterVerdict.value) !== '',
)

async function loadOne(executionId: string): Promise<CaseResult[]> {
  const host = hostRead<{ cases?: CaseResult[] }>('autotest.executions.cases', {
    projectId,
    executionId: Number(executionId),
  })
  if (host) {
    const payload = await host
    return payload?.cases ?? []
  }
  const response = await fetch(`/api/projects/${projectId}/executions/${executionId}/cases`)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
  return payload?.cases ?? []
}

async function load() {
  if (!beforeId.value || !afterId.value) {
    error.value = '先在执行列表里勾两次执行，再点「对比这两次」'
    return
  }
  loading.value = true
  error.value = ''
  try {
    const [left, right, leftMeta, rightMeta] = await Promise.all([
      loadOne(beforeId.value),
      loadOne(afterId.value),
      loadOneMeta(beforeId.value),
      loadOneMeta(afterId.value),
    ])
    beforeCases.value = left
    afterCases.value = right
    beforeExecution.value = leftMeta.execution
    afterExecution.value = rightMeta.execution
    beforeEvents.value = leftMeta.events
    afterEvents.value = rightMeta.events
    syncDraft()
  } catch (problem) {
    error.value = `读不到这两次执行的用例结果：${(problem as Error).message}`
  } finally {
    loading.value = false
  }
}

/** 后一次那行的状态与归因：对比页要能就地给这次失败下结论，就得先读到它。 */
async function loadOneMeta(
  executionId: string,
): Promise<{ execution: ExecutionRow | null; events: RunStepEvent[] }> {
  const host = hostRead<{ execution?: ExecutionRow; events?: RunStepEvent[] }>(
    'autotest.executions.get',
    {
      projectId,
      executionId: Number(executionId),
    },
  )
  if (host) {
    const payload = await host
    return { execution: payload?.execution ?? null, events: payload?.events ?? [] }
  }
  const response = await fetch(`/api/projects/${projectId}/executions/${executionId}`)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
  return { execution: payload?.execution ?? null, events: payload?.events ?? [] }
}

// ---- 给后一次失败下结论（写仍走引擎路由，与详情页同一套） ---------------------
const verdictKinds = Object.keys(FAILURE_VERDICT)
const draftKind = ref('')
const draftNote = ref('')
// 表单是从哪一份归因填出来的：刷新回来的同一条不覆盖正在输入的草稿。
let draftFrom = ''
const savingVerdict = ref(false)
const clearingVerdict = ref(false)
const filingDefect = ref(false)

function syncDraft() {
  const signature = `${verdictKind(afterVerdict.value)}|${String(afterVerdict.value?.note ?? '')}`
  if (signature === draftFrom) return
  draftFrom = signature
  draftKind.value = verdictKind(afterVerdict.value)
  draftNote.value = String(afterVerdict.value?.note ?? '')
}

async function putVerdict(kind: string, note: string) {
  const response = await fetch(`/api/projects/${projectId}/executions/${afterId.value}/verdict`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, note }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
  return payload?.verdict ?? null
}

async function saveVerdict() {
  if (!draftKind.value || savingVerdict.value) return
  savingVerdict.value = true
  try {
    const saved = await putVerdict(draftKind.value, draftNote.value)
    if (afterExecution.value) afterExecution.value = { ...afterExecution.value, verdict: saved }
    draftFrom = ''
    syncDraft()
    const word = styleOf(FAILURE_VERDICT, draftKind.value).label
    toast.success(`已把这次记为「${word}」`)
    announce(`失败归因已保存：${word}`)
  } catch (problem) {
    error.value = `归因没保存上：${(problem as Error).message}`
  } finally {
    savingVerdict.value = false
  }
}

async function clearVerdict() {
  if (clearingVerdict.value) return
  clearingVerdict.value = true
  try {
    const saved = await putVerdict('', '')
    if (afterExecution.value) afterExecution.value = { ...afterExecution.value, verdict: saved }
    draftFrom = ''
    syncDraft()
    toast.success('已撤销失败归因')
    announce('已撤销失败归因')
  } catch (problem) {
    error.value = `撤销归因失败：${(problem as Error).message}`
  } finally {
    clearingVerdict.value = false
  }
}

const defectId = computed(() => defectIdOf(afterVerdict.value))
const canFileDefectNow = computed(() => canFileDefect(afterVerdict.value))

async function fileDefect() {
  if (filingDefect.value) return
  filingDefect.value = true
  try {
    const response = await fetch(`/api/projects/${projectId}/executions/${afterId.value}/defect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
    const bugId = String(payload?.bug_id ?? '')
    if (afterExecution.value && bugId) {
      afterExecution.value = {
        ...afterExecution.value,
        verdict: { ...(afterVerdict.value ?? {}), defect_id: bugId },
      }
    }
    toast.success(payload?.created === false ? `这条失败已经记过缺陷单 ${bugId}` : `已记缺陷单 ${bugId}`)
    announce(`已记缺陷单 ${bugId}`)
  } catch (problem) {
    error.value = `缺陷单没记上：${(problem as Error).message}`
  } finally {
    filingDefect.value = false
  }
}

// ---- 对比报告导出（Markdown） ----------------------------------------------
// 报告在页面里直接生成（纯规则 compareReportMarkdown），不依赖服务端：
// 桌面壳与引擎自托管页拿到的是同一份字节。
const exporting = ref(false)

function exportMarkdown() {
  if (exporting.value || !rows.value.length) return
  exporting.value = true
  try {
    const afterKind = verdictKind(afterVerdict.value)
    const text = compareReportMarkdown({
      beforeId: beforeId.value,
      afterId: afterId.value,
      rows: rows.value,
      summary: summary.value,
      failedSteps: afterFailedSteps.value,
      verdict: {
        label: afterKind ? styleOf(FAILURE_VERDICT, afterKind).label : '',
        note: String(afterVerdict.value?.note ?? ''),
      },
    })
    const filename = compareReportName(beforeId.value, afterId.value)
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
    toast.success(`已导出对比报告：${filename}`)
    announce(`对比报告已导出：${filename}`)
  } catch (problem) {
    error.value = `对比报告没导出：${(problem as Error).message}`
  } finally {
    exporting.value = false
  }
}

function toneOf(change: keyof typeof CHANGE_LABEL): 'success' | 'danger' | 'warn' | 'neutral' {
  if (change === 'fixed') return 'success'
  if (change === 'regressed' || change === 'still-failing') return 'danger'
  if (change === 'only-before' || change === 'only-after') return 'warn'
  return 'neutral'
}

function resultTone(result: string): 'success' | 'danger' | 'neutral' {
  if (isPassingResult(result)) return 'success'
  if (!result.trim()) return 'neutral'
  return 'danger'
}

onMounted(load)
watch([beforeId, afterId], () => {
  draftFrom = ''
  void load()
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1100px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div class="min-w-0">
          <router-link
            :to="`/project/${projectId}/executions`"
            class="text-meta text-muted hover:text-fg"
          >← 执行列表</router-link>
          <h1 class="mt-1 text-[20px] font-medium text-fg">执行对比</h1>
          <p class="mt-1 flex flex-wrap items-center gap-2 text-meta text-muted">
            <router-link
              :to="`/project/${projectId}/executions/${beforeId}`"
              class="num text-muted hover:text-accent"
              :title="`看执行 #${beforeId}`"
            >前一次 #{{ beforeId || '—' }}</router-link>
            <Badge
              v-if="beforeExecution?.status"
              :tone="styleOf(EXECUTION_STATUS, beforeExecution.status).tone"
            >{{ styleOf(EXECUTION_STATUS, beforeExecution.status).label }}</Badge>
            <Badge
              v-if="verdictKind(beforeVerdict)"
              :tone="beforeVerdictStyle.tone"
              :title="`前一次的失败归因：${beforeVerdictStyle.label}`"
            >{{ beforeVerdictStyle.label }}</Badge>
            <span aria-hidden="true">→</span>
            <router-link
              :to="`/project/${projectId}/executions/${afterId}`"
              class="num text-muted hover:text-accent"
              :title="`看执行 #${afterId}`"
            >后一次 #{{ afterId || '—' }}</router-link>
            <Badge
              v-if="afterExecution?.status"
              :tone="styleOf(EXECUTION_STATUS, afterExecution.status).tone"
            >{{ styleOf(EXECUTION_STATUS, afterExecution.status).label }}</Badge>
            <Badge
              v-if="verdictKind(afterVerdict)"
              :tone="afterVerdictStyle.tone"
              :title="`后一次的失败归因：${afterVerdictStyle.label}`"
            >{{ afterVerdictStyle.label }}</Badge>
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
            data-compare-export
            :disabled="loading || !rows.length || exporting"
            :title="exporting ? '正在导出…' : !rows.length ? '这两次执行都没有用例结果，没有可导出的对比' : '把对比读数与逐条对照表导出成 Markdown（贴缺陷单 / 周报用）'"
            @click="exportMarkdown"
          >{{ exporting ? '导出中…' : '导出 Markdown' }}</button>
          <button
            class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
            :disabled="loading"
            :title="loading ? '正在读取…' : '重新读两次执行的用例结果'"
            @click="load"
          >
            <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" /> 刷新
          </button>
        </div>
      </header>

      <p
        v-if="error"
        role="alert"
        class="mt-4 rounded-[8px] border border-danger-line bg-danger-soft px-4 py-2 text-meta text-danger"
      >{{ error }}</p>

      <div v-else class="mt-5 grid grid-cols-2 divide-line rounded-[12px] border border-line bg-surface md:grid-cols-4 md:divide-x">
        <button
          type="button"
          class="px-5 py-4 text-left hover:bg-surface-2"
          :class="changeFilter === 'fixed' ? 'bg-success-soft' : ''"
          data-change-filter="fixed"
          :aria-pressed="changeFilter === 'fixed'"
          :title="changeFilter === 'fixed' ? '取消筛选：看全部' : '只列「转绿」的用例'"
          @click="applyChangeFilter('fixed')"
        >
          <p class="text-meta text-muted">转绿</p>
          <p class="num mt-1 text-[24px] leading-7 text-success">{{ summary.fixed }}</p>
        </button>
        <button
          type="button"
          class="px-5 py-4 text-left hover:bg-surface-2"
          :class="changeFilter === 'regressed' ? 'bg-danger-soft' : ''"
          data-change-filter="regressed"
          :aria-pressed="changeFilter === 'regressed'"
          :title="changeFilter === 'regressed' ? '取消筛选：看全部' : '只列「新增失败」的用例'"
          @click="applyChangeFilter('regressed')"
        >
          <p class="text-meta text-muted">新增失败</p>
          <p class="num mt-1 text-[24px] leading-7" :class="summary.regressed ? 'text-danger' : 'text-fg'">{{ summary.regressed }}</p>
        </button>
        <button
          type="button"
          class="px-5 py-4 text-left hover:bg-surface-2"
          :class="changeFilter === 'still-failing' ? 'bg-danger-soft' : ''"
          data-change-filter="still-failing"
          :aria-pressed="changeFilter === 'still-failing'"
          :title="changeFilter === 'still-failing' ? '取消筛选：看全部' : '只列「仍然失败」的用例'"
          @click="applyChangeFilter('still-failing')"
        >
          <p class="text-meta text-muted">仍然失败</p>
          <p class="num mt-1 text-[24px] leading-7" :class="summary.stillFailing ? 'text-danger' : 'text-fg'">{{ summary.stillFailing }}</p>
        </button>
        <button
          type="button"
          class="px-5 py-4 text-left hover:bg-surface-2"
          :class="changeFilter === 'both' ? 'bg-surface-3' : ''"
          data-change-filter="both"
          :aria-pressed="changeFilter === 'both'"
          :title="changeFilter === 'both' ? '取消筛选：看全部' : '只列两次都有的用例（不是只出现在一次里）'"
          @click="applyChangeFilter('both')"
        >
          <p class="text-meta text-muted">两次都有</p>
          <p class="num mt-1 text-[24px] leading-7 text-fg">{{ rows.length - summary.onlyBefore - summary.onlyAfter }}</p>
        </button>
      </div>

      <div class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface" data-compare-table>
        <div class="flex items-center justify-between gap-3 border-b border-line px-5 py-2">
          <span class="num text-meta text-muted-2">
            共 {{ rows.length }} 条用例<template v-if="changeFilter">，只看「{{ changeFilterLabel(changeFilter) }}」{{ visibleRows.length }} 条</template><template v-else-if="onlyChanged">，只看有变化 {{ visibleRows.length }} 条</template>
          </span>
          <button
            v-if="changeFilter"
            type="button"
            class="h-7 rounded-[4px] bg-accent-soft px-2 text-meta text-accent"
            data-change-clear
            :title="`把「${changeFilterLabel(changeFilter)}」这个筛选去掉，回到全部 ${rows.length} 条`"
            @click="applyChangeFilter(changeFilter)"
          >清除筛选（{{ changeFilterLabel(changeFilter) }}）</button>
          <button
            v-else
            type="button"
            class="h-7 rounded-[4px] px-2 text-meta"
            :class="onlyChanged ? 'bg-accent-soft text-accent' : 'text-muted hover:text-fg'"
            :aria-pressed="onlyChanged"
            :title="onlyChanged ? '把两次结果一样的行放回来' : '把两次结果一样的行收起来（仍然通过、仍然失败不算变化）'"
            @click="toggleChanged"
          >{{ onlyChanged ? `看全部 ${rows.length} 条` : `只看有变化（${changedRows}）` }}</button>
        </div>
        <table class="w-full border-collapse text-left text-meta">
          <thead>
            <tr class="border-b border-line text-muted-2">
              <th class="px-5 py-2.5 font-normal">用例</th>
              <th class="px-5 py-2.5 font-normal">前一次</th>
              <th class="px-5 py-2.5 font-normal">后一次</th>
              <th class="px-5 py-2.5 text-right font-normal">变化</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleRows" :key="row.case_id" class="border-b border-line-soft last:border-b-0">
              <td class="mono px-5 py-2.5">
                <router-link
                  :to="`/project/${projectId}/cases?case=${row.case_id}`"
                  class="text-fg hover:text-accent hover:underline"
                  :title="`打开用例 ${row.case_id} 的详情`"
                >{{ row.case_id }}</router-link>
              </td>
              <td class="px-5 py-2.5">
                <Badge v-if="row.before" :tone="resultTone(row.before)">{{ row.before }}</Badge>
                <span v-else class="text-muted-2">—</span>
              </td>
              <td class="px-5 py-2.5">
                <Badge v-if="row.after" :tone="resultTone(row.after)">{{ row.after }}</Badge>
                <span v-else class="text-muted-2">—</span>
              </td>
              <td class="px-5 py-2.5 text-right">
                <Badge :tone="toneOf(row.change)">{{ CHANGE_LABEL[row.change] }}</Badge>
              </td>
            </tr>
          </tbody>
        </table>
        <p
          v-if="!loading && rows.length && !visibleRows.length"
          class="px-5 py-6 text-meta text-muted"
          data-compare-no-change
        ><template v-if="changeFilter">这两次执行里没有「{{ changeFilterLabel(changeFilter) }}」的用例。</template><template v-else>这两次执行的结果逐条一样，没有变化。</template></p>
        <EmptyState
          v-if="!loading && !rows.length"
          class="m-5"
          title="这两次执行都没有用例结果"
          hint="对比看的是用例级结果，空执行无从比对"
        >
          <template #action>
            <router-link
              :to="`/project/${projectId}/executions`"
              class="text-meta text-accent hover:underline"
            >去执行列表重新选两次</router-link>
          </template>
        </EmptyState>
      </div>

      <!-- 后一次停在哪一步：对比页自己说清楚，不必再点进详情页翻步骤 -->
      <section
        v-if="afterFailedSteps.length"
        class="mt-5 rounded-[12px] border border-line bg-surface px-5 py-4"
        data-compare-failed-steps
      >
        <h2 class="text-body font-medium text-fg">后一次失败的步骤</h2>
        <p class="mt-1 text-meta text-muted">
          不用点进详情也知道停在哪一步；步骤口径与执行详情页一致。<template v-if="sharedFailedSteps">其中 {{ sharedFailedSteps }} 步前一次也失败。</template>
        </p>
        <ul class="mt-3 space-y-2">
          <li
            v-for="step in afterFailedSteps"
            :key="step.id"
            class="rounded-[8px] border border-line-soft px-3 py-2"
            :data-step-failed-before="step.failedBefore ? 'true' : 'false'"
          >
            <div class="flex flex-wrap items-center gap-2 text-meta">
              <span class="mono text-fg">{{ step.label }}</span>
              <Badge :tone="styleOf(RUN_RESULT, step.status).tone">{{ styleOf(RUN_RESULT, step.status).label }}</Badge>
              <Badge
                v-if="step.failedBefore"
                tone="warn"
                title="前一次执行也是这同一步失败：不是这次重跑才带出来的"
              >上次也失败</Badge>
              <span v-else class="text-meta text-muted-2">上次没失败</span>
              <span v-if="step.durationMs != null" class="num text-muted-2">{{ Math.round(step.durationMs) }} ms</span>
            </div>
            <p v-if="step.detail" class="mono mt-1 whitespace-pre-wrap text-meta text-danger">{{ step.detail }}</p>
          </li>
        </ul>
      </section>

      <!-- 对比看完了，下一步就是给「后一次」的失败下个结论；不写下来，下回同样的红还得再猜一遍 -->
      <section
        v-if="showTriageCard"
        class="mt-5 rounded-[12px] border border-line bg-surface px-5 py-4"
        data-compare-triage
      >
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="text-body font-medium text-fg">这次失败是什么原因</h2>
          <span
            class="text-meta text-muted-2"
            :title="verdictStamp ? `归因记录时间 ${verdictStamp}` : '还没有人给这次失败下过结论'"
          >{{ verdictKind(afterVerdict) ? `已归因${verdictStamp ? ` · ${verdictStamp}` : ''}` : '还未归因' }}</span>
        </div>
        <p class="mt-1 text-meta text-muted">
          <template v-if="failureLine">后一次 #{{ afterId }} {{ failureLine }}。</template>
          <template v-else>后一次 #{{ afterId }} 没跑绿。</template>
          记下原因，下次看到同样的红不必重新判断。
        </p>
        <fieldset class="mt-3">
          <legend class="sr-only">这次失败属于哪一类</legend>
          <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
            <label
              v-for="kind in verdictKinds"
              :key="kind"
              class="inline-flex cursor-pointer items-center gap-1.5 text-meta"
              :class="draftKind === kind ? 'text-fg' : 'text-muted'"
            >
              <input v-model="draftKind" type="radio" name="compare-verdict" class="h-3.5 w-3.5" :value="kind" />
              {{ styleOf(FAILURE_VERDICT, kind).label }}
            </label>
          </div>
        </fieldset>
        <textarea
          v-model="draftNote"
          rows="2"
          maxlength="500"
          aria-label="归因备注"
          placeholder="为什么这么判？一句话就够（可选，最多 500 字）"
          class="mt-3 w-full rounded-[8px] border border-line-strong bg-surface px-3 py-2 text-meta text-fg placeholder:text-muted-2"
        ></textarea>
        <div class="mt-2 flex items-center gap-2">
          <button
            type="button"
            class="h-8 rounded-[8px] bg-accent-solid px-3 text-meta text-white hover:bg-accent disabled:opacity-50"
            :disabled="!draftKind || savingVerdict"
            :title="savingVerdict ? '正在保存归因…' : !draftKind ? '先选一项：这次失败属于哪一类' : '保存这次失败的归因'"
            @click="saveVerdict"
          >{{ savingVerdict ? '保存中…' : '保存归因' }}</button>
          <button
            v-if="verdictKind(afterVerdict)"
            type="button"
            class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-50"
            :disabled="clearingVerdict"
            :title="clearingVerdict ? '正在撤销…' : '把已记录的归因删掉，回到未归因'"
            @click="clearVerdict"
          >{{ clearingVerdict ? '撤销中…' : '撤销归因' }}</button>
        </div>
        <div
          v-if="canFileDefectNow || defectId"
          class="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3 text-meta"
          data-defect-link
        >
          <template v-if="defectId">
            <span class="text-muted">缺陷单</span>
            <router-link
              :to="`/project/${projectId}/bugs`"
              class="num text-fg underline decoration-dotted hover:text-accent"
              :title="`去缺陷页看 ${defectId}`"
            >{{ defectId }} →</router-link>
          </template>
          <button
            v-else
            type="button"
            class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-50"
            :disabled="filingDefect"
            :title="filingDefect ? '正在记缺陷单…' : '按这次失败开一张缺陷单（同一条用例再次失败会并进同一张）'"
            @click="fileDefect"
          >{{ filingDefect ? '记录中…' : '记为缺陷单' }}</button>
        </div>
      </section>
    </div>
  </div>
</template>
