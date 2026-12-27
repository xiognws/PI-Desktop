<script setup lang="ts">
import { computed, ref, onMounted, watch, onUnmounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Plus, Star, X } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import { exceptionLabel, exceptionSummary } from '@/lib/exceptionClasses'
import EmptyState from '@/components/EmptyState.vue'
import DataTable from '@/components/DataTable.vue'
import type { DataColumn } from '@/components/dataTable'
import { announce } from '@/composables/useAnnounce'
import { toast } from '@/composables/useToast'
import { useListQuery } from '@/composables/useListQuery'
import { useSavedViews } from '@/composables/useSavedViews'
import { useTablePrefs } from '@/composables/useTablePrefs'
import SavedViews from '@/components/SavedViews.vue'
import TableDisplayOptions from '@/components/TableDisplayOptions.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import { hostRead, hostWriteOr } from '@/lib/host'
import { lastTwoExecutionIds } from '@/lib/executionCompare'
import { unattributedCases, verdictKind } from '@/lib/verdictRules'
import { edgeIndex, neighborIndex } from '@/lib/historyNav'
import { matchesCaseQuery } from '@/lib/caseSearch'
import { CASE_STATUS, FAILURE_VERDICT, REVIEW_STATUS, SCRIPT_STATE, styleOf } from '@/lib/status'
import { runCase as runCaseRequest } from '@/lib/rerun'
import { attemptsUsedOf } from '@/lib/rerun'
import { loadRetryBudget, retryNote, saveRetryBudget } from '@/lib/retryBudget'
import 'jsmind/style/jsmind.css'
import jsMind from 'jsmind'

const route = useRoute()
const projectId = route.params.projectId as string

const viewMode = ref<'list' | 'tree'>('list')
let jm: any = null

const cases = ref<any[]>([])
// 断言覆盖：真断言 / 骨架 / 还没脚本。骨架跑出来也是绿的，所以要单独说清。
const caseStates = ref({ asserted: 0, skeleton: 0, none: 0 })
// 异常覆盖面：按失效模式统计（越界/边界/通信超时…），以及还没覆盖到的类别
const exceptionStats = ref<{ total: number; byClass: Record<string, number> }>({ total: 0, byClass: {} })

// 用例列表工具条上的读数：最近一次是红的、还没归因的用例有几条。看的是全量用例，
// 不跟着筛选走 —— 筛选再怎么变，「还欠着说法」的总数不该变。
const unattributedTotal = computed(() => unattributedCases(cases.value))

// 从后端加载用例
async function loadCases() {
  try {
    // The case list and the script list are host reads in the desktop shell
    // (ADR 0413 step B); the routes stay for the engine-served page.
    const hostCases = hostRead<any>('autotest.cases.list', { projectId })
    const data = hostCases
      ? await hostCases
      : await (await fetch(`/api/projects/${projectId}/cases`)).json()
    cases.value = data.cases
    caseStates.value = {
      asserted: data.asserted_total ?? 0,
      skeleton: data.skeleton_total ?? 0,
      none: data.no_script_total ?? 0,
    }
    exceptionStats.value = {
      total: data.exception_total ?? 0,
      byClass: data.by_exception_class ?? {},
    }
    // 从对比页跳过来时带 ?case=case_xxx，直接打开那条用例的详情（与运行记录页
    // 的 ?run= 同一个套路）。只在本次挂载里认一次，免得后来刷新列表又把抽屉弹开。
    const wanted = typeof route.query.case === 'string' ? route.query.case.trim() : ''
    if (wanted && !queryCaseHandled) {
      queryCaseHandled = true
      const found = cases.value.find((c) => String(c.id) === wanted)
      if (found) await openDetail(found)
      else toast.error(`找不到用例 ${wanted}（可能已被删除）`)
    }
  } catch (e) {
    console.error('加载用例失败', e)
  }
}

let queryCaseHandled = false

onMounted(() => {
  loadCases()
  loadScripts()
  window.addEventListener('keydown', handleKeydown)
})

