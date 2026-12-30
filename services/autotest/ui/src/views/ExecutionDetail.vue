<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import { announce } from '@/composables/useAnnounce'
import { Check, Minus, X } from 'lucide-vue-next'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostRead, hostWriteOr } from '@/lib/host'
import { EXECUTION_STATUS, FAILURE_VERDICT, RUN_RESULT, labelOf, styleOf } from '@/lib/status'
import { caseIdsFromEvents, newExecutionIds, runCase, verdictWord } from '@/lib/rerun'
import { loadRetryBudget } from '@/lib/retryBudget'
import { cycleIndex, failedSteps } from '@/lib/failJump'
import { stepsFromEvents, type StepRow } from '@/lib/executionSteps'
import { compareHref, previousExecutionId } from '@/lib/executionCompare'
import { toast } from '@/composables/useToast'
import { canFileDefect, defectIdOf, verdictKind, type ExecutionVerdict } from '@/lib/verdictRules'

type RunEvent = {
  type: string
  stepId?: string
  caseId?: string
  caseIds?: string[]
  label?: string
  status?: string
  durationMs?: number
  replayHit?: boolean
  detail?: Record<string, unknown>
  failure?: string | null
  path?: string
  kind?: string
  counts?: { pass: number; fail: number; skip: number }
  // run.end 携带的执行归因：replay 命中数与模型调用数（本平台恒为 0，
  // 推理在桌面端 Agent 侧，这里只为把执行器回填的字段如实显示出来）
  replayHits?: number
  modelCalls?: number
}

const route = useRoute()
const router = useRouter()
const projectId = route.params.projectId as string
const executionId = computed(() => String(route.params.id ?? ''))

const execution = ref<Record<string, any> | null>(null)
const events = ref<RunEvent[]>([])
const loading = ref(false)
const error = useFeedbackRef('error')
const cancelling = ref(false)

let timer: ReturnType<typeof setInterval> | null = null

// 状态词、徽标配色与图标统一由 lib/status.ts 给（见该文件头注释）。
const runEnd = computed(() => events.value.find((e) => e.type === 'run.end'))
const runStatus = computed(() => {
  if (runEnd.value?.status) return runEnd.value.status
  if (execution.value?.status === '执行中') return 'running'
  const status = String(execution.value?.status ?? '')
  return status === '已完成' ? 'pass' : status === '已取消' ? 'cancelled' : status === '失败' ? 'fail' : 'error'
})

const counts = computed(() => {
  // 旧记录没有 skipped 列（0.22.10 之前)，那时 passed 里混着 skip；现在两个数分开，
  // 这张详情页也不该再把它们当成一个。
  const fallback = {
    pass: Number(execution.value?.passed ?? 0),
    fail: Number(execution.value?.failed ?? 0),
    skip: Number(execution.value?.skipped ?? 0),
  }
  return runEnd.value?.counts ?? fallback
})

// 读数在读到执行行（或 run.end 事件）之前是「—」而不是 0：
// 请求还没回来时先渲染 0，会把一条失败的执行读成「失败 0」。
const countsReady = computed(() => Boolean(execution.value || runEnd.value?.counts))
const shownCounts = computed(() => ({
  pass: countsReady.value ? counts.value.pass : '—',
  fail: countsReady.value ? counts.value.fail : '—',
  skip: countsReady.value ? counts.value.skip : '—',
  verified: countsReady.value ? counts.value.pass + counts.value.fail : '—',
}))

const steps = computed<StepRow[]>(() => stepsFromEvents(events.value))

const artifacts = computed(() => events.value.filter((e) => e.type === 'artifact'))
const failure = computed(() => {
  // 只有真的没跑过才算「原因」。旧数据里通过的执行也可能挂着适配器的说明文字
  // （那只是 message），不拦的话绿灯的执行下方会平白多一条红色横幅。
  if (!['fail', 'error', 'unavailable', 'cancelled'].includes(runStatus.value)) return ''
  return events.value.find((e) => e.type === 'case.end' && e.failure)?.failure ?? ''
})

