<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { RefreshCw, ChevronDown, ChevronRight } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import DataTable from '@/components/DataTable.vue'
import TableDisplayOptions from '@/components/TableDisplayOptions.vue'
import type { DataColumn } from '@/components/dataTable'
import { announce } from '@/composables/useAnnounce'
import { useTablePrefs } from '@/composables/useTablePrefs'
import { useListQuery } from '@/composables/useListQuery'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostRead, hostWrite, hostWriteOr } from '@/lib/host'
import { RUN_STATUS, RUN_STEP_STATUS, styleOf } from '@/lib/status'
import { batchOutcomeSummary } from '@/lib/batchOutcome'
import { toast } from '@/composables/useToast'

const route = useRoute()
const projectId = route.params.projectId as string

type Run = {
  id: string
  module?: string
  requirement_ref?: string
  stage?: string
  status: string
  created_at?: string
  updated_at?: string
}
type Step = {
  id: number
  seq: number
  tool: string
  stage?: string
  status: string
  summary?: string
  error_code?: string
  started_at?: string
  ended_at?: string
}
type Pending = { id: string; prompt?: string; options?: string[]; stage?: string; created_at?: string }
type RunDetail = Run & { steps?: Step[]; pending?: Pending[] }

const runs = ref<Run[]>([])
const expandedId = ref('')
const detail = ref<RunDetail | null>(null)
const loading = ref(false)
const message = useFeedbackRef('success')
const report = ref<{ name: string; markdown: string } | null>(null)

// 状态筛选写进 URL（?status=running），和 ?run= 深链互不干扰。
const FILTERS: Array<{ key: string; label: string }> = [
  { key: '', label: '全部' },
  { key: 'running', label: '进行中' },
  { key: 'waiting_human', label: '待审批' },
  { key: 'done', label: '已完成' },
  { key: 'failed', label: '失败' },
]
const listQuery = useListQuery({ status: '' })
const statusFilter = computed({
  get: () => (FILTERS.some((item) => item.key === listQuery.value.status) ? listQuery.value.status : ''),
  set: (value: string) => {
    listQuery.value.status = value
  },
})

// 状态词与配色统一走 lib/status.ts，本页不再自己维护一份（见该文件头注释）。
function statusStyle(status?: string) {
  return styleOf(RUN_STATUS, status)
}
function stepStyle(status?: string) {
  return styleOf(RUN_STEP_STATUS, status)
}
// 执行早已结束、但还没生成报告：状态仍是 running，需要明确告诉用户下一步是「生成报告」。
function needsReport(run: Run) {
  return run.status === 'running' && run.stage === 'executed'
}

function shortTime(value?: string) {
  return value ? value.replace('T', ' ').slice(5, 16) : ''
}

// ---- 排序 ------------------------------------------------------------------
const sortKey = ref<'id' | 'created_at'>('created_at')
const sortDir = ref<'asc' | 'desc'>('desc')
function toggleSort(key: string) {
  const next = key as 'id' | 'created_at'
  if (sortKey.value === next) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortKey.value = next
    sortDir.value = 'desc'
  }
}
const sortedRuns = computed(() => {
  const list = runs.value.filter((run) => !statusFilter.value || run.status === statusFilter.value)
  const direction = sortDir.value === 'asc' ? 1 : -1
  list.sort((a, b) => {
    const left = String((a as Record<string, unknown>)[sortKey.value] ?? '')
    const right = String((b as Record<string, unknown>)[sortKey.value] ?? '')
    return left.localeCompare(right) * direction
  })
  return list
})

const columns: DataColumn[] = [
  { key: 'select', label: '选择', width: '44px' },
  { key: 'id', label: '运行', width: '220px', sortable: true },
  { key: 'status', label: '状态', width: '170px' },
  { key: 'module', label: '模块', width: '110px' },
  { key: 'stage', label: '当前阶段', sortable: false },
  { key: 'created_at', label: '开始', width: '120px', align: 'right', sortable: true },
  { key: 'actions', label: '操作', width: '260px', align: 'right' },
]

const {
  hidden: tableHidden,
  density: tableDensity,
  visibleColumns: tableColumns,
  toggleColumn,
  setDensity,
} = useTablePrefs('runs', columns)