// 收藏切换
async function toggleFavorite(id: string) {
  const c = cases.value.find(c => c.id === id)
  if (c) {
    c.favorite = !c.favorite
    // 调用后端更新（桌面壳里走 host 写通道，ADR 0413 step D）
    try {
      await hostWriteOr('autotest.cases.update', { projectId, caseId: id, case: c }, async () => {
        await fetch(`/api/projects/${projectId}/cases/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(c),
        })
      })
    } catch (e) {
      console.error('更新收藏失败', e)
    }
  }
}

// 人工改用例：不合适的地方直接改，保存后会盖过设计快照（script-author 读的是这一行）
const editOpen = ref(false)
const editTarget = ref<any>(null)
const editForm = ref({
  name: '',
  precondition: '',
  steps: '',
  expected: '',
  type: '正向',
  priority: '中',
})

function openEdit(c: any) {
  rememberDialogOpener()
  editTarget.value = c
  editForm.value = {
    name: c.name || c.title || '',
    precondition: c.precondition || '',
    steps: typeof c.steps === 'string' ? c.steps : JSON.stringify(c.steps ?? '', null, 2),
    expected: typeof c.expected === 'string' ? c.expected : JSON.stringify(c.expected ?? '', null, 2),
    type: c.type || c.case_type || '正向',
    priority: c.priority || '中',
  }
  editOpen.value = true
}

async function saveEdit() {
  const target = editTarget.value
  if (!target) return
  if (!editForm.value.name.trim()) {
    toast.error('用例名称不能为空')
    return
  }
  try {
    const payload = { ...target, ...editForm.value }
    await hostWriteOr('autotest.cases.update', { projectId, caseId: target.id, case: payload }, async () => {
      const res = await fetch(`/api/projects/${projectId}/cases/${target.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.detail || `保存失败（HTTP ${res.status}）`)
      }
    })
    editOpen.value = false
    await loadCases()
  } catch (e) {
    toast.error(`保存失败：${(e as Error).message}`)
  }
}

// 复制用例
async function copyCase(id: string) {
  const c = cases.value.find(c => c.id === id)
  if (!c) return
  try {
    const payload = {
      name: `${c.name} (副本)`,
      module: c.module || '',
      precondition: c.precondition || '',
      steps: c.steps || '',
      expected: c.expected || '',
      type: c.type || '正向',
      priority: c.priority || '中',
      tags: c.tags || [],
    }
    const created = await hostWriteOr<any>('autotest.cases.create', { projectId, case: payload }, async () => {
      const res = await fetch(`/api/projects/${projectId}/cases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) throw new Error(`${res.status}`)
      return res.json()
    })
    cases.value.unshift(created)
  } catch (e) {
    console.error('复制用例失败', e)
    toast.error('复制失败')
  }
}

// 执行用例：走共享的 lib/rerun.runCase（host 写通道 / /cases/{id}/run 同一份入参），
// 后端跑它关联的脚本并把结果回写到用例状态。以前这个按钮没有后端，用户只能去脚本页逐个跑。
// 「失败重试」次数是这台机器的偏好：> 1 时后端走和计划触发同一条重试循环。
const runningIds = ref<string[]>([])
const retryBudget = ref(loadRetryBudget())

function setRetryBudget(value: string) {
  retryBudget.value = saveRetryBudget(value)
}

async function runCase(id: string) {
  if (runningIds.value.includes(id)) return
  runningIds.value.push(id)
  announce(`正在运行用例 ${id}`)
  try {
    const result = await runCaseRequest(projectId, id, { maxAttempts: retryBudget.value })
    await loadCases()
    const used = attemptsUsedOf(result)
    if (used > 1) {
      const note = `已运行用例 ${id}${retryNote(used)}`
      announce(note)
      toast.success(note)
    }
  } catch (e) {
    console.error('执行用例失败', e)
    toast.error(`运行失败：${(e as Error).message}`)
  } finally {
    runningIds.value = runningIds.value.filter(x => x !== id)
  }
}

async function runSelected() {
  for (const id of [...selectedIds.value]) {
    await runCase(String(id))
  }
  selectedIds.value = []
}

// 删除：先弹应用内确认（复述对象名与数量），确认后再删；不再用原生 confirm。
const pendingDelete = ref<{ ids: string[]; title: string; body: string; confirmLabel: string } | null>(null)

async function removeCases(ids: string[]) {
  let removed = 0
  for (const id of ids) {
    try {
      await hostWriteOr('autotest.cases.delete', { projectId, caseId: id }, async () => {
        const res = await fetch(`/api/projects/${projectId}/cases/${id}`, { method: 'DELETE' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
      })
      cases.value = cases.value.filter((c) => c.id !== String(id))
      removed += 1
    } catch (e) {
      console.error('删除用例失败', e)
    }
  }
  selectedIds.value = selectedIds.value.filter((id) => !ids.includes(String(id)))
  if (removed === ids.length) {
    toast.success(`已删除 ${removed} 条用例`)
    announce(`已删除 ${removed} 条用例`)
  } else {
    toast.error(`删除了 ${removed} 条，${ids.length - removed} 条失败`)
  }
}

function deleteSelected() {
  if (!selectedIds.value.length) return
  const ids = selectedIds.value.map(String)
  pendingDelete.value = {
    ids,
    title: `删除选中的 ${ids.length} 条用例？`,
    body: '删除后用例与它的脚本关联会解除，脚本文件与历史执行记录保留。此操作不可撤销。',
    confirmLabel: `删除 ${ids.length} 条用例`,
  }
}

function deleteCase(id: string) {
  const target = cases.value.find((c) => c.id === id)
  pendingDelete.value = {
    ids: [String(id)],
    title: `删除用例「${target?.name ?? id}」？`,
    body: '删除后这条用例不再出现在列表与计划里，历史执行记录保留。此操作不可撤销。',
    confirmLabel: '删除这条用例',
  }
}

async function confirmDelete() {
  const pending = pendingDelete.value
  pendingDelete.value = null
  if (pending) await removeCases(pending.ids)
}

// 筛选
const filterOpen = ref(false)
const FILTER_DEFAULTS = {
  q: '',
  module: '',
  priority: '',
  status: '',
  type: '',
  // 断言状态：由工具行的三个计数按钮驱动（asserted / skeleton / none），不走下拉框
  script: '',
}
const filters = useListQuery({ ...FILTER_DEFAULTS })
// 常看的那几组筛选（例如「高优先级 + 骨架」）存成视图；和筛选面板同生同灭。
const {
  views: savedViews,
  activeId: activeSavedView,
  save: saveView,
  applyById: applyView,
  remove: removeView,
} = useSavedViews('cases', projectId, FILTER_DEFAULTS, filters)

// 筛选在前端做：/cases 没有查询参数，项目内用例是几百条量级，为一个视图
// 加一套筛选协议不值当。
const visibleCases = computed(() =>
  cases.value.filter((c) => {
    // 文本搜索（名称 / 模块 / 标签 / 用例号，空格分多个词都要命中）：走 lib/caseSearch
    if (!matchesCaseQuery(c, filters.value.q)) return false
    if (filters.value.module && (c.module || '') !== filters.value.module) return false
    if (filters.value.priority && c.priority !== filters.value.priority) return false
    if (filters.value.status && c.status !== filters.value.status) return false
    if (filters.value.type && c.type !== filters.value.type) return false
    if (filters.value.script) {
      // 后端的 script_state 有 asserted / skeleton / missing / none 四种；
      // 界面上只认「真断言 / 骨架 / 无脚本」三档，后两种都算无脚本。
      const state = c.script_state === 'asserted' || c.script_state === 'skeleton' ? c.script_state : 'none'
      if (state !== filters.value.script) return false
    }
    return true
  }),
)
// ---- 排序（点表头）：列定义给 DataTable 用 -------------------------------
type CaseSortKey = 'name' | 'priority' | 'status'
const sortKey = ref<CaseSortKey>('name')
const sortDir = ref<'asc' | 'desc'>('asc')
const PRIORITY_ORDER: Record<string, number> = { 高: 0, 中: 1, 低: 2 }

function toggleSort(key: string) {
  const next = key as CaseSortKey
  if (sortKey.value === next) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortKey.value = next
    sortDir.value = 'asc'
  }
}

const sortedCases = computed(() => {
  const list = [...visibleCases.value]
  const direction = sortDir.value === 'asc' ? 1 : -1
  list.sort((a, b) => {
    if (sortKey.value === 'priority') {
      const left = PRIORITY_ORDER[a.priority] ?? 9
      const right = PRIORITY_ORDER[b.priority] ?? 9
      return (left - right) * direction
    }
    return String(a[sortKey.value] ?? '').localeCompare(String(b[sortKey.value] ?? ''), 'zh-Hans-CN') * direction
  })
  return list
})

const columns: DataColumn[] = [
  { key: 'select', label: '选择', width: '44px' },
  { key: 'favorite', label: '收藏', width: '44px' },
  { key: 'name', label: '用例', sortable: true },
  { key: 'module', label: '模块', width: '120px' },
  { key: 'type', label: '类型', width: '96px' },
  { key: 'tags', label: '标签' },
  { key: 'priority', label: '优先级', width: '72px', sortable: true },
  { key: 'assertion', label: '断言', width: '100px' },
  { key: 'status', label: '状态', width: '96px', sortable: true },
  { key: 'last', label: '最近一次', width: '132px' },
  { key: 'actions', label: '操作', width: '176px', align: 'right' },
]

const {
  hidden: tableHidden,
  density: tableDensity,
  visibleColumns: tableColumns,
  toggleColumn,
  setDensity,
} = useTablePrefs('cases', columns)

const activeFilterCount = computed(() => Object.values(filters.value).filter(Boolean).length)
// 下拉选项来自真实用例，而不是写死的几个模块名
const moduleOptions = computed(() => Array.from(new Set(cases.value.map(c => c.module).filter(Boolean))))
const typeOptions = computed(() => Array.from(new Set(cases.value.map(c => c.type).filter(Boolean))).sort())

function clearFilters() {
  filters.value = { q: '', module: '', priority: '', status: '', type: '', script: '' }
  announce('已清空筛选条件')
}
// 搜索词单独清：不动其它筛选（模块/优先级那些留着手里的组合）。
const searchQuery = computed(() => filters.value.q.trim())
function clearSearch() {
  filters.value.q = ''
  announce('已清空搜索词')
}

// 工具行的三个计数本身就是筛选入口：点一下只看这一档，再点一下取消。
// 断言覆盖度的三档词与配色来自 lib/status.ts（missing 在用例侧也归「无脚本」）。
function scriptStateOf(raw: unknown) {
  const key = raw === 'asserted' || raw === 'skeleton' ? raw : 'none'
  return styleOf(SCRIPT_STATE, key)
}
const SCRIPT_FILTER_LABEL: Record<string, string> = {
  asserted: '真断言',
  skeleton: '骨架',
  none: '无脚本',
}
function toggleScriptFilter(state: 'asserted' | 'skeleton' | 'none') {
  filters.value.script = filters.value.script === state ? '' : state
  announce(
    filters.value.script
      ? `只看${SCRIPT_FILTER_LABEL[state]}用例（${visibleCases.value.length} 条）`
      : '已取消断言状态筛选',
  )
}

function applyFilters() {
  filterOpen.value = false
}

// 批量改优先级：PUT 是整行更新，所以按行把原值带上再覆盖 priority。
const batchBusy = ref(false)

async function setSelectedPriority(priority: string) {
  if (!selectedIds.value.length) return
  batchBusy.value = true
  try {
    for (const id of [...selectedIds.value]) {
      const row = cases.value.find(c => c.id === id)
      if (!row) continue
      await hostWriteOr('autotest.cases.update', { projectId, caseId: id, case: { ...row, priority } }, async () => {
        const res = await fetch(`/api/projects/${projectId}/cases/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...row, priority }),
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
      })
      row.priority = priority
    }
  } catch (e) {
    toast.error(`批量改优先级失败：${(e as Error).message}`)
  } finally {
    batchBusy.value = false
  }
}

