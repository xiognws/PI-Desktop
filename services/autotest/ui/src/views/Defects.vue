<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { RefreshCw } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import DataTable from '@/components/DataTable.vue'
import TableDisplayOptions from '@/components/TableDisplayOptions.vue'
import type { DataColumn } from '@/components/dataTable'
import { useTablePrefs } from '@/composables/useTablePrefs'
import { useListQuery } from '@/composables/useListQuery'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostRead, hostWriteOr } from '@/lib/host'
import { executionIdOfBug, isExecutionBug } from '@/lib/bugOrigin'
import { BUG_SEVERITY, BUG_STATUS, labelOf, styleOf } from '@/lib/status'

const route = useRoute()
const router = useRouter()
const projectId = route.params.projectId as string

type BugItem = {
  id: string
  run_id?: string
  last_run_id?: string
  script_name?: string
  case_id?: string
  title?: string
  severity?: string
  status: string
  error_type?: string
  summary?: string
  repro?: string
  occurrences?: number
  created_at?: string
  last_seen_at?: string
}

const STATUS_TABS = [
  { key: '', label: '全部' },
  { key: 'open', label: '待修' },
  { key: 'fixed', label: '已修' },
  { key: 'verified', label: '已验证' },
  { key: 'wontfix', label: '忽略' },
]
const bugs = ref<BugItem[]>([])
// 状态筛选写进 URL（?status=open）：刷新、后退、把链接发给同事都能还原。
const listQuery = useListQuery({ status: '' })
const filter = computed({
  get: () => (STATUS_TABS.some((tab) => tab.key === listQuery.value.status) ? listQuery.value.status : ''),
  set: (value: string) => {
    listQuery.value.status = value
  },
})
const expanded = ref<string>('')
const loading = ref(false)
const message = useFeedbackRef('success')

function shortTime(value?: string) {
  return value ? value.replace('T', ' ').slice(5, 16) : ''
}
function reproText(repro?: string) {
  if (!repro) return ''
  return /^\d+$/.test(repro.trim()) ? `执行 #${repro}` : repro
}
function statusTone(status: string) {
  return styleOf(BUG_STATUS, status)
}
function severityTone(severity?: string) {
  return styleOf(BUG_SEVERITY, severity || 'minor')
}
function severityLabel(severity?: string) {
  return labelOf(BUG_SEVERITY, severity, '一般')
}

const columns: DataColumn[] = [
  { key: 'select', label: '选择', width: '44px' },
  { key: 'title', label: '缺陷' },
  { key: 'severity', label: '严重度', width: '96px' },
  { key: 'status', label: '状态', width: '104px' },
  { key: 'last_seen_at', label: '最近', width: '112px', align: 'right' },
  { key: 'actions', label: '操作', width: '300px', align: 'right' },
]

const {
  hidden: tableHidden,
  density: tableDensity,
  visibleColumns: tableColumns,
  toggleColumn,
  setDensity,
} = useTablePrefs('defects', columns)

const counts = computed(() => ({
  total: bugs.value.length,
  open: bugs.value.filter(b => b.status === 'open').length,
  fixed: bugs.value.filter(b => b.status === 'fixed').length,
  verified: bugs.value.filter(b => b.status === 'verified').length,
}))

async function loadBugs() {
  loading.value = true
  try {
    const qs = new URLSearchParams()
    if (filter.value) qs.set('status', filter.value)
    qs.set('limit', '200')
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page. Status mutations below stay on the engine.
    const hostBugs = hostRead<any>('autotest.bugs.list', {
      projectId,
      ...(filter.value ? { status: filter.value } : {}),
      limit: 200,
    })
    const body = hostBugs
      ? await hostBugs
      : await (await fetch(`/api/projects/${projectId}/workflow/bugs?${qs.toString()}`)).json()
    bugs.value = body?.data?.bugs || []
  } catch {
    message.value = '加载缺陷单失败'
  } finally {
    loading.value = false
  }
}

function setFilter(key: string) {
  filter.value = key
}

// 筛选项变了就重新向接口要（缺陷状态是服务端过滤）
watch(filter, () => {
  void loadBugs()
})

async function setStatus(bug: BugItem, status: string) {
  try {
    await hostWriteOr(
      'autotest.bugs.update',
      { projectId, bugId: bug.id, status },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/workflow/bugs/${bug.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status }),
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
      },
    )
    message.value = `已把 ${bug.id} 标记为「${labelOf(BUG_STATUS, status)}」`
    await loadBugs()
  } catch (e: any) {
    message.value = e?.message || '更新状态失败'
  }
}

// 多选批量流转：手上一堆「已修」要一起验证时，一张一张点太慢。
const selected = ref<string[]>([])
const batchBusy = ref(false)