async function loadRuns() {
  loading.value = true
  try {
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page.
    const hostRuns = hostRead<any>('autotest.runs.list', { projectId, limit: 50 })
    const body = hostRuns
      ? await hostRuns
      : await (await fetch(`/api/projects/${projectId}/workflow/runs?limit=50`)).json()
    runs.value = body?.data?.runs || []
    // 从缺陷页/侧栏跳过来时带 ?run=wf-xxx，直接展开那一条
    const wanted = typeof route.query.run === 'string' ? route.query.run : ''
    if (wanted && runs.value.some(r => r.id === wanted)) await toggle(wanted)
  } catch {
    message.value = '加载运行记录失败'
  } finally {
    loading.value = false
  }
}

async function toggle(id: string) {
  if (expandedId.value === id) {
    expandedId.value = ''
    detail.value = null
    return
  }
  expandedId.value = id
  report.value = null
  try {
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page.
    const hostRun = hostRead<any>('autotest.runs.get', { projectId, runId: id })
    const body = hostRun
      ? await hostRun
      : await (await fetch(`/api/projects/${projectId}/workflow/runs/${id}`)).json()
    detail.value = body?.data || null
  } catch {
    detail.value = null
    message.value = '加载运行详情失败'
  }
}

async function decide(decisionId: string, answer: string) {
  if (!expandedId.value) return
  try {
    const runId = expandedId.value
    await hostWriteOr(
      'autotest.pending.decide',
      { projectId, runId, decisionId, answer },
      async () => {
        const res = await fetch(
          `/api/projects/${projectId}/workflow/runs/${runId}/pending/${decisionId}/decide`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer }),
          },
        )
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
        return body
      },
    )
    message.value = `已记录确认：${answer}`
    announce(`已记录确认：${answer}`)
    const keep = expandedId.value
    expandedId.value = ''
    await loadRuns()
    await toggle(keep)
  } catch (e: any) {
    message.value = e?.message || '审批失败'
    announce('审批失败')
  }
}

