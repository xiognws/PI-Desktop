<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { RefreshCw } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import { toast } from '@/composables/useToast'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostRead, hostWriteOr } from '@/lib/host'

const route = useRoute()
const projectId = route.params.projectId as string

type Decision = {
  id: string
  run_id: string
  step_id?: string | null
  prompt?: string
  options?: string[]
  created_at?: string
  module?: string
  stage?: string
  run_status?: string
}

const decisions = ref<Decision[]>([])
const loading = ref(false)
const error = useFeedbackRef('error')
const message = useFeedbackRef('success')
const busyId = ref('')

const count = computed(() => decisions.value.length)

function optionLabel(option: string) {
  if (option === 'approve') return '通过'
  if (option === 'reject') return '驳回'
  return option
}

function optionClass(option: string): string {
  if (option === 'reject') return 'border border-line text-fg hover:border-danger hover:text-danger'
  return 'bg-accent-solid text-white hover:bg-accent'
}

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    // 一次拿全项目待办：审批页只关心「现在等我点什么」，不按 run 逐个拉。
    // 桌面端走 host（ADR 0413 step B，同信封）；引擎自托管页 / 走查走原路由。
    const hostPending = hostRead<any>('autotest.pending.list', { projectId, limit: 200 })
    let body: any
    if (hostPending) {
      body = await hostPending
    } else {
      const res = await fetch(`/api/projects/${projectId}/workflow/pending?limit=200`)
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    decisions.value = body?.data?.decisions || []
    error.value = ''
  } catch (e) {
    error.value = `加载待办失败：${(e as Error).message}`
  } finally {
    loading.value = false
  }
}

