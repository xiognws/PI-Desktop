<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { RefreshCw, RotateCcw } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import DataTable from '@/components/DataTable.vue'
import TableDisplayOptions from '@/components/TableDisplayOptions.vue'
import type { DataColumn } from '@/components/dataTable'
import { announce } from '@/composables/useAnnounce'
import { useListQuery } from '@/composables/useListQuery'
import { useSavedViews } from '@/composables/useSavedViews'
import { useTablePrefs } from '@/composables/useTablePrefs'
import SavedViews from '@/components/SavedViews.vue'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { toast } from '@/composables/useToast'
import { hostRead } from '@/lib/host'
import { EXECUTION_STATUS, FAILURE_VERDICT, styleOf } from '@/lib/status'
import { batchRerunSummary, caseIdsOfExecution, newExecutionIds, runCase, verdictWord } from '@/lib/rerun'
import { loadRetryBudget } from '@/lib/retryBudget'
import { compareHref, previousExecutionMap } from '@/lib/executionCompare'
import {
  batchTriageSummary,
  isFailureStatus,
  matchesVerdictFilter,
  unattributedFailures,
  verdictKind,
} from '@/lib/verdictRules'

const route = useRoute()
const router = useRouter()
const projectId = route.params.projectId as string

type Execution = {
  id: number
  plan_id?: string | null
  name: string
  total: number
  passed: number
  failed: number
  // 骨架跳过。后端单独给列；旧记录（0.22.10 之前）没有这个字段，按 0 处理。
  skipped?: number
  running: number
  status: string
  started_at?: string
  finished_at?: string
  executor?: string
  channel?: string
  /** Which attempt of its case this run was (retry ledger; 1 when never retried). */
  attempt?: number
  /** 失败归因（`execution_verdicts`）：有结论是对象，没归因是 null。 */
  verdict?: { kind?: string; note?: string; updated_at?: string } | null
}

const executions = ref<Execution[]>([])
// 勾选的执行号（批量重跑用）；放在这里是因为换筛选/翻页的 watch 要先清它。
const selectedIds = ref<number[]>([])
const loading = ref(false)
const error = useFeedbackRef('error')
// 状态筛选与搜索词写进 URL（?status=failed&q=cmd），刷新/分享/后退都能还原。
const FILTER_DEFAULTS = { status: 'all', q: '', verdict: '' }
const listQuery = useListQuery({ ...FILTER_DEFAULTS })
// 常看的那几组筛选存成视图（localStorage，按项目分键）；点一下套回来。
const {
  views: savedViews,
  activeId: activeSavedView,
  save: saveView,
  applyById: applyView,
  remove: removeView,
} = useSavedViews('executions', projectId, FILTER_DEFAULTS, listQuery)
const filter = computed<'all' | 'running' | 'done' | 'failed'>({
  get: () => listQuery.value.status as 'all' | 'running' | 'done' | 'failed',
  set: (value) => {
    listQuery.value.status = value
  },
})

const FILTERS: Array<{ key: 'all' | 'running' | 'done' | 'failed'; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '执行中' },
  { key: 'done', label: '已完成' },
  { key: 'failed', label: '失败' },
]

// 后端 status 是中文标签（执行中 / 已完成 / 失败 / 已取消），筛选在前端做，
// 免得为一个视图在 API 上加参数。
function matchesFilter(e: Execution) {
  if (filter.value === 'all') return true
  if (filter.value === 'running') return e.status === '执行中' || e.running > 0
  if (filter.value === 'done') return e.status === '已完成'
  return e.status !== '已完成' && e.status !== '执行中'
}

// 按脚本名/执行号搜一下：跑了几十轮之后，翻列表找人肉找不动。
const query = computed<string>({
  get: () => listQuery.value.q,
  set: (value) => {
    listQuery.value.q = value
  },
})

// 归因筛选（?verdict=unattributed|product_bug|…）：和状态筛选一样进 URL，
// 口径在 lib/verdictRules（「未归因」只算失败的那几条）。
const verdictFilter = computed<string>({
  get: () => listQuery.value.verdict,
  set: (value) => {
    listQuery.value.verdict = value
  },
})
const verdictKinds = Object.keys(FAILURE_VERDICT)
const PAGE_SIZE = 20
const page = ref(1)