// 批量导出选中用例
function exportSelected() {
  if (selectedIds.value.length === 0) {
    toast.info('请先选择要导出的用例')
    return
  }
  const selected = cases.value.filter(c => selectedIds.value.includes(c.id))
  downloadJson(selected, '测试用例导出.json')
}

// 导出全部
function exportAll() {
  if (cases.value.length === 0) {
    toast.info('当前项目还没有用例')
    return
  }
  downloadJson(cases.value, '测试用例全部.json')
}

function downloadJson(payload: unknown, filename: string) {
  const data = JSON.stringify(payload, null, 2)
  const blob = new Blob([data], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// 导入：接受上面导出的 JSON 数组，逐条 POST /cases。
// 同名用例跳过而不是覆盖 —— 导入整批时覆盖会让已有用例内容被静默替换。
const importOpen = ref(false)
const importFile = ref<HTMLInputElement>()
const importing = ref(false)
const importResult = ref('')

async function onImportPick(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  importing.value = true
  importResult.value = ''
  let created = 0
  let skipped = 0
  let failed = 0
  try {
    const rows = JSON.parse(await file.text())
    if (!Array.isArray(rows)) throw new Error('文件内容不是用例数组')
    const existing = new Set(cases.value.map(c => c.name))
    for (const row of rows) {
      const name = String(row?.name ?? row?.title ?? '').trim()
      if (!name) {
        failed += 1
        continue
      }
      if (existing.has(name)) {
        skipped += 1
        continue
      }
      const payload = {
        name,
        module: row.module ?? row.module_id ?? '',
        precondition: row.precondition ?? '',
        steps: row.steps ?? '',
        expected: row.expected ?? '',
        type: row.type ?? row.case_type ?? '正向',
        priority: row.priority ?? '中',
        tags: Array.isArray(row.tags) ? row.tags : [],
      }
      try {
        await hostWriteOr('autotest.cases.create', { projectId, case: payload }, async () => {
          const res = await fetch(`/api/projects/${projectId}/cases`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!res.ok) throw new Error(`${res.status}`)
        })
        created += 1
        existing.add(name)
      } catch {
        failed += 1
      }
    }
    await loadCases()
    importResult.value = `新增 ${created} 条，跳过重名 ${skipped} 条，失败 ${failed} 条`
  } catch (e) {
    importResult.value = `导入失败：${(e as Error).message}`
  } finally {
    importing.value = false
    if (importFile.value) importFile.value.value = ''
  }
}

// 快捷键
function handleKeydown(e: KeyboardEvent) {
  // Esc：先关盖在最上面的对话框（编辑 / 新建），再关用例抽屉；都带焦点还原。
  if (e.key === 'Escape') {
    if (editOpen.value || createDialogOpen.value) {
      e.preventDefault()
      closeDialogs()
      return
    }
    if (drawerOpen.value) {
      e.preventDefault()
      closeDrawer()
      return
    }
  }
  // Ctrl + N 新建用例
  if (e.ctrlKey && e.key === 'n') {
    e.preventDefault()
    openCreateDialog()
  }
  // Ctrl + F 搜索：聚焦用例页的搜索框（`data-case-search`）
  if (e.ctrlKey && e.key === 'f') {
    e.preventDefault()
    document.querySelector<HTMLInputElement>('[data-case-search]')?.focus()
  }
  // Ctrl + / 切换列表/脑图
  if (e.ctrlKey && e.key === '/') {
    e.preventDefault()
    viewMode.value = viewMode.value === 'list' ? 'tree' : 'list'
  }
}

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
})

// 新建用例对话框
const createDialogOpen = ref(false)
const newCase = ref({
  name: '',
  module: '发动机控制',
  type: '正向',
  priority: '中',
  tags: [] as string[],
})