// ---- 折叠 / 高亮 / 产物预览 ------------------------------------------------
// 一次执行可能几十个步骤，全平铺时失败现场要滚很久。默认只展开非通过的步骤，
// 通过的一行收起；「只看失败」再把通过的整条过滤掉。

const collapsed = ref<Set<string>>(new Set())
const onlyFailed = ref(false)

const visibleSteps = computed(() =>
  onlyFailed.value ? steps.value.filter((s) => s.status !== 'pass') : steps.value,
)

const failedCount = computed(() => failedSteps(steps.value).length)

function isCollapsed(id: string) {
  return collapsed.value.has(id)
}

function toggleStep(id: string) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
}

// 刚加载完：通过的步骤先收起，失败的保持展开。
watch(steps, (rows) => {
  const next = new Set<string>()
  for (const row of rows) {
    if (row.status === 'pass') next.add(row.id)
  }
  collapsed.value = next
})

type LogLine = { text: string; bad: boolean }
const BAD_LINE = /(Traceback|Error|FAILED|assert|\bE\s{2,}|Exception|失败)/

function detailLines(text: string): LogLine[] {
  return String(text || '')
    .split('\n')
    .map((line) => ({ text: line, bad: BAD_LINE.test(line) }))
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i

function isImage(path?: string) {
  return !!path && IMAGE_EXT.test(path)
}

// 产物是执行现场的绝对路径，经 /files 回读（服务端只放行本项目目录内的文件）。
function fileUrl(path?: string) {
  if (!path) return ''
  return `/api/projects/${projectId}/files?path=${encodeURIComponent(path)}`
}

const durationText = computed(() => {
  const ms = runEnd.value?.durationMs ?? 0
  if (!ms) return ''
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
})

const isRunning = computed(() => execution.value?.status === '执行中')

/** 第几次尝试（重试账本 `execution_cases.attempt`；没重试过就是 1）。 */
const attempt = computed(() => Number(execution.value?.attempt ?? 1))

// ---- 失败归因 ---------------------------------------------------------------
// 「红了」和「为什么红」是两件事：归因（产品缺陷 / 自动化缺陷 / 环境问题 / 非缺陷）
// 写进 execution_verdicts，列表与详情读回同一份（autotest_db::verdicts::attach）。
// 写仍走引擎路由，和取消执行、计划触发同一个阶段（ADR 0413 step D 之后再搬）。
const verdict = computed<ExecutionVerdict>(() => (execution.value?.verdict ?? null) as ExecutionVerdict)
const verdictStyle = computed(() => styleOf(FAILURE_VERDICT, verdictKind(verdict.value)))
const verdictStamp = computed(() => {
  const raw = String(verdict.value?.updated_at ?? verdict.value?.created_at ?? '')
  return raw ? raw.replace('T', ' ') : ''
})
// 只有真的没跑过才问「为什么」；已经归因过的（哪怕后来又跑绿了）照样显示。
const showVerdictCard = computed(
  () => ['fail', 'error', 'unavailable'].includes(runStatus.value) || Boolean(verdictKind(verdict.value)),
)
// 选项就是词典里的那四项，顺序照抄词典，不在页面再写一份 id 列表。
const verdictKinds = Object.keys(FAILURE_VERDICT)

const draftKind = ref('')
const draftNote = ref('')
// 表单是从哪一份归因填出来的：轮询回来的同一条不覆盖正在输入的草稿。
let draftFrom = ''
const savingVerdict = ref(false)
const clearingVerdict = ref(false)

function syncVerdictDraft() {
  const signature = `${verdictKind(verdict.value)}|${String(verdict.value?.note ?? '')}`
  if (signature === draftFrom) return
  draftFrom = signature
  draftKind.value = verdictKind(verdict.value)
  draftNote.value = String(verdict.value?.note ?? '')
}

async function putVerdict(kind: string, note: string) {
  const response = await fetch(`/api/projects/${projectId}/executions/${executionId.value}/verdict`, {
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
    if (execution.value) execution.value = { ...execution.value, verdict: saved }
    draftFrom = ''
    syncVerdictDraft()
    const word = styleOf(FAILURE_VERDICT, draftKind.value).label
    toast.success(`已记为「${word}」`)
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
    if (execution.value) execution.value = { ...execution.value, verdict: saved }
    draftFrom = ''
    syncVerdictDraft()
    toast.success('已撤销失败归因')
    announce('已撤销失败归因')
  } catch (problem) {
    error.value = `撤销归因失败：${(problem as Error).message}`
  } finally {
    clearingVerdict.value = false
  }
}

watch(verdict, () => syncVerdictDraft())

// ---- 缺陷单 ---------------------------------------------------------------
// 归因为「产品缺陷」之后，下一步就是真开一张单 —— 否则归因只是一句没人接的话。
// 单子进 bugs 表（run_id 带 execution: 前缀），同一条用例再失败并进同一张；记过之后
// 这里显示单号，点过去就是缺陷页。
const defectId = computed(() => defectIdOf(verdict.value))
const canFileDefectNow = computed(() => canFileDefect(verdict.value))
const filingDefect = ref(false)

async function fileDefect() {
  if (filingDefect.value) return
  filingDefect.value = true
  try {
    const response = await fetch(`/api/projects/${projectId}/executions/${executionId.value}/defect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload?.detail || `HTTP ${response.status}`)
    const bugId = String(payload?.bug_id ?? '')
    if (execution.value && bugId) {
      execution.value = {
        ...execution.value,
        verdict: { ...(verdict.value ?? {}), defect_id: bugId },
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

// ---- JUnit 导出 ------------------------------------------------------------
// 桌面壳里走 host 的 `autotest.executions.junit`（keep-listed read），引擎自托管页 /
// 走查没有桥就落到同一份数据的 `/junit` 路由。两条路拿到的都是同一份 XML 字节：
// 文档由 autotest_db::junit 生成，host 只是在 IPC 上用 JSON 包了一下。
const exporting = ref(false)

async function exportJUnit() {
  if (exporting.value) return
  exporting.value = true
  try {
    const host = hostRead<{ xml?: string }>('autotest.executions.junit', {
      projectId,
      executionId: executionId.value,
    })
    let xml = ''
    if (host) {
      const payload = await host
      xml = String(payload?.xml ?? '')
    } else {
      const response = await fetch(
        `/api/projects/${projectId}/executions/${executionId.value}/junit`,
      )
      const raw = await response.text()
      if (!response.ok) {
        let detail: { detail?: string } = {}
        try {
          detail = JSON.parse(raw) as { detail?: string }
        } catch {
          // A non-JSON error body still has the status code.
        }
        throw new Error(detail.detail || `HTTP ${response.status}`)
      }
      xml = raw
    }
    if (!xml.trim()) throw new Error('返回了空的 JUnit XML')
    const filename = `${executionId.value}.junit.xml`
    const url = URL.createObjectURL(new Blob([xml], { type: 'application/xml;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
    toast.success(`已导出 JUnit：${filename}`)
    announce(`已导出 JUnit：${filename}`)
  } catch (problem) {
    error.value = `JUnit 没导出：${(problem as Error).message}`
  } finally {
    exporting.value = false
  }
}

// 步骤状态在事件里是英文枚举（pass / fail / skip / unavailable …），徽标走共享词典。
function stepStyle(status: string) {
  return styleOf(RUN_RESULT, status)
}

async function load() {
  loading.value = true
  try {
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page.
    const hostDetail = hostRead<any>('autotest.executions.get', {
      projectId,
      executionId: Number(executionId.value),
    })
    let data: any
    if (hostDetail) {
      data = await hostDetail
    } else {
      const response = await fetch(`/api/projects/${projectId}/executions/${executionId.value}`)
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
      data = await response.json()
    }
    execution.value = data.execution ?? null
    events.value = data.events ?? []
    error.value = ''
  } catch (problem) {
    error.value = String((problem as Error).message ?? problem)
  } finally {
    loading.value = false
  }
}

// 事件里每条都带 caseId；拿它去「跑一次这个用例」，就是一次重跑。
// 命令通道与适配器通道都有，重跑后跳到新生成的执行详情。
const caseId = computed(() => events.value.find((event) => event.caseId)?.caseId ?? '')
const caseIds = computed(() => caseIdsFromEvents(events.value))
// 事件里只有用例编号，头部显示名字更像人话；名字要不到就退回编号。
const caseName = ref('')
async function resolveCaseName(id: string) {
  if (!id) {
    caseName.value = ''
    return
  }
  try {
    const hostCases = hostRead<any>('autotest.cases.list', { projectId })
    const data = hostCases
      ? await hostCases
      : await (await fetch(`/api/projects/${projectId}/cases`)).json()
    const hit = (data?.cases ?? []).find((item: any) => item.id === id)
    caseName.value = hit?.name ?? ''
  } catch {
    caseName.value = ''
  }
}
watch(caseId, (id) => {
  caseName.value = ''
  void resolveCaseName(id)
})
const rerunning = ref(false)

async function rerun() {
  const ids = caseIds.value
  if (!ids.length || rerunning.value) return
  rerunning.value = true
  try {
    // 一次执行覆盖的用例依次重跑（今天一条，旧记录也可能只有编号）；
    // 每条都会生成自己的执行记录，跳到最后一条新的上。
    let lastId: number | undefined
    let lastWord = '完成'
    const maxAttempts = loadRetryBudget()
    for (const id of ids) {
      const body = await runCase(projectId, id, { maxAttempts })
      lastWord = verdictWord(body?.status)
      lastId = newExecutionIds(body).at(-1) ?? lastId
    }
    announce(`已重跑用例：${lastWord}`)
    if (lastId) await router.push(`/project/${projectId}/executions/${lastId}`)
    else await load()
  } catch (problem) {
    error.value = `重跑失败：${(problem as Error).message}`
    announce('重跑失败')
  } finally {
    rerunning.value = false
  }
}

async function cancelRun() {
  cancelling.value = true
  try {
    await hostWriteOr('autotest.executions.cancel', { projectId, executionId: executionId.value }, async () => {
      await fetch(`/api/projects/${projectId}/executions/${executionId.value}/cancel`, { method: 'POST' })
      return null
    })
  } finally {
    cancelling.value = false
    setTimeout(load, 600)
  }
}

// 执行结束时播报一次（读屏用户不用盯着页面等状态变）。
watch(runStatus, (next, previous) => {
  if (previous && next !== previous && next !== 'running') {
    announce(`执行 #${executionId.value} ${labelOf(EXECUTION_STATUS, String(execution.value?.status ?? ''), next)}`)
  }
})

// ---- f：跳到下一个失败步骤（循环） -----------------------------------------
// 一次执行几十个步骤时，失败可能在第 27 条；靠滚轮找太慢。「只看失败」是筛选，
// 这是导航：保留全部步骤，把焦点和视口带到下一条非通过的步骤上（同一口径 s.status !== 'pass'）。
const cursor = ref(-1)

// 头部的「对比上一次」：拿执行列表（新 → 旧）找紧挨着当前这条的前一条。
// 只在进页面/换执行时读一次 —— 跟着 2 秒轮询重读列表没必要。
const previousId = ref('')

// 同一组件里换了一条执行（点重跑 / 从列表进来）要重新拉数据。
watch(executionId, () => {
  cursor.value = -1
  void load()
  void loadPrevious()
})

async function loadPrevious() {
  try {
    const hostExecutions = hostRead<any>('autotest.executions.list', { projectId })
    const data = hostExecutions
      ? await hostExecutions
      : await (await fetch(`/api/projects/${projectId}/executions`)).json()
    previousId.value = previousExecutionId(data?.executions ?? [], executionId.value) ?? ''
  } catch {
    previousId.value = ''
  }
}

function typingTarget(target: EventTarget | null) {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable
}

function jumpToFailure() {
  const list = failedSteps(steps.value)
  if (!list.length) {
    announce('这次执行没有失败步骤')
    return
  }
  const next = cycleIndex(cursor.value, list.length)
  cursor.value = next
  const target = list[next]!
  if (isCollapsed(target.id)) toggleStep(target.id)
  // 长列表里失败步骤往往在折叠区下面，滚到视口中间并把焦点交给步骤头按钮，
  // 键盘用户按回车就能展开/收起它。
  requestAnimationFrame(() => {
    const row = [...document.querySelectorAll<HTMLElement>('[data-step-id]')].find(
      (el) => el.dataset.stepId === target.id,
    )
    if (!row) return
    row.scrollIntoView({ block: 'center' })
    row.querySelector<HTMLButtonElement>('button')?.focus()
  })
  announce(`失败步骤 ${next + 1}/${list.length}：${target.label}（${stepStyle(target.status).label}）`)
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key !== 'f' || event.ctrlKey || event.metaKey || event.altKey) return
  if (typingTarget(event.target)) return
  // 命令面板 / 快捷键表开着时不抢键。
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
  event.preventDefault()
  jumpToFailure()
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
  load()
  void loadPrevious()
  timer = setInterval(() => {
    if (isRunning.value) load()
  }, 2000)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
  if (timer) clearInterval(timer)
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
          <h1 class="mono mt-1 truncate text-[20px] font-medium text-fg">
            {{ execution?.name ?? `执行 #${executionId}` }}
          </h1>
          <p class="num mt-1 text-body text-muted">
            {{ execution?.started_at ?? '' }}
            <span v-if="durationText"> · 耗时 {{ durationText }}</span>
            <span
              v-if="attempt > 1"
              class="ml-1 rounded-[4px] bg-warn-soft px-1.5 py-0.5 text-meta text-warn"
              :title="`失败自动重试的第 ${attempt} 次尝试（同一条用例的兄弟执行在列表里也能看到）`"
            >第 {{ attempt }} 次尝试</span>
          </p>
          <p class="mt-1 flex flex-wrap items-center gap-3 text-meta text-muted-2">
            <router-link
              v-if="caseId"
              :to="`/project/${projectId}/cases`"
              class="text-muted hover:text-accent"
              :title="`用例编号 ${caseId}`"
            >所属用例 {{ caseName || caseId }}</router-link>
            <router-link
              v-if="execution?.plan_id"
              :to="`/project/${projectId}/plans`"
              class="text-muted hover:text-accent"
            >所属计划 {{ execution.plan_id }}</router-link>
            <router-link
              v-if="previousId"
              :to="compareHref(projectId, previousId, executionId)"
              class="text-muted hover:text-accent"
              data-compare-previous
              :title="`把这一次和上一次执行 #${previousId} 并排看：哪些用例变了`"
            >对比上一次 #{{ previousId }} →</router-link>
          </p>
        </div>
        <div class="flex items-center gap-2 pt-5">
          <button
            type="button"
            class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-50"
            :disabled="exporting || !execution"
            :title="exporting ? '正在导出…' : '把这次执行的用例结果导出成 JUnit XML（给 CI 用）'"
            @click="exportJUnit"
          >{{ exporting ? '导出中…' : '导出 JUnit' }}</button>
          <button
            v-if="caseId && !isRunning"
            type="button"
            class="h-8 rounded-[8px] bg-accent-solid px-3 text-meta text-white hover:bg-accent disabled:opacity-50"
            :disabled="rerunning"
            :title="rerunning ? '正在重跑…' : '马上再跑一次这个用例，生成新的执行记录'"
            @click="rerun"
          >{{ rerunning ? '重跑中…' : '重跑此用例' }}</button>
          <Badge :tone="styleOf(EXECUTION_STATUS, String(execution?.status ?? '')).tone">{{ styleOf(EXECUTION_STATUS, String(execution?.status ?? '')).label }}</Badge>
          <Badge
            v-if="verdictKind(verdict)"
            :tone="verdictStyle.tone"
            :title="`失败归因：${verdictStyle.label}${verdictStamp ? `（${verdictStamp}）` : ''}`"
          >{{ verdictStyle.label }}</Badge>
          <button
            v-if="isRunning"
            type="button"
            class="h-8 rounded-[8px] border border-danger-line px-3 text-meta text-danger hover:bg-danger-soft disabled:opacity-50"
            :disabled="cancelling"
            :title="cancelling ? '正在取消这次执行，请稍候' : '终止这条正在跑的记录，已完成的步骤保留'"
            @click="cancelRun"
          >{{ cancelling ? '取消中…' : '取消执行' }}</button>
        </div>
      </header>

      <!-- 读数：通过 / 失败 / 跳过，真断言与骨架分开列 -->
      <div class="mt-5 grid grid-cols-2 divide-line rounded-[12px] border border-line bg-surface md:grid-cols-4 md:divide-x">
        <div class="px-5 py-4">
          <p class="flex items-center gap-1 text-meta text-muted"><Check class="h-3.5 w-3.5 text-success" aria-hidden="true" />通过</p>
          <p class="num mt-1 text-[24px] leading-7 text-success">{{ shownCounts.pass }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="flex items-center gap-1 text-meta text-muted"><X class="h-3.5 w-3.5 text-danger" aria-hidden="true" />失败</p>
          <p class="num mt-1 text-[24px] leading-7" :class="countsReady && counts.fail ? 'text-danger' : 'text-fg'">{{ shownCounts.fail }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="flex items-center gap-1 text-meta text-muted"><Minus class="h-3.5 w-3.5" aria-hidden="true" />跳过</p>
          <p class="num mt-1 text-[24px] leading-7 text-muted">{{ shownCounts.skip }}</p>
        </div>
        <div class="px-5 py-4">
          <p class="text-meta text-muted">覆盖率</p>
          <p class="num mt-1 text-[24px] leading-7 text-fg">真断言 {{ shownCounts.verified }} · 骨架 {{ shownCounts.skip }}</p>
          <p class="num mt-0.5 text-meta text-muted-2">
            跳过计通过不算验过
          </p>
        </div>
      </div>

      <!-- 失败归因：红了是一件事，为什么红是另一件；没人说清的话下回同样的红色还得再猜 -->
      <section
        v-if="showVerdictCard"
        class="mt-3 rounded-[12px] border border-line bg-surface px-5 py-4"
        data-verdict-card
      >
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="text-body font-medium text-fg">失败归因</h2>
          <span
            class="text-meta text-muted-2"
            :title="verdictStamp ? `归因记录时间 ${verdictStamp}` : '还没有人给这次失败下过结论'"
          >{{ verdictKind(verdict) ? `已归因${verdictStamp ? ` · ${verdictStamp}` : ''}` : '还未归因' }}</span>
        </div>
        <fieldset class="mt-3">
          <legend class="sr-only">这次失败属于哪一类</legend>
          <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
            <label
              v-for="kind in verdictKinds"
              :key="kind"
              class="inline-flex cursor-pointer items-center gap-1.5 text-meta"
              :class="draftKind === kind ? 'text-fg' : 'text-muted'"
            >
              <input v-model="draftKind" type="radio" name="failure-verdict" class="h-3.5 w-3.5" :value="kind" />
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
            v-if="verdictKind(verdict)"
            type="button"
            class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-50"
            :disabled="clearingVerdict"
            :title="clearingVerdict ? '正在撤销…' : '把已记录的归因删掉，回到未归因'"
            @click="clearVerdict"
          >{{ clearingVerdict ? '撤销中…' : '撤销归因' }}</button>
        </div>
        <!-- 归因为产品缺陷之后：真开一张缺陷单，或者给出已经开好的那张 -->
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
            :title="filingDefect ? '正在记缺陷单…' : '按这条失败开一张缺陷单（同一条用例再次失败会并进同一张）'"
            @click="fileDefect"
          >{{ filingDefect ? '记录中…' : '记为缺陷单' }}</button>
        </div>
      </section>

      <!-- 技术细节折叠区：执行器 / 通道 / replay / 模型调用这些词不该占主视线 -->
      <details class="group mt-3 rounded-[8px] border border-line bg-surface px-4 py-2 text-meta text-muted-2">
        <summary class="cursor-pointer list-none py-1 text-meta text-muted hover:text-fg">技术详情</summary>
        <dl class="mt-1 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
          <div class="flex gap-2"><dt class="w-20 shrink-0">执行编号</dt><dd class="num">#{{ executionId }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">执行器</dt><dd>{{ execution?.executor || '—' }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">通道</dt><dd class="mono">{{ execution?.channel || '—' }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">开始</dt><dd class="num">{{ execution?.started_at || '—' }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">结束</dt><dd class="num">{{ execution?.finished_at || '—' }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">耗时</dt><dd class="num">{{ durationText || '—' }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">replay 命中</dt><dd>{{ runEnd?.replayHit ? '是' : '否' }}（{{ runEnd?.replayHits ?? 0 }} 次）</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">模型调用</dt><dd>{{ runEnd?.modelCalls ?? 0 }}</dd></div>
          <div class="flex gap-2"><dt class="w-20 shrink-0">事件</dt><dd class="num">{{ events.length }} 条</dd></div>
        </dl>
        <p class="mt-2 border-t border-line-soft pt-2 leading-relaxed">
          replay 命中＝这次执行是否复用了上次的缓存结果；模型调用＝本平台在本地执行，不调用大模型，所以恒为 0。
        </p>
      </details>

      <!-- 步骤 -->
      <section class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex items-center justify-between border-b border-line px-5 py-2">
          <h2 class="text-body font-medium text-fg">执行步骤</h2>
          <div class="flex items-center gap-3">
            <span
              v-if="failedCount > 0"
              class="text-meta text-muted-2"
              title="按 f 在失败步骤之间循环，焦点跟着走"
            >按 <kbd class="mono rounded-[3px] border border-line px-1">f</kbd> 跳下一个失败（{{ failedCount }} 个）</span>
            <span class="num text-meta text-muted-2">{{ events.length }} 条事件</span>
            <button
              class="h-7 rounded-[4px] px-2 text-meta"
              :class="onlyFailed ? 'bg-danger-soft text-danger' : 'text-muted hover:text-fg'"
              @click="onlyFailed = !onlyFailed"
            >只看失败</button>
          </div>
        </div>

        <div
          v-for="s in visibleSteps"
          :key="s.id"
          class="state-bar border-b border-line-soft last:border-b-0"
          :data-tone="stepStyle(s.status).tone"
          :data-step-id="s.id"
          :data-failed="s.status === 'pass' ? undefined : 'true'"
        >
          <button
            class="flex w-full items-center gap-3 px-5 py-2.5 text-left select-none"
            @click="toggleStep(s.id)"
          >
            <span class="min-w-0 flex-1 truncate text-body text-fg">{{ s.label }}</span>
            <Badge :tone="stepStyle(s.status).tone">{{ stepStyle(s.status).label }}</Badge>
            <span v-if="s.detail && isCollapsed(s.id)" class="text-meta text-muted-2">
              {{ detailLines(s.detail).length }} 行
            </span>
            <span class="num w-16 text-right text-meta text-muted-2">
              {{ s.durationMs != null ? `${(s.durationMs / 1000).toFixed(2)}s` : '—' }}
            </span>
          </button>

          <div v-if="s.detail && !isCollapsed(s.id)" class="mx-5 mb-3 overflow-hidden rounded-[8px] border border-line bg-surface-2">
            <div
              v-for="(line, index) in detailLines(s.detail)"
              :key="index"
              class="mono whitespace-pre-wrap px-3 py-0.5 text-meta"
              :class="line.bad ? 'bg-danger-soft font-medium text-danger' : 'text-muted'"
            >{{ line.text || ' ' }}</div>
          </div>
        </div>

        <EmptyState
          v-if="visibleSteps.length === 0"
          class="m-5"
          :title="steps.length ? '这次执行没有失败步骤' : '还没有步骤事件'"
          :hint="steps.length ? '关掉「只看失败」看全部' : '执行刚开始，稍等一下'"
        >
          <template #action>
            <button
              v-if="steps.length"
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="onlyFailed = false"
            >关掉「只看失败」</button>
          </template>
        </EmptyState>
      </section>

      <!-- 失败为 0 且真的跑过（pass）时的收尾：说清这算过，并给下一步（重跑 / 回用例核对） -->
      <EmptyState
        v-if="runStatus === 'pass' && steps.length > 0"
        class="mt-5"
        title="本次执行没有失败项"
        :hint="`${counts.pass} 项通过${counts.skip ? `、${counts.skip} 项跳过（跳过计通过不算验过）` : ''}。想再看一遍就重跑，或回用例页核对断言是否属实。`"
      >
        <template #action>
          <div class="flex flex-wrap items-center gap-2">
            <button
              v-if="caseId && !isRunning"
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3 disabled:opacity-50"
              :disabled="rerunning"
              :title="rerunning ? '正在重跑，等这次跑完' : '把这条用例再跑一遍（生成新的执行记录）'"
              @click="rerun"
            >{{ rerunning ? '重跑中…' : '重跑此用例' }}</button>
            <router-link
              :to="`/project/${projectId}/cases`"
              class="inline-flex h-8 items-center rounded-[8px] px-3 text-meta text-muted hover:bg-surface-3 hover:text-fg"
            >打开用例列表</router-link>
          </div>
        </template>
      </EmptyState>

      <!-- 产物 -->
      <section v-if="artifacts.length" class="mt-5 rounded-[12px] border border-line bg-surface px-5 py-4">
        <h2 class="text-body font-medium text-fg">产物</h2>
        <div class="mt-3 grid gap-3 sm:grid-cols-2 md:grid-cols-3">
          <div v-for="a in artifacts" :key="a.path" class="overflow-hidden rounded-[8px] border border-line">
            <a v-if="isImage(a.path)" :href="fileUrl(a.path)" target="_blank" rel="noreferrer" class="block">
              <img :src="fileUrl(a.path)" :alt="a.path" class="h-32 w-full bg-surface-2 object-cover" />
            </a>
            <div v-else class="flex h-32 items-center justify-center bg-surface-2 text-meta text-muted-2">
              {{ a.kind }}
            </div>
            <div class="border-t border-line-soft px-2 py-1.5">
              <p class="mono truncate text-meta text-fg">{{ a.path?.split(/[\\/]/).pop() }}</p>
              <a :href="fileUrl(a.path)" target="_blank" rel="noreferrer" class="text-meta text-muted hover:text-fg">
                {{ isImage(a.path) ? '打开原图' : '下载' }}
              </a>
            </div>
          </div>
        </div>
      </section>

      <p
        v-if="failure"
        class="mt-5 whitespace-pre-wrap rounded-[8px] px-4 py-3 text-body"
        :class="execution?.status === '已取消' ? 'border border-warn-line bg-warn-soft text-warn' : 'border border-danger-line bg-danger-soft text-danger'"
      >{{ execution?.status === '已取消' ? '结束原因' : execution?.status === '无法执行' ? '未能执行的原因' : '失败原因' }}：{{ failure }}</p>
    </div>
  </div>
</template>