async function sendDecision(item: Decision, answer: string): Promise<boolean> {
  try {
    await hostWriteOr(
      'autotest.pending.decide',
      { projectId, runId: item.run_id, decisionId: item.id, answer },
      async () => {
        const res = await fetch(
          `/api/projects/${projectId}/workflow/runs/${item.run_id}/pending/${item.id}/decide`,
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
    return true
  } catch (e) {
    message.value = `审批失败：${(e as Error).message}`
    return false
  }
}

async function decide(item: Decision, answer: string) {
  busyId.value = item.id
  message.value = ''
  const ok = await sendDecision(item, answer)
  if (ok) message.value = `已记录：${optionLabel(answer)}`
  busyId.value = ''
  if (ok) await load(true)
}

// ---- 多选与批量处理 --------------------------------------------------------
// 卡点往往成批出现（同一轮里好几个模块一起停下来）。批量动作要确认，
// 因为决定一旦写回，Agent 就会接着往下跑，没有「撤回」按钮。
const selectedIds = ref<string[]>([])
const batchBusy = ref(false)
const pendingBatch = ref<{ answer: 'approve' | 'reject'; count: number } | null>(null)

const selectedDecisions = computed(() =>
  decisions.value.filter((item) => selectedIds.value.includes(item.id)),
)
const allSelected = computed(
  () => decisions.value.length > 0 && decisions.value.every((item) => selectedIds.value.includes(item.id)),
)

function toggleSelect(id: string) {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id)
  } else {
    selectedIds.value = [...selectedIds.value, id]
  }
}

function toggleAll() {
  selectedIds.value = allSelected.value ? [] : decisions.value.map((item) => item.id)
}

// 别的窗口批准掉一条后，轮询会把它从列表里拿掉：选择里也要跟着消失。
watch(decisions, (list) => {
  const alive = new Set(list.map((item) => item.id))
  selectedIds.value = selectedIds.value.filter((id) => alive.has(id))
})

function askBatch(answer: 'approve' | 'reject') {
  if (!selectedDecisions.value.length) return
  pendingBatch.value = { answer, count: selectedDecisions.value.length }
}

async function confirmBatch() {
  const batch = pendingBatch.value
  if (!batch) return
  const target = selectedDecisions.value.slice()
  pendingBatch.value = null
  batchBusy.value = true
  let ok = 0
  for (const item of target) {
    busyId.value = item.id
    if (await sendDecision(item, batch.answer)) ok += 1
  }
  busyId.value = ''
  batchBusy.value = false
  selectedIds.value = []
  await load(true)
  if (ok === target.length) {
    toast.success(`已记录：${target.length} 条${optionLabel(batch.answer)}`)
  } else {
    toast.error(`${ok} / ${target.length} 条已记录，其余失败`)
  }
}

// 10s 轮询：Agent 那边可能在等同一个卡点，用户在别的页面批掉后这里要跟上。
let timer: ReturnType<typeof setInterval> | null = null
onMounted(async () => {
  await load()
  timer = setInterval(() => void load(true), 10_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[900px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">待审批</h1>
          <p class="mt-1 text-body text-muted">
            Agent 跑到需要人拍板的步骤会停在这里。不确认，流水线不会往下走。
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
        <span class="num text-body" :class="count ? 'text-warn' : 'text-fg'">
          {{ count }}<span class="text-muted"> 条等确认</span>
        </span>
        <label v-if="decisions.length > 1" class="flex items-center gap-1.5 text-meta text-muted">
          <input
            type="checkbox"
            class="h-3.5 w-3.5 rounded-[3px]"
            :checked="allSelected"
            @change="toggleAll"
          />
          全选
        </label>
      </div>

      <!-- 批量条 -->
      <div
        v-if="selectedIds.length > 0"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="mono text-meta text-accent">已选 {{ selectedIds.length }} 条</span>
        <button
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '处理中，请稍候' : '对选中的卡点逐条记录通过'"
          @click="askBatch('approve')"
        >批量通过</button>
        <button
          class="text-meta text-danger hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '处理中，请稍候' : '对选中的卡点逐条记录驳回'"
          @click="askBatch('reject')"
        >批量驳回</button>
        <button class="ml-auto text-meta text-muted hover:text-fg" @click="selectedIds = []">清空选择</button>
      </div>

      <div v-if="decisions.length" class="mt-5 space-y-4">
        <article
          v-for="item in decisions"
          :key="item.id"
          class="rounded-[12px] border border-warn-line bg-surface px-5 py-4"
        >
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :aria-label="`选择待审批 ${item.stage || item.id}`"
              :checked="selectedIds.includes(item.id)"
              @change="toggleSelect(item.id)"
            />
            <span class="h-3 w-[3px] bg-warn"></span>
            <span class="text-body text-fg">人工卡点 · {{ item.stage || '未标阶段' }}</span>
            <span class="mono text-meta text-muted-2">{{ item.run_id }}</span>
            <Badge v-if="item.module" tone="neutral">{{ item.module }}</Badge>
            <span class="num ml-auto text-meta text-muted-2">{{ item.created_at || '' }}</span>
          </div>

          <p class="mt-3 whitespace-pre-wrap text-body leading-6 text-fg">
            {{ item.prompt || '是否继续？' }}
          </p>

          <div class="mt-4 flex flex-wrap items-center gap-2">
            <button
              v-for="option in (item.options && item.options.length ? item.options : ['approve', 'reject'])"
              :key="option"
              class="h-8 rounded-[8px] px-3 text-body disabled:opacity-40"
              :class="optionClass(option)"
              :disabled="busyId === item.id"
              @click="decide(item, option)"
            :title="busyId === item.id ? '处理中，请稍候' : undefined">{{ optionLabel(option) }}</button>
            <router-link
              :to="`/project/${projectId}/runs?run=${item.run_id}`"
              class="ml-auto text-meta text-muted hover:text-fg"
            >查这个 run 的步骤 →</router-link>
          </div>
        </article>
      </div>

      <EmptyState
        v-else
        class="mt-5"
        title="没有待审批的卡点"
        hint="Agent 跑到需要人确认的步骤时，这里会出现一条"
      >
        <template #action>
          <router-link
            :to="`/project/${projectId}/runs`"
            class="inline-flex h-8 items-center rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
          >看运行记录</router-link>
        </template>
      </EmptyState>
    </div>

    <ConfirmDialog
      :open="pendingBatch !== null"
      :title="pendingBatch ? `${pendingBatch.answer === 'approve' ? '通过' : '驳回'} ${pendingBatch.count} 个卡点？` : ''"
      body="决定会立刻写回对应的 run，Agent 接着往下跑；选中的这几种处理方式没有撤回按钮。"
      :confirm-label="pendingBatch ? `${pendingBatch.answer === 'approve' ? '通过' : '驳回'} ${pendingBatch.count} 个` : ''"
      :tone="pendingBatch?.answer === 'reject' ? 'danger' : 'default'"
      @confirm="confirmBatch"
      @cancel="pendingBatch = null"
    />
  </div>
</template>