async function openReport(id: string) {
  try {
    const hostReport = hostRead<any>('autotest.runs.reportContent', { projectId, runId: id })
    let body: any
    if (hostReport) {
      body = await hostReport
    } else {
      const res = await fetch(`/api/projects/${projectId}/workflow/runs/${id}/report-content`)
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    report.value = { name: body?.data?.name || '报告', markdown: body?.data?.markdown || '' }
  } catch (e: any) {
    message.value = `${id} 还没有报告：${e?.message || ''}`
  }
}

// ---- 执行与报告：把「跑起来」和「出报告」两件事搬到界面上 ----------------
// 后端这两个动作本来就存在（/workflow/runs/{id}/execute、/report），但界面上
// 一直没有入口，等于只能靠 Agent 会话触发。工具返回摘要 + 句柄，这里只显示
// 摘要并刷新时间线；大对象（用例、缺陷）去各自的页面看。

const busyAction = ref('')

/** 投递一个运行里的脚本去执行；返回后端给的摘要，失败往上抛。 */
async function executeRunCore(runId: string): Promise<string> {
  const body = await hostWriteOr<any>(
    'autotest.runs.execute',
    // script_ids 留空 = 投递这个 run 已落库的全部脚本；timeout 给足 120s
    { projectId, runId, body: { script_ids: null, timeout_s: 120 } },
    async () => {
      const res = await fetch(`/api/projects/${projectId}/workflow/runs/${runId}/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // script_ids 留空 = 投递这个 run 已落库的全部脚本；timeout 给足 120s
        body: JSON.stringify({ script_ids: null, timeout_s: 120 }),
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok || payload?.ok === false) {
        throw new Error(payload?.summary || payload?.detail || `HTTP ${res.status}`)
      }
      return payload
    },
  )
  return body?.summary || '已投递执行，进度见「执行」页'
}

/** 为一个运行生成报告；返回摘要，失败往上抛。 */
async function generateReportCore(runId: string): Promise<string> {
  // Host-first, like `refreshDetail` below: the shell answers `/api/...` with
  // 410 on purpose, so over `/api` this button could never report anything.
  const hostReport = hostWrite<any>('autotest.runs.report', { projectId, runId, body: {} })
  let body: any
  if (hostReport) {
    body = await hostReport
  } else {
    const res = await fetch(`/api/projects/${projectId}/workflow/runs/${runId}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body?.summary || body?.detail || `HTTP ${res.status}`)
  }
  if (body?.ok === false) {
    throw new Error(body?.summary || body?.detail || '生成报告失败')
  }
  return body?.summary || '报告已生成'
}

async function refreshDetail(id: string) {
  if (!id || expandedId.value !== id) return
  try {
    const hostRun = hostRead<any>('autotest.runs.get', { projectId, runId: id })
    const body = hostRun
      ? await hostRun
      : await (await fetch(`/api/projects/${projectId}/workflow/runs/${id}`)).json()
    detail.value = body?.data || null
  } catch {
    // 轮询失败不打断界面，下一次再试。
  }
}

async function startExecution(runId: string) {
  busyAction.value = `execute:${runId}`
  try {
    const text = await executeRunCore(runId)
    message.value = text
    announce(text)
    await refreshDetail(runId)
    await loadRuns()
  } catch (e: any) {
    message.value = `投递执行失败：${e?.message || ''}`
    announce('投递执行失败')
  } finally {
    busyAction.value = ''
  }
}

async function generateReport(runId: string) {
  busyAction.value = `report:${runId}`
  try {
    const text = await generateReportCore(runId)
    message.value = text
    announce(text)
    await refreshDetail(runId)
    await openReport(runId)
  } catch (e: any) {
    message.value = `生成报告失败：${e?.message || ''}`
    announce('生成报告失败')
  } finally {
    busyAction.value = ''
  }
}

// ---- 多选与批量动作 --------------------------------------------------------
// 运行记录不是可重放单元（一次运行是七步产物），所以这里没有「重跑」：批量做的是
// 逐条投递「执行用例」或「生成报告」，串行跑、逐条记失败，最后给一句汇总。
// 运行页没有分页（一次取 50 条），所以「全选」就是当前列表的全部可见行。
const selectedIds = ref<string[]>([])
const batchBusy = ref(false)

function toggleSelect(id: string) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((item) => item !== id)
    : [...selectedIds.value, id]
}

const allSelected = computed(
  () => sortedRuns.value.length > 0 && sortedRuns.value.every((run) => selectedIds.value.includes(run.id)),
)
const someSelected = computed(() => selectedIds.value.length > 0 && !allSelected.value)

function toggleSelectAll() {
  if (allSelected.value) {
    selectedIds.value = []
    return
  }
  selectedIds.value = sortedRuns.value.map((run) => run.id)
}

async function runBatch(kind: 'execute' | 'report') {
  const picked = sortedRuns.value.filter((run) => selectedIds.value.includes(run.id))
  if (!picked.length || batchBusy.value) return
  batchBusy.value = true
  let failed = 0
  try {
    for (const run of picked) {
      busyAction.value = `${kind}:${run.id}`
      try {
        if (kind === 'execute') await executeRunCore(run.id)
        else await generateReportCore(run.id)
      } catch (problem) {
        failed += 1
        console.error(`批量${kind} ${run.id} 失败`, problem)
      } finally {
        busyAction.value = ''
      }
    }
    await loadRuns()
    if (expandedId.value) await refreshDetail(expandedId.value)
    const summary = batchOutcomeSummary(kind, picked.length, failed)
    if (summary.ok) toast.success(summary.text)
    else toast.error(summary.text)
    announce(summary.text)
    selectedIds.value = []
  } finally {
    batchBusy.value = false
  }
}

// 展开的运行还在进行中时每 5s 拉一次详情：执行投递后阶段/步骤会变化，
// 不轮询就得手点刷新才知道跑到哪一步。
let pollTimer: ReturnType<typeof setInterval> | null = null
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
}
function syncPolling() {
  stopPolling()
  const status = detail.value?.status
  if (!expandedId.value) return
  if (status !== 'running' && status !== 'waiting_human') return
  pollTimer = setInterval(() => void refreshDetail(expandedId.value), 5000)
}
watch([expandedId, () => detail.value?.status], syncPolling)
// 换筛选就丢掉已勾的运行：筛选后被藏起来的行不该被批量动作带走。
watch(statusFilter, () => {
  selectedIds.value = []
})
onBeforeUnmount(stopPolling)