// 空态里的「清空筛选」：状态回到全部，搜索词与归因一起清掉。
function clearExecFilters() {
  listQuery.value.status = 'all'
  listQuery.value.q = ''
  listQuery.value.verdict = ''
}

function matchesQuery(e: Execution) {
  const needle = query.value.trim().toLowerCase()
  if (!needle) return true
  return e.name.toLowerCase().includes(needle) || String(e.id) === needle
}

const visible = computed(() =>
  executions.value
    .filter(matchesFilter)
    .filter(matchesQuery)
    .filter((e) => matchesVerdictFilter(e, verdictFilter.value)),
)

// 失败里还有几条没人说过为什么 —— 工具条上直接点进「未归因」筛选。
const unattributed = computed(() => unattributedFailures(executions.value))

// 行上的归因徽标：有结论给词典里的那一项，没结论的失败返回 null（页面写「未归因」）。
function verdictBadge(row: Execution) {
  const kind = verdictKind(row.verdict)
  return kind ? styleOf(FAILURE_VERDICT, kind) : null
}

// ---- 排序：点表头循环升/降，aria-sort 跟着走 --------------------------------
type SortKey = 'id' | 'name' | 'status' | 'passed' | 'failed' | 'started_at'
const sortKey = ref<SortKey>('id')
const sortDir = ref<'asc' | 'desc'>('desc')

function toggleSort(key: string) {
  const next = key as SortKey
  if (sortKey.value === next) {
    sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortKey.value = next
    sortDir.value = next === 'name' || next === 'status' ? 'asc' : 'desc'
  }
  page.value = 1
}

const sorted = computed(() => {
  const list = [...visible.value]
  const direction = sortDir.value === 'asc' ? 1 : -1
  list.sort((a, b) => {
    const left = (a as unknown as Record<string, unknown>)[sortKey.value]
    const right = (b as unknown as Record<string, unknown>)[sortKey.value]
    if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction
    return String(left ?? '').localeCompare(String(right ?? ''), 'zh-Hans-CN') * direction
  })
  return list
})

const columns: DataColumn[] = [
  { key: 'select', label: '选择', width: '44px' },
  { key: 'id', label: '执行号', width: '64px', sortable: true },
  { key: 'name', label: '脚本', sortable: true },
  { key: 'status', label: '状态', width: '104px', sortable: true },
  { key: 'total', label: '总数', width: '64px', align: 'right' },
  { key: 'passed', label: '通过', width: '64px', align: 'right', sortable: true },
  { key: 'skipped', label: '跳过', width: '64px', align: 'right' },
  { key: 'failed', label: '失败', width: '64px', align: 'right', sortable: true },
  { key: 'started_at', label: '开始', width: '168px', sortable: true },
  // 失败归因：这条红的是什么造成的（谁也没说过就写「未归因」）
  { key: 'verdict', label: '归因', width: '104px' },
  // 行内重跑：不用点进详情就能再跑一遍；新生成的执行在列表里闪一次
  { key: 'actions', label: '操作', width: '128px' },
]

// 行内「对比」：与详情页头部「对比上一次」同一份口径 —— 后端列表按新 → 旧给，
// 紧挨着这一条之后的那条就是上一次；最早一条没有可比的，就没这枚链接。
// 用未筛选的 executions，不是页面排序/筛选后的 visible。
const previousOf = computed(() => previousExecutionMap(executions.value))

// 显示选项（列显隐 / 行距）按视图记在本机
const {
  hidden: tableHidden,
  density: tableDensity,
  visibleColumns: tableColumns,
  toggleColumn,
  setDensity,
} = useTablePrefs('executions', columns)

const pageCount = computed(() => Math.max(1, Math.ceil(sorted.value.length / PAGE_SIZE)))
// 分页只切前端这一份列表：接口本来就把整项目的历史一次给全，加参数只会让
// 轮询和翻页互相打架。
const paged = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE
  return sorted.value.slice(start, start + PAGE_SIZE)
})
const rangeText = computed(() => {
  if (!sorted.value.length) return '0 条'
  const start = (page.value - 1) * PAGE_SIZE + 1
  return `${start}–${Math.min(start + PAGE_SIZE - 1, sorted.value.length)} / ${sorted.value.length}`
})