const allSelected = computed(
  () => bugs.value.length > 0 && bugs.value.every(b => selected.value.includes(b.id)),
)

function toggleSelect(id: string) {
  const idx = selected.value.indexOf(id)
  if (idx > -1) selected.value.splice(idx, 1)
  else selected.value.push(id)
}

function toggleSelectAll() {
  selected.value = allSelected.value ? [] : bugs.value.map(b => b.id)
}

// 批量只给「目标状态」四个选项：具体能不能改由后端逐条校验，前端不猜每张单的历史。
const BATCH_TARGETS = [
  { key: 'fixed', label: '标记已修' },
  { key: 'verified', label: '验证通过' },
  { key: 'wontfix', label: '忽略' },
  { key: 'open', label: '重开' },
]

async function batchSetStatus(status: string) {
  if (!selected.value.length) return
  batchBusy.value = true
  try {
    const payload = { ids: [...selected.value], status }
    const body = await hostWriteOr<any>(
      'autotest.bugs.updateStatus',
      { projectId, status, ids: payload.ids },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/workflow/bugs/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const parsed = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(parsed?.detail || `HTTP ${res.status}`)
        return parsed
      },
    )
    const data = body?.data || {}
    message.value = body?.summary
      || `已更新 ${(data.updated || []).length} 张，失败 ${(data.failed || []).length} 张`
    selected.value = []
    await loadBugs()
  } catch (e: any) {
    message.value = e?.message || '批量更新失败'
  } finally {
    batchBusy.value = false
  }
}

function actionsFor(status: string) {
  if (status === 'open') {
    return [
      { key: 'fixed', label: '标记已修' },
      { key: 'wontfix', label: '忽略' },
    ]
  }
  if (status === 'fixed') {
    return [
      { key: 'verified', label: '验证通过' },
      { key: 'open', label: '重开' },
    ]
  }
  return [{ key: 'open', label: '重开' }]
}

function jumpToRun(runId?: string) {
  if (!runId) return
  router.push({ path: `/project/${projectId}/runs`, query: { run: runId } })
}