onMounted(loadRuns)
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1280px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">运行记录</h1>
          <p class="mt-1 text-body text-muted">流水线每跑一步都会留下一条运行记录，展开能看到每一步调了什么、结果是什么。</p>
        </div>
        <button
          type="button"
          class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
          :disabled="loading"
          :title="loading ? '正在加载运行记录' : '重新加载运行记录'"
          @click="loadRuns"
        >
          <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" aria-hidden="true" /> 刷新
        </button>
      </header>

      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <span class="num text-body text-fg">{{ runs.length }}<span class="text-muted"> 次运行</span></span>
        <div class="flex items-center gap-1" role="group" aria-label="按状态筛选">
          <button
            v-for="item in FILTERS"
            :key="item.key || 'all'"
            type="button"
            class="h-7 rounded-[8px] px-2 text-meta transition-colors"
            :class="statusFilter === item.key ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            :aria-pressed="statusFilter === item.key"
            @click="statusFilter = item.key"
          >{{ item.label }}</button>
        </div>
        <TableDisplayOptions
          class="ml-auto"
          :columns="columns"
          :hidden="tableHidden"
          :density="tableDensity"
          @toggle-column="toggleColumn"
          @set-density="setDensity"
        />
      </div>

      <!-- 批量条：和执行/脚本/用例页同一套样式，只有选中时才出现 -->
      <div
        v-if="selectedIds.length > 0"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="mono text-meta text-accent">已选 {{ selectedIds.length }} 个</span>
        <button
          type="button"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '正在逐条投递，等这一批跑完' : '给选中的运行逐个投递执行（各自生成新的执行记录）'"
          @click="runBatch('execute')"
        >{{ batchBusy ? '批量处理中…' : '批量执行用例' }}</button>
        <button
          type="button"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '正在逐条投递，等这一批跑完' : '给选中的运行逐个生成报告'"
          @click="runBatch('report')"
        >批量生成报告</button>
        <button
          type="button"
          class="ml-auto text-meta text-muted hover:text-fg disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '这一批跑完再清' : '取消勾选，不做任何动作'"
          @click="selectedIds = []"
        >清空选择</button>
      </div>

      <div class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <DataTable
          :columns="tableColumns"
          :rows="sortedRuns"
          :density="tableDensity"
          row-key="id"
          caption="运行记录"
          :sort-key="sortKey"
          :sort-dir="sortDir"
          :tone="(row: Run) => statusStyle(row.status).tone"
          @sort="toggleSort"
        >
          <template #head-select>
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              aria-label="选择本页的运行记录"
              :checked="allSelected"
              :indeterminate="someSelected"
              :disabled="!sortedRuns.length"
              :title="sortedRuns.length ? '选择列表里全部运行' : '还没有可选的运行'"
              @change="toggleSelectAll"
            />
          </template>

          <template #cell-select="{ row }">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :aria-label="`选择运行 ${row.id}`"
              :checked="selectedIds.includes(row.id)"
              :title="`勾选运行 ${row.id}（用于批量动作）`"
              @click.stop
              @change="toggleSelect(row.id)"
            />
          </template>

          <template #cell-id="{ row }">
            <span class="flex items-center gap-2">
              <button
                type="button"
                class="flex items-center gap-2 rounded-[4px] px-1 py-0.5 text-left hover:bg-surface-3"
                :aria-expanded="expandedId === row.id"
                :aria-label="`${expandedId === row.id ? '收起' : '展开'}运行 ${row.id} 的步骤`"
                @click="toggle(row.id)"
              >
                <ChevronDown v-if="expandedId === row.id" class="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                <ChevronRight v-else class="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                <span class="mono text-body text-fg">{{ row.id }}</span>
              </button>
            </span>
          </template>

          <template #cell-status="{ row }">
            <span class="flex flex-wrap items-center gap-1">
              <Badge :tone="statusStyle(row.status).tone">{{ statusStyle(row.status).label || '—' }}</Badge>
              <Badge v-if="needsReport(row)" tone="warn">已执行 · 待出报告</Badge>
            </span>
          </template>
          <template #cell-module="{ row }">
            <span class="text-meta text-muted">{{ row.module || '未标模块' }}</span>
          </template>
          <template #cell-stage="{ row }">
            <span class="block truncate text-meta text-muted-2">
              当前阶段 {{ row.stage || '—' }}<template v-if="row.requirement_ref"> · 资料 {{ row.requirement_ref }}</template>
            </span>
          </template>
          <template #cell-created_at="{ row }">
            <span class="num text-meta text-muted-2">{{ shortTime(row.created_at) }}</span>
          </template>
          <template #cell-actions="{ row }">
            <span class="flex items-center justify-end gap-3 text-meta" @click.stop>
              <button type="button" class="text-muted hover:text-fg" @click="toggle(row.id)">
                {{ expandedId === row.id ? '收起' : '步骤' }}
              </button>
              <button type="button" class="text-muted hover:text-fg" @click="openReport(row.id)">报告</button>
              <button
                type="button"
                class="text-muted hover:text-fg disabled:opacity-40"
                :disabled="busyAction === `execute:${row.id}`"
                :title="busyAction === `execute:${row.id}` ? '正在投递执行' : '投递这个运行的用例去执行'"
                @click="startExecution(row.id)"
              >{{ busyAction === `execute:${row.id}` ? '投递中…' : '执行用例' }}</button>
              <button
                type="button"
                class="text-muted hover:text-fg disabled:opacity-40"
                :disabled="busyAction === `report:${row.id}`"
                :title="busyAction === `report:${row.id}` ? '正在生成报告' : '为这个运行生成报告'"
                @click="generateReport(row.id)"
              >{{ busyAction === `report:${row.id}` ? '生成中…' : '生成报告' }}</button>
            </span>
          </template>

          <template #sub-row="{ row }">
            <tr v-if="expandedId === row.id" class="border-b border-line-soft bg-surface-2">
              <td :colspan="tableColumns.length" class="px-4 py-4">
                <div
                  v-for="item in detail?.pending || []"
                  :key="item.id"
                  class="mb-3 rounded-[8px] border border-warn-line bg-warn-soft px-4 py-3"
                >
                  <p class="text-meta font-medium text-warn">待审批 · {{ item.stage || '' }}</p>
                  <p class="mt-1 whitespace-pre-wrap text-body text-fg">{{ item.prompt || '是否继续？' }}</p>
                  <div class="mt-2 flex items-center gap-2">
                    <button
                      v-for="opt in (item.options && item.options.length ? item.options : ['approve', 'reject'])"
                      :key="opt"
                      type="button"
                      class="h-8 rounded-[8px] px-3 text-meta"
                      :class="opt === 'reject'
                        ? 'border border-line-strong text-fg hover:border-danger hover:text-danger'
                        : 'bg-accent-solid text-white hover:bg-accent'"
                      @click="decide(item.id, opt)"
                    >{{ opt === 'approve' ? '通过' : opt === 'reject' ? '驳回' : opt }}</button>
                  </div>
                </div>

                <div class="overflow-hidden rounded-[8px] border border-line bg-surface">
                  <table v-if="(detail?.steps || []).length" class="w-full text-left">
                    <caption class="sr-only">这个运行的步骤</caption>
                    <thead>
                      <tr class="border-b border-line text-meta text-muted-2">
                        <th scope="col" class="px-3 py-1.5 font-normal">#</th>
                        <th scope="col" class="px-3 py-1.5 font-normal">工具</th>
                        <th scope="col" class="px-3 py-1.5 font-normal">状态</th>
                        <th scope="col" class="px-3 py-1.5 font-normal">摘要</th>
                        <th scope="col" class="px-3 py-1.5 text-right font-normal">开始</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="step in detail?.steps || []" :key="step.id" class="border-b border-line-soft last:border-b-0">
                        <td class="num px-3 py-2 text-meta text-muted-2">{{ step.seq }}</td>
                        <td class="mono max-w-[150px] truncate px-3 py-2 text-meta text-fg">{{ step.tool }}</td>
                        <td class="px-3 py-2"><Badge :tone="stepStyle(step.status).tone">{{ stepStyle(step.status).label }}</Badge></td>
                        <td class="max-w-[420px] truncate px-3 py-2 text-meta text-muted">{{ step.summary || '' }}</td>
                        <td class="num px-3 py-2 text-right text-meta text-muted-2">{{ shortTime(step.started_at) }}</td>
                      </tr>
                    </tbody>
                  </table>
                  <p v-else class="px-3 py-6 text-center text-meta text-muted-2">还没有步骤</p>
                </div>
              </td>
            </tr>
          </template>
        </DataTable>

        <EmptyState
          v-if="!runs.length"
          class="m-5"
          title="还没有运行记录"
          hint="到「流水线」跑第一步，或用 Agent 触发一条工作流"
        >
          <template #action>
            <router-link
              :to="`/project/${projectId}/pipeline`"
              class="inline-flex h-8 items-center rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
            >去流水线第 ① 步</router-link>
          </template>
        </EmptyState>
      </div>
    </div>

    <!-- 报告弹层 -->
    <div v-if="report" class="fixed inset-0 z-40 flex items-center justify-center bg-black/30" @click.self="report = null">
      <div class="flex max-h-[80vh] w-[760px] flex-col overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex h-11 items-center justify-between border-b border-line px-4">
          <span class="text-body font-medium text-fg">{{ report.name }}</span>
          <button type="button" class="text-meta text-muted hover:text-fg" @click="report = null">关闭</button>
        </div>
        <pre class="flex-1 overflow-auto px-4 py-3 text-meta leading-relaxed whitespace-pre-wrap text-fg">{{ report.markdown }}</pre>
      </div>
    </div>
  </div>
</template>