// 换筛选或搜索词就回第一页；列表变短（比如轮询后筛选结果变少）也别停在空页。
watch(listQuery, () => {
  page.value = 1
  selectedIds.value = []
}, { deep: true })
watch(pageCount, (count) => { if (page.value > count) page.value = count })
const hasRunning = computed(() => executions.value.some((e) => e.status === '执行中' || e.running > 0))

// 进度条只画"真跑过断言"的比例：跳过的是骨架，算进分子就会让一条从没断言过的
// 用例看着像跑绿了 —— 0.22.10 之前后端把 skip 并进 passed，列表里正是这么显示的。
function percent(e: Execution) {
  const graded = Math.max(0, (e.total ?? 0) - (e.skipped ?? 0))
  if (!graded) return 0
  return Math.min(100, Math.round((e.passed / graded) * 100))
}

function openExecution(id: number) {
  router.push({ name: 'ExecutionDetail', params: { projectId, id } })
}

function statusTone(status: string) {
  return styleOf(EXECUTION_STATUS, status)
}

// ---- 行内重跑 --------------------------------------------------------------
// 复用 lib/rerun：先查这次执行跑了哪条用例，再跑一遍，刷新列表并让新生成的
// 那几行闪一次。同一行在跑时按钮禁用，防重复投递。
const rerunningIds = ref<number[]>([])
const freshIds = ref<number[]>([])
let freshTimer: ReturnType<typeof setTimeout> | null = null

function isRerunning(id: number) {
  return rerunningIds.value.includes(id)
}

function markFresh(ids: number[]) {
  if (!ids.length) return
  freshIds.value = ids
  if (freshTimer) clearTimeout(freshTimer)
  freshTimer = setTimeout(() => {
    freshIds.value = []
  }, 4000)
}

async function rerunRow(row: Execution) {
  if (isRerunning(row.id)) return
  try {
    const { created, word } = await rerunOne(row)
    await afterRerun(created)
    const summary = created.length
      ? `已重跑用例：${word}（新执行 ${created.map((id) => `#${id}`).join(' ')}）`
      : `已重跑用例：${word}`
    toast.success(summary)
    announce(summary)
  } catch (problem) {
    error.value = `重跑失败：${(problem as Error).message}`
  }
}

/** 重跑之后的收尾：刷新列表、让新记录闪一次、必要时拨回能看见它的页。 */
async function afterRerun(created: number[]) {
  await loadExecutions(true)
  // 新记录排在别处（换过排序或不在第一页）时，把视图拨回能看见它的位置
  if (created.length && !paged.value.some((item) => created.includes(item.id))) {
    sortKey.value = 'id'
    sortDir.value = 'desc'
    page.value = 1
  }
  markFresh(created)
}

/** 单条重跑的实现：返回新生成的执行号与判定词；失败往上抛给调用方决定怎么报。 */
async function rerunOne(row: Execution): Promise<{ created: number[]; word: string }> {
  rerunningIds.value = [...rerunningIds.value, row.id]
  try {
    const caseIds = await caseIdsOfExecution(projectId, row.id)
    if (!caseIds.length) throw new Error(`执行 #${row.id} 里没有可重跑的用例（用例可能已被删掉）`)
    let word = '完成'
    const created: number[] = []
    const maxAttempts = loadRetryBudget()
    for (const caseId of caseIds) {
      const body = await runCase(projectId, caseId, { maxAttempts })
      word = verdictWord(body?.status)
      created.push(...newExecutionIds(body))
    }
    return { created, word }
  } finally {
    rerunningIds.value = rerunningIds.value.filter((id) => id !== row.id)
  }
}

// ---- 多选与批量重跑 --------------------------------------------------------
// 一条失败清单挨着重跑是常态（一次回归跑出十几条红的），所以给执行列表补上和
// 脚本页同一套「已选 N 个 → 批量动作」的条子。勾选按当前页算：跨页全选会把看不见
// 的记录也重跑一遍，用户没法核对。
const batchBusy = ref(false)
const pageAllSelected = computed(
  () => paged.value.length > 0 && paged.value.every((e) => selectedIds.value.includes(e.id)),
)
const pageSomeSelected = computed(() => selectedIds.value.length > 0 && !pageAllSelected.value)