async function createCase() {
  if (!newCase.value.name) {
    toast.error('请输入用例名称')
    return
  }
  try {
    const data = await hostWriteOr<any>('autotest.cases.create', { projectId, case: newCase.value }, async () => {
      const res = await fetch(`/api/projects/${projectId}/cases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newCase.value),
      })
      return res.json()
    })
    cases.value.unshift(data)
    createDialogOpen.value = false
    dialogOpener.value = null
    newCase.value = { name: '', module: '发动机控制', type: '正向', priority: '中', tags: [] }
  } catch (e) {
    console.error('创建用例失败', e)
    toast.error('创建失败')
  }
}

// 批量选择
const selectedIds = ref<number[]>([])

function toggleSelect(id: number) {
  const idx = selectedIds.value.indexOf(id)
  if (idx > -1) {
    selectedIds.value.splice(idx, 1)
  } else {
    selectedIds.value.push(id)
  }
}

// 详情抽屉
const drawerOpen = ref(false)
// 打开抽屉前聚焦的那个元素（列表行里的「详情」按钮等）：关抽屉时把焦点还回去。
const drawerOpener = ref<HTMLElement | null>(null)
function closeDrawer(restoreFocus = true) {
  drawerOpen.value = false
  const opener = drawerOpener.value
  drawerOpener.value = null
  if (restoreFocus && opener && document.contains(opener)) nextTick(() => opener.focus())
}

// 新建 / 编辑对话框同样记下是谁打开的（Esc 关掉后焦点回到「新建用例」或那一行的「编辑」）。
const dialogOpener = ref<HTMLElement | null>(null)
function rememberDialogOpener() {
  dialogOpener.value = document.activeElement as HTMLElement | null
}
function openCreateDialog() {
  rememberDialogOpener()
  createDialogOpen.value = true
}
function closeDialogs() {
  const opener = dialogOpener.value
  dialogOpener.value = null
  editOpen.value = false
  createDialogOpen.value = false
  if (opener && document.contains(opener)) nextTick(() => opener.focus())
}

const BASIS_REASONS: Record<string, string> = {
  no_hit: '知识库里没有提到这个功能点 —— 需要补一份对应资料，否则只能人工写。',
  empty_source: '资料里这一节没有正文（切片只有标题）—— 重新入库或补原文后再生成。',
  no_clause: '命中的条款里没有可判定的内容（既没有阈值，也没有"应/必须"这类约束）。',
}

/** 用例的依据（doc/quote/numbers + grounding 等级）：后端以 JSON 文本存在 evidence 列。 */
const caseEvidence = computed(() => {
  const raw = (selectedCase.value as any)?.evidence
  if (!raw) return null
  if (typeof raw === 'object') return raw as { grounding?: string; evidence?: any }
  try {
    return JSON.parse(raw) as { grounding?: string; evidence?: any }
  } catch {
    return null
  }
})
const selectedCase = ref<any>(null)

// 这条用例的历次执行。`execution_cases` 只记「脚本带 case_id 的执行」，所以空
// 列表不一定代表没跑过 —— 文案要说清楚，否则会被当成数据丢了。
const caseHistory = ref<any[]>([])
const caseHistoryStats = ref<{ total: number; passed: number } | null>(null)
// 抽屉里「对比这两次」：历史新→旧，最近两条就是前一次/后一次；不足两条没有这枚链接。
const caseComparePair = computed(() => lastTwoExecutionIds(caseHistory.value))
// 历史行上的归因徽标：文字/配色走 lib/status 的 FAILURE_VERDICT（与执行列表同一份）。
function historyVerdict(row: any) {
  const kind = verdictKind(row?.verdict)
  return kind ? styleOf(FAILURE_VERDICT, kind) : null
}
// 历史行的错误摘要：换行压成空格，单行截断显示（全文进 title）。
function historyError(row: any) {
  return String(row?.error_message ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}
// 执行历史行之间的 ↑/↓ / Home / End：只移动焦点（不打开、不换页），范围限定在当前
// 列表容器里；Enter 交给按钮本身（原生 click）。
function historyRowsIn(event: KeyboardEvent) {
  const current = event.currentTarget as HTMLElement | null
  const list = current?.closest('[data-history-list]') as HTMLElement | null
  if (!current || !list) return null
  const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('[data-history-row]'))
  if (!rows.length) return null
  return { current, rows, index: rows.indexOf(current as HTMLButtonElement) }
}
function moveHistoryFocus(event: KeyboardEvent, step: number) {
  const ctx = historyRowsIn(event)
  if (!ctx) return
  const next = neighborIndex(ctx.index, ctx.rows.length, step)
  if (next >= 0 && next !== ctx.index) ctx.rows[next]?.focus()
}
function moveHistoryEdge(event: KeyboardEvent, edge: 'first' | 'last') {
  const ctx = historyRowsIn(event)
  if (!ctx) return
  const next = edgeIndex(ctx.rows.length, edge)
  if (next >= 0 && next !== ctx.index) ctx.rows[next]?.focus()
}
const historyLoading = ref(false)

async function loadCaseHistory(caseId: string | number) {
  historyLoading.value = true
  try {
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page.
    const hostHistory = hostRead<any>('autotest.cases.history', {
      projectId,
      caseId: String(caseId),
      limit: 10,
    })
    let data: any
    if (hostHistory) {
      data = await hostHistory
    } else {
      const res = await fetch(`/api/projects/${projectId}/cases/${caseId}/executions?limit=10`)
      if (!res.ok) throw new Error(`${res.status}`)
      data = await res.json()
    }
    caseHistory.value = data.history || []
    caseHistoryStats.value = { total: data.total ?? 0, passed: data.passed ?? 0 }
  } catch (e) {
    caseHistory.value = []
    caseHistoryStats.value = null
    console.error('获取用例执行历史失败', e)
  } finally {
    historyLoading.value = false
  }
}

async function openDetail(c: any) {
  // 记住是谁把抽屉打开的：Esc / 关闭按钮关掉时把焦点还回那一行，键盘用户不会丢位。
  // 抽屉已经开着时换用例（历史行点另一条等）不覆盖，否则「还焦点」会落到抽屉里的按钮上。
  if (!drawerOpen.value) drawerOpener.value = document.activeElement as HTMLElement | null
  // 先显示列表里的基本信息
  selectedCase.value = { ...c }
  drawerOpen.value = true
  caseHistory.value = []
  caseHistoryStats.value = null
  void loadCaseHistory(c.id)

  // 然后从后端获取完整详情（桌面端走 host，ADR 0413 step B；引擎自托管页走原路由）
  try {
    const hostCase = hostRead<any>('autotest.cases.get', { projectId, caseId: String(c.id) })
    const data = hostCase
      ? await hostCase
      : await (await fetch(`/api/projects/${projectId}/cases/${c.id}`)).json()
    selectedCase.value = { ...c, ...data }
  } catch (e) {
    console.error('获取用例详情失败', e)
  }
}

// 行里「最近一次」的归因徽标（与执行列表同一份词表）；没归因就没有徽标。
function lastVerdict(row: any) {
  const kind = String(row?.last_verdict_kind ?? '').trim()
  return kind ? styleOf(FAILURE_VERDICT, kind) : null
}
function lastRunTitle(row: any) {
  const base = `最近一次执行：${row.last_result}`
  const verdict = lastVerdict(row)
  return verdict ? `${base} · 归因：${verdict.label}` : base
}

function resultClass(result: string) {
  if (result === '通过') return 'bg-success-soft text-success'
  if (result === '失败' || result === '错误') return 'bg-danger-soft text-danger'
  if (result === '已跳过') return 'bg-surface-3 text-muted'
  return 'bg-warn-soft text-warn'
}

function openExecution(executionId: number) {
  closeDrawer(false)
  router.push(`/project/${projectId}/executions/${executionId}`)
}

// 后端返回 review_status（snake_case），弹层原来直接读 reviewStatus，undefined
// 时 `reviewStatusMap[undefined].class` 会把整个抽屉渲染打断。
// 现在走共享词典 + Badge：颜色、图标、文字三样一起给（见 lib/status.ts）。
function reviewOf(c: any) {
  const raw = c?.review_status ?? c?.reviewStatus ?? '待评审'
  return styleOf(REVIEW_STATUS, raw)
}

// 步骤/预期在库里是一行一个的文本（工作流生成时把 list 拍平了），老数据可能是
// 数组对象。统一成字符串数组给弹层渲染。
function detailSteps(c: any): string[] {
  const steps = c?.steps
  if (Array.isArray(steps)) {
    return steps.map((s: any) =>
      typeof s === 'string' ? s : `${s.action ?? s.step ?? ''}${s.expected ? ` → 预期：${s.expected}` : ''}`,
    )
  }
  return String(steps || '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
}

// 用例 → 脚本：scripts.case_id 新数据指向用例 id，老数据存的是用例标题，两种都认。
const scripts = ref<any[]>([])
async function loadScripts() {
  try {
    const hostScripts = hostRead<any>('autotest.scripts.list', { projectId })
    const data = hostScripts
      ? await hostScripts
      : await (await fetch(`/api/projects/${projectId}/scripts`)).json()
    scripts.value = data.scripts || []
  } catch {
    scripts.value = []
  }
}

function scriptsForCase(c: any) {
  if (!c) return []
  const id = String(c.id || '')
  const name = String(c.name || c.title || '')
  return scripts.value.filter(s => s.case_id === id || s.case_id === name)
}

const router = useRouter()
function openScript(scriptId: string) {
  router.push(`/project/${projectId}/scripts/${scriptId}/edit`)
}

const typeMap: Record<string, string> = {
  '正向': 'bg-accent-soft text-accent',
  '反向': 'bg-orange-50 text-orange-600',
  '边界': 'bg-purple-50 text-purple-600',
  '异常': 'bg-danger-soft text-danger',
}

// 脑图：用真实用例按 module 分组渲染。
// 旧版是一棵写死的发动机样例树（冷启动/燃油/点火/诊断），和 cases 无关，
// 切到脑图看到的是与当前项目毫无关系的假数据。现在树根是项目，第二层是
// cases 里真实出现过的 module，叶子是用例标题。
function buildMindMap() {
  const byModule = new Map<string, { id: string; topic: string }[]>()
  // 脑图跟列表同一份可见集与同一份顺序：搜索词/筛选在脑图里同样生效（以前用
  // cases.value，搜「命令退出码」列表只剩 1 条、切到脑图还是整棵树），组内叶子也
  // 按列表当前的排序来（点表头「名称」倒序，脑图叶子跟着倒）。
  for (const c of sortedCases.value) {
    const module = (c.module || '').trim() || '未分组'
    if (!byModule.has(module)) byModule.set(module, [])
    byModule.get(module)!.push({ id: String(c.id), topic: c.name || '(未命名用例)' })
  }
  return {
    meta: { name: '测试用例脑图', author: 'Nubo', version: '1.0' },
    format: 'node_tree',
    data: {
      id: 'root',
      topic: `用例 (${visibleCases.value.length})`,
      'background-color': '#8b5cf6',
      'foreground-color': '#ffffff',
      children: [...byModule.entries()].map(([module, leaves]) => ({
        id: `mod-${module}`,
        topic: `${module} (${leaves.length})`,
        children: leaves,
      })),
    },
  }
}

// 脑图重建：容器是 v-if 出来的，切走再切回是新 div；jsMind 实例绑在旧 div 上，
// 所以每次都要新建实例（以前 `if (jm) return` 会让第二次进来一片空白）。防抖 100ms
// 等 DOM 落地，连续敲搜索词时只留最后一次。
let mindTimer: ReturnType<typeof setTimeout> | null = null
function disposeMindMap() {
  if (mindTimer) {
    clearTimeout(mindTimer)
    mindTimer = null
  }
  jm = null
}
function initMindMap() {
  disposeMindMap()
  if (viewMode.value !== 'tree') return
  const mindData = buildMindMap()

  const options = {
    container: 'jsmind_container',
    editable: false,
    theme: 'primary',
    mode: 'full',
    view: {
      hmargin: 100,
      vmargin: 50,
      line_width: 2,
      line_color: '#c4b5fd',
    },
    layout: {
      hspace: 40,
      vspace: 25,
      pspace: 15,
    },
    support: {
      scroll: true,
      zoom: true,
    },
  } as const

  mindTimer = setTimeout(() => {
    mindTimer = null
    const holder = document.getElementById('jsmind_container')
    if (!holder) return
    holder.innerHTML = ''
    jm = new jsMind(options)
    jm.show(mindData)
  }, 100)
}

watch(viewMode, (val) => {
  if (val === 'tree') initMindMap()
  else disposeMindMap()
})

// 在脑图里改搜索词 / 筛选 / 排序 / 用例列表变了：重画同一棵树（只取可见用例）。
watch(sortedCases, () => {
  if (viewMode.value === 'tree') initMindMap()
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1200px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">用例</h1>
          <p class="mt-1 text-body text-muted">
            依据「知识库」里已入库的项目资料生成，每条用例都写清依据的是哪条条款。
          </p>
        </div>
        <button
          class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3"
          @click="openCreateDialog"
        >
          <Plus class="h-4 w-4" /> 新建用例
        </button>
      </header>

      <!-- 计数 + 视图 + 次要操作：一条安静的工具行 -->
      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <span class="mono text-body text-fg">
          {{ cases.length }}<span class="text-muted"> 条</span>
          <span v-if="activeFilterCount" class="text-muted">· 筛后 {{ visibleCases.length }}</span>
        </span>
        <button
          type="button"
          class="mono inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-meta text-success transition-colors hover:bg-surface-3"
          :class="filters.script === 'asserted' ? 'bg-surface-3 ring-1 ring-line-strong' : ''"
          :aria-pressed="filters.script === 'asserted'"
          :title="filters.script === 'asserted' ? '再点一次取消：显示全部用例' : '只看真断言用例'"
          @click="toggleScriptFilter('asserted')"
        >
          <span class="inline-block h-3 w-[3px] rounded-full bg-success" aria-hidden="true"></span>
          真断言 {{ caseStates.asserted }}
        </button>
        <button
          type="button"
          class="mono inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-meta text-warn transition-colors hover:bg-surface-3"
          :class="filters.script === 'skeleton' ? 'bg-surface-3 ring-1 ring-line-strong' : ''"
          :aria-pressed="filters.script === 'skeleton'"
          :title="filters.script === 'skeleton' ? '再点一次取消：显示全部用例' : '只看骨架用例'"
          @click="toggleScriptFilter('skeleton')"
        >
          <span class="inline-block h-3 w-[3px] rounded-full bg-warn" aria-hidden="true"></span>
          骨架 {{ caseStates.skeleton }}
        </button>
        <button
          type="button"
          class="mono inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-meta text-muted-2 transition-colors hover:bg-surface-3"
          :class="filters.script === 'none' ? 'bg-surface-3 ring-1 ring-line-strong' : ''"
          :aria-pressed="filters.script === 'none'"
          :title="filters.script === 'none' ? '再点一次取消：显示全部用例' : '只看没有脚本的用例'"
          @click="toggleScriptFilter('none')"
        >
          <span class="inline-block h-3 w-[3px] rounded-full bg-line-strong" aria-hidden="true"></span>
          无脚本 {{ caseStates.none }}
        </button>
        <!-- 行首那 3px 竖条与上面三色同源，给个图例（色条不只靠颜色，按钮上还有字） -->
        <span
          class="text-meta text-muted-2"
          title="用例行最左侧的 3px 色条表示脚本断言状态：绿=真断言，黄=骨架，灰=无脚本"
        >行首色条＝断言状态</span>
        <span
          v-if="exceptionStats.total"
          class="mono text-meta text-fg"
          :title="exceptionSummary(exceptionStats.byClass)"
        >
          异常 {{ exceptionStats.total }}
          <span class="text-muted-2">/ {{ Object.keys(exceptionStats.byClass).length }} 类</span>
        </span>
        <RouterLink
          v-if="unattributedTotal"
          :to="`/project/${projectId}/executions?verdict=unattributed`"
          class="text-meta text-warn underline-offset-2 hover:underline"
          data-cases-unattributed
          :title="`${unattributedTotal} 条用例最近一次是红的、还没归因 —— 去执行列表处理`"
        >未归因 {{ unattributedTotal }} →</RouterLink>

        <div class="ml-auto flex items-center gap-1">
          <input
            v-model="filters.q"
            type="search"
            data-case-search
            aria-label="搜索用例"
            placeholder="搜索用例：名称 / 模块 / 标签"
            title="边打边筛，不用按回车；多个词用空格隔开要同时命中；清空即看全部"
            class="h-8 w-44 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg"
          />
          <button
            class="h-8 rounded-[8px] px-2 text-meta transition-colors"
            :class="viewMode === 'list' ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            @click="viewMode = 'list'"
          >列表</button>
          <button
            class="h-8 rounded-[8px] px-2 text-meta transition-colors"
            :class="viewMode === 'tree' ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            @click="viewMode = 'tree'"
          >脑图</button>
          <span class="mx-1 h-4 w-px bg-line"></span>
          <label
            class="flex items-center gap-1 text-meta text-muted-2"
            title="运行用例时，失败的脚本自动再跑几次（和计划触发用同一条重试循环；1 次 = 只跑一遍）"
          >
            失败重试
            <select
              :value="String(retryBudget)"
              aria-label="运行用例的失败重试次数"
              class="h-8 rounded-[8px] border border-line-strong bg-surface px-1 text-meta text-fg"
              @change="setRetryBudget(($event.target as HTMLSelectElement).value)"
            >
              <option value="1">1 次</option>
              <option value="2">2 次</option>
              <option value="3">3 次</option>
            </select>
          </label>
          <button class="h-8 rounded-[8px] px-2 text-meta text-muted hover:bg-surface-3 hover:text-fg" @click="filterOpen = !filterOpen">筛选</button>
          <button class="h-8 rounded-[8px] px-2 text-meta text-muted hover:bg-surface-3 hover:text-fg" @click="importOpen = true">导入</button>
          <button class="h-8 rounded-[8px] px-2 text-meta text-muted hover:bg-surface-3 hover:text-fg" @click="exportAll">导出</button>
          <TableDisplayOptions
            :columns="columns"
            :hidden="tableHidden"
            :density="tableDensity"
            @toggle-column="toggleColumn"
            @set-density="setDensity"
          />
        </div>
      </div>

      <!-- 筛选面板：展开时占据正常流，不再是浮层压住表格 -->
      <div v-if="filterOpen" class="mt-3 rounded-[12px] border border-line bg-surface px-5 py-4">
        <div class="grid grid-cols-2 gap-4 md:grid-cols-4">
          <label class="flex flex-col gap-1">
            <span class="text-meta text-muted-2">模块</span>
            <select v-model="filters.module" class="h-8 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg">
              <option value="">全部</option>
              <option v-for="m in moduleOptions" :key="m" :value="m">{{ m }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-meta text-muted-2">优先级</span>
            <select v-model="filters.priority" class="h-8 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg">
              <option value="">全部</option>
              <option value="高">高</option>
              <option value="中">中</option>
              <option value="低">低</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-meta text-muted-2">状态</span>
            <select v-model="filters.status" class="h-8 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg">
              <option value="">全部</option>
              <option value="已通过">已通过</option>
              <option value="未执行">未执行</option>
              <option value="失败">失败</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-meta text-muted-2">类型</span>
            <select v-model="filters.type" class="h-8 rounded-[8px] border border-line-strong bg-surface px-2 text-body text-fg">
              <option value="">全部</option>
              <option v-for="t in typeOptions" :key="t" :value="t">{{ t }}</option>
            </select>
          </label>
        </div>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <button class="h-8 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:bg-surface-3" @click="clearFilters">清空</button>
          <button class="h-8 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent" @click="applyFilters">应用筛选</button>
          <SavedViews
            :views="savedViews"
            :active-id="activeSavedView"
            :save="saveView"
            @apply="applyView"
            @remove="removeView"
          />
        </div>
      </div>

      <!-- 批量条：只有选中时才出现，动作跟在选择后面 -->
      <div
        v-if="selectedIds.length > 0"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="mono text-meta text-accent">已选 {{ selectedIds.length }} 条</span>
        <button class="text-meta text-fg hover:underline" @click="runSelected">批量运行</button>
        <button class="text-meta text-fg hover:underline" @click="exportSelected">导出选中</button>
        <select
          :value="''"
          :disabled="batchBusy"
          :title="batchBusy ? '批量操作进行中，等这次做完再改' : '给选中的用例改优先级'"
          class="h-7 rounded-[4px] border border-line-strong bg-surface px-1 text-meta text-fg"
          @change="setSelectedPriority(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''"
        >
          <option value="">改优先级…</option>
          <option value="高">高</option>
          <option value="中">中</option>
          <option value="低">低</option>
        </select>
        <button class="text-meta text-danger hover:underline" @click="deleteSelected">批量删除</button>
      </div>

      <!-- 列表视图 -->
      <div v-if="viewMode === 'list'" class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <DataTable
          :columns="tableColumns"
          :rows="sortedCases"
          :density="tableDensity"
          row-key="id"
          caption="测试用例"
          :sort-key="sortKey"
          :sort-dir="sortDir"
          :tone="(row: any) => scriptStateOf(row.script_state).tone"
          @sort="toggleSort"
        >
          <template #cell-select="{ row }">
            <input
              type="checkbox"
              :aria-label="`选择用例 ${row.name}`"
              :checked="selectedIds.includes(row.id)"
              class="h-3.5 w-3.5 rounded-[3px]"
              @change="toggleSelect(row.id)"
            />
          </template>

          <template #cell-favorite="{ row }">
            <button
              type="button"
              class="rounded-[4px] p-0.5 text-muted-2 hover:text-warn"
              :title="row.favorite ? '取消收藏' : '收藏'"
              :aria-label="row.favorite ? `取消收藏 ${row.name}` : `收藏 ${row.name}`"
              :aria-pressed="row.favorite"
              @click.stop="toggleFavorite(row.id)"
            >
              <Star :class="row.favorite ? 'fill-warn text-warn' : ''" class="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </template>

          <template #cell-name="{ row }">
            <button
              type="button"
              class="block max-w-full min-w-0 truncate text-left text-body text-fg hover:text-accent"
              @click="openDetail(row)"
            >
              {{ row.name }}
            </button>
          </template>

          <template #cell-module="{ row }">
            <span class="text-meta text-muted">{{ row.module }}</span>
          </template>

          <template #cell-type="{ row }">
            <span class="text-meta text-muted">
              {{ row.type }}
              <span v-if="row.exception_class" class="block text-meta text-muted-2">
                {{ exceptionLabel(row.exception_class) }}
              </span>
            </span>
          </template>

          <template #cell-tags="{ row }">
            <span class="text-meta text-muted-2">{{ row.tags.join(' · ') || '—' }}</span>
          </template>

          <template #cell-priority="{ row }">
            <span
              class="text-meta"
              :class="row.priority === '高' ? 'text-danger' : row.priority === '中' ? 'text-warn' : 'text-muted-2'"
            >{{ row.priority }}</span>
          </template>

          <template #cell-assertion="{ row }">
            <Badge :tone="scriptStateOf(row.script_state).tone">
              {{ scriptStateOf(row.script_state).label }}
            </Badge>
          </template>

          <template #cell-status="{ row }">
            <Badge :tone="styleOf(CASE_STATUS, row.status).tone">
              {{ styleOf(CASE_STATUS, row.status).label }}
            </Badge>
          </template>

          <!-- 最近一次执行的结果（`last_result`，从未跑过是 null）；那次执行归过因
               就顺带挂一枚同一份词表的徽标。读的是全量列表给的行字段，不额外发请求。 -->
          <template #cell-last="{ row }">
            <span
              v-if="row.last_result"
              class="flex items-center gap-1.5"
              data-case-last
              :title="lastRunTitle(row)"
            >
              <span class="text-xs px-2 py-0.5 rounded flex-shrink-0" :class="resultClass(row.last_result)">{{ row.last_result }}</span>
              <Badge
                v-if="lastVerdict(row)"
                :tone="lastVerdict(row)?.tone"
                data-case-last-verdict
                :title="`那次执行的归因：${lastVerdict(row)?.label}`"
              >{{ lastVerdict(row)?.label }}</Badge>
            </span>
            <span v-else class="text-meta text-muted-2" data-case-last title="这条用例还没有执行过">—</span>
          </template>

          <template #cell-actions="{ row }">
            <span class="flex items-center justify-end gap-2 text-meta">
              <button type="button" class="text-muted hover:text-fg" @click.stop="openDetail(row)">详情</button>
              <button
                type="button"
                class="text-muted hover:text-fg disabled:opacity-40"
                :disabled="runningIds.includes(row.id)"
                :title="runningIds.includes(row.id) ? '正在运行这个用例' : '运行这个用例'"
                @click.stop="runCase(row.id)"
              >{{ runningIds.includes(row.id) ? '运行中' : '运行' }}</button>
              <button type="button" class="text-muted hover:text-fg" @click.stop="copyCase(row.id)">复制</button>
              <button type="button" class="text-muted hover:text-fg" @click.stop="openEdit(row)">编辑</button>
              <button type="button" class="text-muted hover:text-danger" @click.stop="deleteCase(row.id)">删除</button>
            </span>
          </template>
        </DataTable>

        <EmptyState
          v-if="!visibleCases.length"
          class="m-5"
          :title="
            !cases.length
              ? '还没有用例'
              : searchQuery
                ? `没有用例匹配「${searchQuery}」`
                : '当前筛选下没有用例'
          "
          :hint="
            !cases.length
              ? '到「流水线」第 ③ 步生成，或点右上角新建'
              : searchQuery
                ? `换个词试试，或清掉搜索看全部（一共 ${cases.length} 条）`
                : '清空筛选条件再看看'
          "
        >
          <template #action>
            <button
              v-if="cases.length && searchQuery"
              type="button"
              data-clear-search
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="clearSearch"
            >清空搜索</button>
            <button
              v-if="cases.length && searchQuery"
              type="button"
              class="h-8 rounded-[8px] px-3 text-meta text-muted hover:bg-surface-3 hover:text-fg"
              @click="clearFilters"
            >清空全部筛选</button>
            <button
              v-else-if="cases.length"
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="clearFilters"
            >清空筛选</button>
            <button
              v-else
              type="button"
              class="h-8 rounded-[8px] bg-accent-solid px-3 text-meta text-white hover:bg-accent"
              @click="openCreateDialog"
            >新建用例</button>
          </template>
        </EmptyState>
      </div>
    </div>

    <!-- 脑图视图：用 v-if 而不是 v-else —— 列表视图在另一个容器里，
         兄弟关系断开后 v-else 会编译不过 -->
    <div v-if="viewMode === 'tree'" class="mx-auto w-full max-w-[1200px] px-8 pb-8">
      <div
        id="jsmind_container"
        title="用例脑图（只读）：按模块分组，组内顺序跟列表当前排序一致；搜索与筛选同样作用到它"
        class="h-[600px] w-full overflow-hidden rounded-[12px] border border-line bg-surface"
      ></div>
    </div>

    <!-- 删除确认（应用内对话框，替代原生 confirm） -->
    <ConfirmDialog
      :open="!!pendingDelete"
      :title="pendingDelete?.title ?? ''"
      :body="pendingDelete?.body ?? ''"
      :confirm-label="pendingDelete?.confirmLabel ?? '删除'"
      @confirm="confirmDelete"
      @cancel="pendingDelete = null"
    />

    <!-- 右侧详情抽屉 -->
    <Transition name="slide">
      <div v-if="drawerOpen && selectedCase" class="absolute right-0 top-0 bottom-0 w-96 bg-surface border-l border-line shadow-xl flex flex-col z-10" data-case-drawer>
        <div class="h-14 border-b border-line flex items-center justify-between px-4">
          <h3 class="font-medium text-fg">用例详情</h3>
          <button type="button" aria-label="关闭用例详情" title="关闭" @click="closeDrawer()" class="p-1 rounded hover:bg-surface-3 text-muted-2">
            <X class="w-5 h-5" />
          </button>
        </div>

        <div class="flex-1 overflow-auto p-4 space-y-6">
          <div>
            <h4 class="text-sm font-medium text-fg mb-2">{{ selectedCase.name }}</h4>
            <div class="flex gap-2 mb-4 flex-wrap">
              <span class="text-xs px-2 py-0.5 rounded bg-accent-soft text-accent">{{ selectedCase.module }}</span>
              <span class="text-xs px-2 py-0.5 rounded" :class="typeMap[selectedCase.type]">{{ selectedCase.type }}场景</span>
              <span class="text-xs px-2 py-0.5 rounded bg-danger-soft text-danger">{{ selectedCase.priority }}优先级</span>
              <Badge :tone="reviewOf(selectedCase).tone">{{ reviewOf(selectedCase).label }}</Badge>
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2">前置条件</h4>
            <div class="text-sm text-fg-3 whitespace-pre-line bg-surface-2 rounded-lg p-3">
              {{ selectedCase.precondition }}
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2">测试步骤</h4>
            <div class="space-y-3">
              <div v-for="(line, index) in detailSteps(selectedCase)" :key="index" class="flex gap-3">
                <div class="w-6 h-6 rounded-full bg-accent-soft text-accent flex items-center justify-center text-xs font-medium flex-shrink-0">
                  {{ index + 1 }}
                </div>
                <div class="flex-1">
                  <p class="text-sm text-fg whitespace-pre-line">{{ line }}</p>
                </div>
              </div>
              <div v-if="!detailSteps(selectedCase).length" class="text-sm text-muted-2">还没有步骤</div>
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2">
              关联脚本
              <span class="text-xs text-muted-2 font-normal">{{ scriptsForCase(selectedCase).length }} 个</span>
            </h4>
            <div class="space-y-2">
              <div
                v-for="s in scriptsForCase(selectedCase)"
                :key="s.id"
                class="flex items-center gap-2 bg-surface-2 rounded-lg px-3 py-2"
              >
                <span class="flex-1 text-sm text-fg font-mono truncate">{{ s.name }}</span>
                <span class="text-xs px-2 py-0.5 rounded bg-surface border border-line text-muted">{{ s.status }}</span>
                <button class="text-xs text-accent hover:underline" @click="openScript(s.id)">打开</button>
              </div>
              <div v-if="!scriptsForCase(selectedCase).length" class="text-sm text-muted-2">
                还没有脚本。让 Agent 跑一次 script-author，或在「脚本」页新建。
              </div>
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2">
              依据
              <span
                v-if="caseEvidence"
                class="text-xs font-normal ml-1 px-1.5 py-0.5 rounded"
                :class="caseEvidence.grounding === 'strong'
                  ? 'bg-success-soft text-success border border-success-line'
                  : caseEvidence.grounding === 'weak'
                    ? 'bg-warn-soft text-warn border border-warn-line'
                    : 'bg-surface-3 text-muted border border-line'"
              >{{ caseEvidence.grounding === 'strong' ? '有原文与参数' : caseEvidence.grounding === 'weak' ? '仅条款原文' : '无依据（模板）' }}</span>
            </h4>
            <div v-if="caseEvidence?.evidence" class="text-sm text-fg-2 space-y-1">
              <div class="text-xs text-muted">《{{ caseEvidence.evidence.doc }}》</div>
              <div class="text-xs bg-surface-2 border border-line rounded p-2 leading-relaxed">
                {{ caseEvidence.evidence.quote }}
              </div>
              <div v-if="caseEvidence.evidence.numbers?.length" class="text-xs text-muted">
                原文参数：{{ caseEvidence.evidence.numbers.join('、') }}
              </div>
            </div>
            <div v-else class="text-xs text-muted-2 space-y-1">
              <div>
                {{ BASIS_REASONS[(caseEvidence as any)?.reason || ''] || '这条用例是按功能点名套模板生成的。' }}
              </div>
              <div class="text-muted-2">
                处理办法：补对应资料 → 「项目资料」里分解入库 → 回流水线重跑 ③ 设计用例。
              </div>
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2 flex items-center gap-2">
              执行历史
              <span v-if="caseHistoryStats" class="text-xs text-muted-2 font-normal">
                {{ caseHistoryStats.passed }}/{{ caseHistoryStats.total }} 通过
              </span>
              <router-link
                v-if="caseComparePair"
                :to="{
                  path: `/project/${projectId}/compare`,
                  query: { a: caseComparePair.before, b: caseComparePair.after },
                }"
                class="ml-auto text-xs font-normal text-accent hover:underline"
                data-case-compare
                :title="`对比最近两次执行 #${caseComparePair.before} → #${caseComparePair.after}`"
              >对比这两次</router-link>
            </h4>
            <div v-if="historyLoading" class="text-sm text-muted-2">加载中…</div>
            <div v-else-if="caseHistory.length" class="space-y-1" data-history-list>
              <button
                v-for="h in caseHistory"
                :key="`${h.execution_id}-${h.started_at}`"
                class="w-full text-left px-3 py-2 rounded-lg hover:bg-surface-2"
                data-history-row
                :title="`按 ↑/↓ 在历史行间移动（Home/End 到首尾），Enter 打开 #${h.execution_id}`"
                @click="openExecution(h.execution_id)"
                @keydown.up.prevent="moveHistoryFocus($event, -1)"
                @keydown.down.prevent="moveHistoryFocus($event, 1)"
                @keydown.home.prevent="moveHistoryEdge($event, 'first')"
                @keydown.end.prevent="moveHistoryEdge($event, 'last')"
              >
                <div class="flex items-center gap-2">
                  <span class="text-xs px-2 py-0.5 rounded flex-shrink-0" :class="resultClass(h.result)">{{ h.result }}</span>
                  <Badge
                    v-if="historyVerdict(h)"
                    :tone="historyVerdict(h)?.tone"
                    class="flex-shrink-0"
                    data-history-verdict
                    :title="`失败归因：${historyVerdict(h)?.label}${h.verdict?.note ? ` · ${h.verdict.note}` : ''}`"
                  >{{ historyVerdict(h)?.label }}</Badge>
                  <span class="flex-1 text-sm text-fg truncate">{{ h.name }}</span>
                  <span v-if="h.duration_ms != null" class="text-xs text-muted-2 flex-shrink-0">{{ Math.round(h.duration_ms) }} ms</span>
                  <span class="text-xs text-muted-2 flex-shrink-0">{{ h.started_at }}</span>
                </div>
                <!-- 错误摘要跟着自己那一行走，不再另起一列「#id: 错误」列表：
                     哪次红、红成什么，一眼对得上。全文放 title。 -->
                <p
                  v-if="historyError(h)"
                  class="mt-1 truncate text-xs text-danger"
                  data-history-error
                  :title="historyError(h)"
                >{{ historyError(h) }}</p>
              </button>
            </div>
            <div v-else class="text-sm text-muted-2">
              还没有可关联的执行记录（只有带用例 id 的脚本执行会记在这里）。
            </div>
          </div>

          <div>
            <h4 class="text-sm font-medium text-fg mb-2">版本历史</h4>
            <div class="space-y-2">
              <div v-for="v in selectedCase.versions" :key="v.version" class="flex gap-3 text-sm">
                <span class="font-mono text-accent flex-shrink-0">{{ v.version }}</span>
                <div class="flex-1">
                  <p class="text-fg">{{ v.changes }}</p>
                  <p class="text-xs text-muted-2 mt-0.5">{{ v.time }} · {{ v.author }}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="border-t border-line p-4 flex gap-2">
          <button @click="closeDrawer()" class="flex-1 px-3 py-2 text-sm border border-line-strong rounded-lg hover:bg-surface-2">关闭</button>
          <button
            :disabled="runningIds.includes(selectedCase.id)"
            @click="runCase(String(selectedCase.id))"
            class="flex-1 px-3 py-2 bg-accent-solid text-white rounded-lg hover:bg-accent disabled:opacity-50":title="runningIds.includes(selectedCase.id) ? '处理中，请稍候' : undefined">
            {{ runningIds.includes(selectedCase.id) ? '运行中…' : '运行' }}
          </button>
        </div>
      </div>
    </Transition>

    <!-- 编辑用例对话框：名称/前置/步骤/预期/类型/优先级，人工改的内容会盖过设计快照 -->
    <div v-if="editOpen" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div class="bg-surface rounded-lg p-6 w-[560px]">
        <h3 class="text-lg font-medium text-fg mb-4">编辑测试用例</h3>
        <div class="space-y-3">
          <div>
            <label class="block text-sm text-fg-2 mb-1">用例名称</label>
            <input v-model="editForm.name" type="text" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm" />
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label class="block text-sm text-fg-2 mb-1">用例类型</label>
              <select v-model="editForm.type" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm">
                <option value="正向">正向</option>
                <option value="反向">反向</option>
                <option value="边界">边界</option>
                <option value="异常">异常</option>
              </select>
            </div>
            <div>
              <label class="block text-sm text-fg-2 mb-1">优先级</label>
              <select v-model="editForm.priority" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm">
                <option value="高">高</option>
                <option value="中">中</option>
                <option value="低">低</option>
              </select>
            </div>
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">前置条件</label>
            <input v-model="editForm.precondition" type="text" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm" />
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">测试步骤</label>
            <textarea v-model="editForm.steps" rows="4" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm" />
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">预期结果</label>
            <textarea v-model="editForm.expected" rows="2" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm" />
          </div>
        </div>
        <div class="flex gap-3 mt-6">
          <button @click="closeDialogs()" class="flex-1 px-4 py-2 border border-line-strong rounded-lg text-sm hover:bg-surface-2">取消</button>
          <button @click="saveEdit" class="flex-1 px-4 py-2 bg-accent-solid text-white rounded-lg text-sm hover:bg-accent">保存</button>
        </div>
      </div>
    </div>

    <!-- 新建用例对话框 -->
    <div v-if="createDialogOpen" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div class="bg-surface rounded-lg p-6 w-96">
        <h3 class="text-lg font-medium text-fg mb-4">新建测试用例</h3>
        <div class="space-y-4">
          <div>
            <label class="block text-sm text-fg-2 mb-1">用例名称</label>
            <input v-model="newCase.name" type="text" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm" placeholder="比如：发动机启动后转速稳定测试" />
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">所属模块</label>
            <select v-model="newCase.module" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm">
              <option value="发动机控制">发动机控制</option>
              <option value="变速箱控制">变速箱控制</option>
              <option value="电池管理">电池管理</option>
            </select>
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">用例类型</label>
            <select v-model="newCase.type" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm">
              <option value="正向">正向</option>
              <option value="反向">反向</option>
              <option value="边界">边界</option>
              <option value="异常">异常</option>
            </select>
          </div>
          <div>
            <label class="block text-sm text-fg-2 mb-1">优先级</label>
            <select v-model="newCase.priority" class="w-full px-3 py-2 border border-line-strong rounded-lg text-sm">
              <option value="高">高</option>
              <option value="中">中</option>
              <option value="低">低</option>
            </select>
          </div>
        </div>
        <div class="flex gap-3 mt-6">
          <button @click="closeDialogs()" class="flex-1 px-4 py-2 border border-line-strong rounded-lg text-sm hover:bg-surface-2">取消</button>
          <button @click="createCase" class="flex-1 px-4 py-2 bg-accent-solid text-white rounded-lg text-sm hover:bg-accent">创建</button>
        </div>
      </div>
    </div>

    <!-- 导入用例对话框 -->
    <div v-if="importOpen" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <div class="bg-surface rounded-lg p-6 w-96">
        <h3 class="text-lg font-medium text-fg mb-4">导入测试用例</h3>
        <p class="text-xs text-muted mb-4">
          选择「导出」生成的 JSON 数组。同名用例会被跳过，不会覆盖已有内容。
        </p>
        <input
          ref="importFile"
          type="file"
          accept="application/json,.json"
          :disabled="importing"
          :title="importing ? '正在导入，等这次导入结束' : '选择要导入的 JSON 文件'"
          class="w-full text-sm"
          @change="onImportPick"
        />
        <p v-if="importResult" class="text-xs text-fg-3 mt-3">{{ importResult }}</p>
        <div class="flex gap-3 mt-6">
          <button
            @click="importOpen = false; importResult = ''"
            class="flex-1 px-4 py-2 border border-line-strong rounded-lg text-sm hover:bg-surface-2">
            关闭
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.slide-enter-active,
.slide-leave-active {
  transition: transform 0.3s ease;
}
.slide-enter-from,
.slide-leave-to {
  transform: translateX(100%);
}
</style>