onMounted(loadBugs)
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1100px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">缺陷</h1>
          <p class="mt-1 text-body text-muted">失败用例自动归并成缺陷单，复发的记次数，修完在这里验证关闭。</p>
        </div>
        <button
          class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
          :disabled="loading"
          @click="loadBugs"
        :title="loading ? '处理中，请稍候' : undefined">
          <RefreshCw class="h-4 w-4" :class="loading ? 'animate-spin' : ''" /> 刷新
        </button>
      </header>

      <div class="mt-5 grid grid-cols-2 divide-line rounded-[12px] border border-line bg-surface md:grid-cols-4 md:divide-x">
        <div class="px-5 py-4">
          <p class="text-meta text-muted">当前列表</p>
          <p class="num mt-1 text-[24px] leading-7 text-fg">{{ counts.total }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="text-meta text-muted">待修</p>
          <p class="num mt-1 text-[24px] leading-7" :class="counts.open ? 'text-danger' : 'text-fg'">{{ counts.open }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="text-meta text-muted">已修待验证</p>
          <p class="num mt-1 text-[24px] leading-7" :class="counts.fixed ? 'text-warn' : 'text-fg'">{{ counts.fixed }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="text-meta text-muted">已验证</p>
          <p class="num mt-1 text-[24px] leading-7 text-success">{{ counts.verified }}</p>
        </div>
      </div>

      <!-- 筛选：安静的分段按钮，不抢主操作 -->
      <div class="mt-4 flex flex-wrap items-center gap-1">
        <button
          v-for="tab in STATUS_TABS"
          :key="tab.key"
          class="h-8 rounded-[8px] px-2 text-meta transition-colors"
          :class="filter === tab.key ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
          @click="setFilter(tab.key)"
        >{{ tab.label }}</button>
        <TableDisplayOptions
          class="ml-auto"
          :columns="columns"
          :hidden="tableHidden"
          :density="tableDensity"
          @toggle-column="toggleColumn"
          @set-density="setDensity"
        />
      </div>

      <!-- 批量条：只有选中才出现 -->
      <div
        v-if="selected.length"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="num text-meta text-accent">已选 {{ selected.length }} 张</span>
        <button
          v-for="target in BATCH_TARGETS"
          :key="target.key"
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          @click="batchSetStatus(target.key)"
        :title="batchBusy ? '处理中，请稍候' : undefined">{{ target.label }}</button>
        <button class="text-meta text-muted hover:text-fg" :disabled="batchBusy" @click="selected = []":title="batchBusy ? '处理中，请稍候' : undefined">取消选择</button>
      </div>

      <div class="mt-4 overflow-hidden rounded-[12px] border border-line bg-surface">
        <DataTable
          :columns="tableColumns"
          :rows="bugs"
          row-key="id"
          caption="缺陷单"
          :density="tableDensity"
          :tone="(row: BugItem) => statusTone(row.status).tone"
        >
          <template #head-select>
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              aria-label="全选本页缺陷"
              :checked="allSelected"
              :disabled="!bugs.length"
              :title="bugs.length ? '选择本页全部缺陷' : '本页没有可按的缺陷'"
              @change="toggleSelectAll()"
            />
          </template>

          <template #cell-select="{ row }">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :aria-label="`选择缺陷 ${row.title || row.id}`"
              :checked="selected.includes(row.id)"
              @change="toggleSelect(row.id)"
            />
          </template>

          <template #cell-title="{ row }">
            <div class="min-w-0">
              <p class="min-w-0 truncate text-body text-fg" :title="row.title || row.id">{{ row.title || row.id }}</p>
              <p class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted-2">
                <span class="mono">{{ row.id }}</span>
                <span v-if="row.script_name">脚本 {{ row.script_name }}</span>
                <span v-if="row.error_type">类型 {{ row.error_type }}</span>
                <router-link
                  v-if="isExecutionBug(row)"
                  :to="`/project/${projectId}/executions/${executionIdOfBug(row)}`"
                  class="mono text-muted hover:text-fg hover:underline"
                  :title="`跳到执行 #${executionIdOfBug(row)} 的事件流`"
                  data-bug-execution-link
                >执行 #{{ executionIdOfBug(row) }} →</router-link>
                <button
                  v-else-if="row.last_run_id"
                  type="button"
                  class="mono text-muted hover:text-fg"
                  :title="`跳到运行 ${row.last_run_id}`"
                  @click="jumpToRun(row.last_run_id)"
                >{{ row.last_run_id }}</button>
                <span v-if="row.occurrences && row.occurrences > 1" class="num text-warn">复发 {{ row.occurrences }}</span>
              </p>
            </div>
          </template>

          <template #cell-severity="{ row }">
            <Badge :tone="severityTone(row.severity).tone">{{ severityLabel(row.severity) }}</Badge>
          </template>

          <template #cell-status="{ row }">
            <Badge :tone="statusTone(row.status).tone">{{ statusTone(row.status).label }}</Badge>
          </template>

          <template #cell-last_seen_at="{ row }">
            <span class="num text-meta text-muted-2">{{ shortTime(row.last_seen_at || row.created_at) }}</span>
          </template>

          <template #cell-actions="{ row }">
            <span class="flex items-center justify-end gap-3 text-meta">
              <button
                v-for="act in actionsFor(row.status)"
                :key="act.key"
                type="button"
                class="text-muted hover:text-fg"
                :title="`标记为「${labelOf(BUG_STATUS, act.key)}」`"
                @click="setStatus(row, act.key)"
              >{{ act.label }}</button>
              <button
                type="button"
                class="text-muted hover:text-fg"
                :aria-expanded="expanded === row.id"
                :title="expanded === row.id ? '收起这条的摘要与复现' : '展开摘要与复现'"
                @click="expanded = expanded === row.id ? '' : row.id"
              >{{ expanded === row.id ? '收起' : '详情' }}</button>
            </span>
          </template>

          <template #sub-row="{ row }">
            <tr v-if="expanded === row.id" class="border-b border-line-soft bg-surface-2">
              <td :colspan="tableColumns.length" class="space-y-1 px-6 py-3 text-meta text-muted">
                <p v-if="row.summary"><span class="text-muted-2">摘要：</span>{{ row.summary }}</p>
                <p v-if="row.repro">
                  <span class="text-muted-2">复现：</span>
                  <router-link
                    v-if="executionIdOfBug(row)"
                    :to="`/project/${projectId}/executions/${executionIdOfBug(row)}`"
                    class="text-muted hover:text-fg hover:underline"
                    :title="`跳到执行 #${executionIdOfBug(row)}`"
                  >{{ reproText(row.repro) }}</router-link>
                  <span v-else>{{ reproText(row.repro) }}</span>
                </p>
                <p class="num">
                  <span class="text-muted-2">首次：</span>{{ shortTime(row.created_at) }}
                  <span class="ml-3 text-muted-2">最近：</span>{{ shortTime(row.last_seen_at) }}
                </p>
              </td>
            </tr>
          </template>
        </DataTable>

        <EmptyState
          v-if="!bugs.length"
          class="m-5"
          title="当前筛选下没有缺陷"
          hint="执行出现失败时，用例会自动归并成缺陷单"
        >
          <template #action>
            <button
              v-if="filter"
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="setFilter('')"
            >看全部缺陷</button>
            <router-link
              v-else
              :to="`/project/${projectId}/executions`"
              class="inline-flex h-8 items-center rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
            >看执行记录</router-link>
          </template>
        </EmptyState>
      </div>
    </div>
  </div>
</template>