function toggleSelect(id: number) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((x) => x !== id)
    : [...selectedIds.value, id]
}

function toggleSelectPage() {
  if (pageAllSelected.value) {
    selectedIds.value = []
    return
  }
  selectedIds.value = paged.value.map((e) => e.id)
}

/** 批量重跑：逐条走和行内「重跑」同一条路（串行，别同时打一堆 case run）。 */
async function rerunSelected() {
  const picked = sorted.value.filter((e) => selectedIds.value.includes(e.id))
  if (!picked.length || batchBusy.value) return
  batchBusy.value = true
  const created: number[] = []
  let failed = 0
  try {
    for (const row of picked) {
      try {
        const result = await rerunOne(row)
        created.push(...result.created)
      } catch (problem) {
        failed += 1
        console.error(`批量重跑 #${row.id} 失败`, problem)
      }
    }
    await afterRerun(created)
    const summary = batchRerunSummary(picked.length, created, failed)
    if (summary.ok) toast.success(summary.text)
    else toast.error(summary.text)
    announce(summary.text)
    selectedIds.value = []
  } finally {
    batchBusy.value = false
  }
}

// ---- 批量归因 --------------------------------------------------------------
// 一次回归跑出十几条红的，不该一条条点开归因。批量只对失败的执行有意义 ——
// 勾进的绿行不归因（归因是「为什么红」的回答），所以候选先按状态筛掉绿的，
// 剩下 0 条时按钮直接说明原因，而不是发一堆没意义的 PUT。
const triageOpen = ref(false)
const triageKind = ref('')
const triageNote = ref('')
const triageBusy = ref(false)
const triageKinds = Object.keys(FAILURE_VERDICT)
const triageCandidates = computed(() =>
  sorted.value.filter((e) => selectedIds.value.includes(e.id) && isFailureStatus(e.status)),
)

async function triageSelected() {
  const picked = triageCandidates.value
  if (!picked.length || !triageKind.value || triageBusy.value) return
  triageBusy.value = true
  let failed = 0
  try {
    for (const row of picked) {
      try {
        const response = await fetch(`/api/projects/${projectId}/executions/${row.id}/verdict`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: triageKind.value, note: triageNote.value }),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
      } catch (problem) {
        failed += 1
        console.error(`批量归因 #${row.id} 失败`, problem)
      }
    }
    await loadExecutions(true)
    const word = styleOf(FAILURE_VERDICT, triageKind.value).label
    const summary = batchTriageSummary(picked.length, failed, word)
    if (summary.ok) {
      toast.success(summary.text)
      selectedIds.value = []
      triageOpen.value = false
    } else {
      toast.error(summary.text)
    }
    announce(summary.text)
  } finally {
    triageBusy.value = false
  }
}

function compareSelected() {
  if (selectedIds.value.length !== 2) return
  const [a, b] = selectedIds.value
  void router.push({
    path: `/project/${projectId}/compare`,
    query: { a: String(a), b: String(b) },
  })
  selectedIds.value = []
}

watch(selectedIds, (ids) => {
  if (!ids.length) triageOpen.value = false
})

async function loadExecutions(quiet = false) {
  if (!quiet) loading.value = true
  try {
    // 这里读的是裸响应（{ executions: [...] }），不是 workflow 那套
    // { ok, data } 包装：executions 路由早于 workflow 化，保持原样。
    // 桌面端走 host（ADR 0413 step B，形状相同）；引擎自托管页 / 走查走原路由。
    const hostExecutions = hostRead<any>('autotest.executions.list', { projectId })
    const data = hostExecutions
      ? await hostExecutions
      : await (await fetch(`/api/projects/${projectId}/executions`)).json()
    executions.value = data.executions || []
    error.value = ''
    if (!quiet) announce(`执行列表已刷新：${executions.value.length} 条`)
  } catch (e) {
    error.value = `加载执行记录失败：${(e as Error).message}`
  } finally {
    loading.value = false
  }
}

// 有执行在跑就 4s 刷一次：投递执行后这一页是唯一能看进度的列表页。
let timer: ReturnType<typeof setInterval> | null = null
function syncPolling() {
  if (timer) clearInterval(timer)
  timer = null
  if (!hasRunning.value) return
  timer = setInterval(() => void loadExecutions(true), 4000)
}
function stopPolling() {
  if (timer) clearInterval(timer)
  timer = null
}

onMounted(async () => {
  await loadExecutions()
  syncPolling()
})
onBeforeUnmount(() => {
  stopPolling()
  if (freshTimer) clearTimeout(freshTimer)
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1200px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">执行</h1>
          <p class="mt-1 text-body text-muted">
            每次执行一条记录，点开看逐条用例的结果与日志。
          </p>
        </div>
        <div class="flex items-center gap-2 pt-1">
          <input
            v-model="query"
            type="search"
            aria-label="搜脚本名或执行号"
            class="h-9 w-56 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg placeholder:text-muted-2"
            placeholder="搜脚本名或执行号"
          />
          <button
            type="button"
            class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
            :disabled="loading"
            :title="loading ? '正在加载执行记录' : '重新加载执行记录'"
            @click="loadExecutions()"
          >
            <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" aria-hidden="true" /> 刷新
          </button>
        </div>
      </header>

      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <span class="mono text-body text-fg">{{ executions.length }}<span class="text-muted"> 次执行</span></span>
        <div class="flex items-center gap-1" role="group" aria-label="按状态筛选">
          <button
            v-for="f in FILTERS"
            :key="f.key"
            type="button"
            class="h-7 rounded-[8px] px-2 text-meta transition-colors"
            :class="filter === f.key ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            :aria-pressed="filter === f.key"
            @click="filter = f.key"
          >{{ f.label }}</button>
        </div>
        <span v-if="hasRunning" class="text-meta text-accent">执行中，自动刷新</span>
        <!-- 未归因的失败：一眼看到还有几条没人说过为什么，点一下只看它们 -->
        <button
          v-if="unattributed"
          type="button"
          class="num text-meta text-warn hover:underline"
          :title="`只看这 ${unattributed} 条还没有归因的失败`"
          @click="verdictFilter = 'unattributed'"
        >未归因 {{ unattributed }}</button>
        <label class="flex items-center gap-1.5 text-meta text-muted">
          <span>归因</span>
          <select
            v-model="verdictFilter"
            aria-label="按失败归因筛选"
            class="h-7 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg"
          >
            <option value="">全部</option>
            <option value="unattributed">未归因</option>
            <option v-for="kind in verdictKinds" :key="kind" :value="kind">
              {{ styleOf(FAILURE_VERDICT, kind).label }}
            </option>
          </select>
        </label>
        <SavedViews
          :views="savedViews"
          :active-id="activeSavedView"
          :save="saveView"
          @apply="applyView"
          @remove="removeView"
        />
        <TableDisplayOptions
          class="ml-auto"
          :columns="columns"
          :hidden="tableHidden"
          :density="tableDensity"
          @toggle-column="toggleColumn"
          @set-density="setDensity"
        />
      </div>

      <!-- 批量条：和用例/脚本页同一套样式，只有选中时才出现 -->
      <div
        v-if="selectedIds.length > 0"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="mono text-meta text-accent">已选 {{ selectedIds.length }} 个</span>
        <button
          type="button"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '正在逐条重跑，等这一批跑完' : '把选中的执行各重跑一遍（生成新的执行记录）'"
          @click="rerunSelected"
        >{{ batchBusy ? '批量重跑中…' : '批量重跑' }}</button>
        <button
          type="button"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy || triageBusy || triageCandidates.length === 0"
          :aria-expanded="triageOpen ? 'true' : 'false'"
          :title="
            triageCandidates.length === 0
              ? '选中的执行里没有失败的 —— 归因回答的是「为什么红」'
              : '把选中的失败一起归到同一类'
          "
          @click="triageOpen = !triageOpen"
        >批量归因</button>
        <button
          v-if="selectedIds.length === 2"
          type="button"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy || triageBusy"
          title="按用例对比这两次执行的结果：转绿、新增失败、仍然失败"
          @click="compareSelected"
        >对比这两次</button>
        <button
          type="button"
          class="ml-auto text-meta text-muted hover:text-fg disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '这一批跑完再清' : '取消勾选，不做任何重跑'"
          @click="selectedIds = []"
        >清空选择</button>
      </div>

      <!-- 批量归因：选一类 + 一句原因，写到每一条选中的失败上 -->
      <div
        v-if="triageOpen && triageCandidates.length > 0"
        class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-line bg-surface px-4 py-2 text-meta"
        data-batch-triage
      >
        <span class="text-muted">这 {{ triageCandidates.length }} 条一起记为</span>
        <label
          v-for="kind in triageKinds"
          :key="kind"
          class="inline-flex cursor-pointer items-center gap-1.5"
          :class="triageKind === kind ? 'text-fg' : 'text-muted'"
        >
          <input
            v-model="triageKind"
            type="radio"
            name="batch-verdict"
            class="h-3.5 w-3.5"
            :value="kind"
          />
          {{ styleOf(FAILURE_VERDICT, kind).label }}
        </label>
        <input
          v-model="triageNote"
          type="text"
          maxlength="500"
          aria-label="批量归因备注"
          placeholder="一句原因（可选，会写到每一条上）"
          class="h-8 w-64 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2"
        />
        <button
          type="button"
          class="h-8 rounded-[8px] bg-accent-solid px-3 text-meta text-white hover:bg-accent disabled:opacity-50"
          :disabled="!triageKind || triageBusy || batchBusy"
          :title="triageBusy ? '正在逐条记…' : !triageKind ? '先选一类' : '把选中的失败都记成这一类'"
          @click="triageSelected"
        >{{ triageBusy ? '归因中…' : '确认归因' }}</button>
        <button
          type="button"
          class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-40"
          :disabled="triageBusy"
          :title="triageBusy ? '这一批记完再关' : '收起，不记任何归因'"
          @click="triageOpen = false"
        >取消</button>
      </div>

      <div class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <DataTable
          :columns="tableColumns"
          :rows="paged"
          :density="tableDensity"
          row-key="id"
          caption="执行记录"
          :sort-key="sortKey"
          :sort-dir="sortDir"
          clickable
          :tone="(row: Execution) => statusTone(row.status).tone"
          :fresh="(row: Execution) => freshIds.includes(row.id)"
          @sort="toggleSort"
          @row-click="(row: Execution) => openExecution(row.id)"
        >
          <template #head-select>
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              aria-label="选择本页的执行记录"
              :checked="pageAllSelected"
              :indeterminate="pageSomeSelected"
              :disabled="!paged.length"
              :title="paged.length ? '选择本页全部执行记录' : '这一页没有可选的执行记录'"
              @change="toggleSelectPage"
            />
          </template>

          <template #cell-select="{ row }">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :aria-label="`选择执行 #${row.id}`"
              :checked="selectedIds.includes(row.id)"
              :title="`勾选执行 #${row.id}（用于批量重跑）`"
              @click.stop
              @change="toggleSelect(row.id)"
            />
          </template>

          <template #cell-id="{ row }">
            <span class="mono text-meta text-muted-2">#{{ row.id }}</span>
            <!-- 重试账本：同一条用例重跑出来的兄弟行靠它区分，不然看起来就是一串重复行 -->
            <span
              v-if="(row.attempt ?? 1) > 1"
              class="ml-1.5 rounded-[4px] bg-warn-soft px-1.5 py-0.5 text-meta text-warn"
              :title="`这是它的第 ${row.attempt} 次尝试（失败自动重试记录的次数）`"
            >第 {{ row.attempt }} 次</span>
          </template>

          <template #cell-name="{ row }">
            <span class="block min-w-0">
              <router-link
                :to="`/project/${projectId}/executions/${row.id}`"
                class="mono block truncate text-body text-fg hover:text-accent"
                @click.stop
              >{{ row.name }}</router-link>
              <span class="mt-0.5 block h-[2px] w-full bg-surface-4">
                <span class="block h-full bg-accent-solid" :style="{ width: `${percent(row)}%` }"></span>
              </span>
            </span>
          </template>

          <template #cell-status="{ row }">
            <Badge :tone="statusTone(row.status).tone">{{ statusTone(row.status).label }}</Badge>
          </template>

          <template #cell-total="{ row }">
            <span class="mono text-body text-fg">{{ row.total }}</span>
          </template>
          <template #cell-passed="{ row }">
            <span class="mono text-body text-success">{{ row.passed }}</span>
          </template>
          <template #cell-skipped="{ row }">
            <span class="mono text-body" :class="row.skipped ? 'text-muted' : 'text-muted-2'">
              {{ row.skipped ?? 0 }}
            </span>
          </template>
          <template #cell-failed="{ row }">
            <span class="mono text-body" :class="row.failed ? 'text-danger' : 'text-muted-2'">
              {{ row.failed }}
            </span>
          </template>
          <template #cell-started_at="{ row }">
            <span class="mono text-meta text-muted-2">{{ row.started_at ?? '—' }}</span>
          </template>

          <template #cell-verdict="{ row }">
            <Badge
              v-if="verdictBadge(row)"
              :tone="verdictBadge(row)?.tone"
              :title="row.verdict?.note || `失败归因：${verdictBadge(row)?.label}`"
            >{{ verdictBadge(row)?.label }}</Badge>
            <span v-else-if="isFailureStatus(row.status)" class="text-meta text-muted-2" title="这次失败还没有归因">未归因</span>
            <span v-else class="text-meta text-muted-2" title="没失败，不需要归因">—</span>
          </template>

          <template #cell-actions="{ row }">
            <span class="inline-flex items-center gap-1.5">
              <router-link
                v-if="previousOf[String(row.id)]"
                :to="compareHref(projectId, previousOf[String(row.id)], String(row.id))"
                class="inline-flex h-7 items-center rounded-[6px] border border-line-strong px-2 text-meta text-muted hover:bg-surface-3 hover:text-fg"
                data-row-compare
                :title="`把这一次和上一次执行 #${previousOf[String(row.id)]} 并排看：哪些用例变了`"
                @click.stop
              >对比</router-link>
              <button
                type="button"
                class="inline-flex h-7 items-center gap-1 rounded-[6px] border border-line-strong px-2 text-meta text-fg hover:bg-surface-3 disabled:opacity-40"
                :disabled="isRerunning(row.id)"
                :title="
                  isRerunning(row.id)
                    ? '正在重跑这次执行里的用例…'
                    : `把执行 #${row.id} 里的用例再跑一遍（生成新的执行记录）`
                "
                @click.stop="rerunRow(row)"
              >
                <RotateCcw
                  class="h-3.5 w-3.5"
                  :class="isRerunning(row.id) ? 'animate-spin' : ''"
                  aria-hidden="true"
                />
                {{ isRerunning(row.id) ? '重跑中' : '重跑' }}
              </button>
            </span>
          </template>
        </DataTable>

        <EmptyState
          v-if="!visible.length"
          class="m-5"
          :title="executions.length ? '当前筛选下没有记录' : '还没有执行过'"
          :hint="executions.length ? '换个筛选或清空搜索词' : '到「流水线」第 ⑥ 步执行，或在「脚本」页单跑一个'"
        >
          <template #action>
            <button
              v-if="executions.length"
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="clearExecFilters"
            >清空筛选</button>
            <router-link
              v-else
              :to="`/project/${projectId}/pipeline`"
              class="inline-flex h-8 items-center rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
            >去流水线第 ⑥ 步</router-link>
          </template>
        </EmptyState>
      </div>

      <div
        v-if="sorted.length > PAGE_SIZE"
        class="mt-3 flex items-center justify-center gap-3 text-meta text-muted"
      >
        <button
          type="button"
          class="h-8 rounded-[8px] border border-line-strong px-2 text-fg disabled:opacity-40"
          :disabled="page <= 1"
          :title="page <= 1 ? '已经是第一页' : '上一页'"
          @click="page--"
        >上一页</button>
        <span class="mono">{{ rangeText }} · {{ page }} / {{ pageCount }}</span>
        <button
          type="button"
          class="h-8 rounded-[8px] border border-line-strong px-2 text-fg disabled:opacity-40"
          :disabled="page >= pageCount"
          :title="page >= pageCount ? '已经是最后一页' : '下一页'"
          @click="page++"
        >下一页</button>
      </div>
    </div>
  </div>
</template>
