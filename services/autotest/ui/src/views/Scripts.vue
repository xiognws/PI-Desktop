<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Plus, Play } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import DataTable from '@/components/DataTable.vue'
import TableDisplayOptions from '@/components/TableDisplayOptions.vue'
import type { DataColumn } from '@/components/dataTable'
import { useTablePrefs } from '@/composables/useTablePrefs'
import { toast } from '@/composables/useToast'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostRead, hostWriteOr } from '@/lib/host'
import { SCRIPT_STATE, styleOf } from '@/lib/status'

const route = useRoute()
const router = useRouter()
const projectId = route.params.projectId as string

const scripts = ref<any[]>([])
const runningIds = ref<string[]>([])
const message = useFeedbackRef('success')
const error = useFeedbackRef('error')
// 断言覆盖：骨架脚本执行也是绿的，所以「多少个脚本真在验」要单独显示
const coverage = ref({ asserted: 0, skeleton: 0 })

async function loadScripts() {
  try {
    // Host read in the desktop shell (ADR 0413 step B): same rows, same totals
    // as the route; the fetch stays for the engine-served page.
    const hostScripts = hostRead<any>('autotest.scripts.list', { projectId })
    const data = hostScripts
      ? await hostScripts
      : await (await fetch(`/api/projects/${projectId}/scripts`)).json()
    scripts.value = data.scripts || []
    coverage.value = { asserted: data.asserted_total ?? 0, skeleton: data.skeleton_total ?? 0 }
  } catch (e) {
    console.error('加载脚本失败', e)
  }
}

// 运行脚本：走 /scripts/{id}/run?background=true，执行行随后在「执行」页出现。
// 这个按钮以前没有 @click，脚本卡片上写着「运行」却点不动。
async function runScript(s: any, quiet = false): Promise<boolean> {
  if (runningIds.value.includes(s.id)) return false
  runningIds.value = [...runningIds.value, s.id]
  if (!quiet) {
    message.value = ''
    error.value = ''
  }
  try {
    await hostWriteOr('autotest.scripts.run', { projectId, scriptId: s.id, background: true }, async () => {
      const res = await fetch(
        `/api/projects/${projectId}/scripts/${s.id}/run?background=true`,
        { method: 'POST' },
      )
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}))
        throw new Error(detail.detail || `${res.status} ${res.statusText}`)
      }
      return res.json()
    })
    if (quiet) return true
    message.value = `${s.name} 已开始执行，进度见「执行」页`
    await loadScripts()
    return true
  } catch (e) {
    if (quiet) toast.error(`${s.name} 执行失败：${(e as Error).message}`)
    else error.value = `执行失败：${(e as Error).message}`
    return false
  } finally {
    runningIds.value = runningIds.value.filter(x => x !== s.id)
  }
}

// ---- 多选与批量动作 --------------------------------------------------------
const selectedIds = ref<string[]>([])
const batchBusy = ref(false)
const allSelected = computed(
  () => scripts.value.length > 0 && scripts.value.every((s) => selectedIds.value.includes(s.id)),
)
const someSelected = computed(() => selectedIds.value.length > 0 && !allSelected.value)

function toggleSelect(id: string) {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id)
  } else {
    selectedIds.value = [...selectedIds.value, id]
  }
}

function toggleAll() {
  if (allSelected.value) {
    selectedIds.value = []
    return
  }
  selectedIds.value = scripts.value.map((s) => s.id)
}

// 批量运行：门禁未过的跳过（和单个按钮同一道闸门），其余依次投递。
async function runSelected() {
  const picked = scripts.value.filter((s) => selectedIds.value.includes(s.id))
  if (!picked.length) return
  const runnable = picked.filter((s) => gateOf(s.id).state !== 'fail')
  const blocked = picked.length - runnable.length
  if (!runnable.length) {
    toast.error('选中的脚本门禁未过，先过门禁再运行')
    return
  }
  batchBusy.value = true
  let ok = 0
  for (const s of runnable) {
    if (await runScript(s, true)) ok += 1
  }
  batchBusy.value = false
  await loadScripts()
  if (ok === runnable.length && !blocked) {
    toast.success(`已开始执行 ${ok} 个脚本，进度见「执行」页`)
  } else if (ok) {
    toast.error(`${ok} 个已开始执行，${picked.length - ok} 个未执行${blocked ? '（门禁未过）' : ''}`)
  } else {
    toast.error('批量执行失败，没有脚本开始执行')
  }
  selectedIds.value = []
}

// 批量校验：逐个静态检查，最后给一句汇总，逐条的详情留在各自行上。
async function checkSelected() {
  const picked = scripts.value.filter((s) => selectedIds.value.includes(s.id))
  if (!picked.length) return
  batchBusy.value = true
  for (const s of picked) await checkScript(s)
  batchBusy.value = false
  const failed = picked.filter((s) => gateOf(s.id).state === 'fail').length
  if (failed) toast.error(`${failed} / ${picked.length} 个脚本有检查问题，看各自行上的说明`)
  else toast.success(`${picked.length} 个脚本静态检查通过`)
}

// 新建脚本：建一个空脚本并直接进编辑器。名称按已有数量递增，避免重名覆盖。
const creating = ref(false)
async function createScript() {
  if (creating.value) return
  creating.value = true
  const name = `script_${scripts.value.length + 1}.py`
  try {
    const payload = { name, language: 'python', content: '' }
    const created = await hostWriteOr<any>('autotest.scripts.create', { projectId, script: payload }, async () => {
      const res = await fetch(`/api/projects/${projectId}/scripts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
      return res.json()
    })
    router.push(`/project/${projectId}/scripts/${created.id}/edit`)
  } catch (e) {
    error.value = `新建脚本失败：${(e as Error).message}`
  } finally {
    creating.value = false
  }
}

onMounted(() => {
  loadScripts()
})

function openEdit(s: any) {
  router.push(`/project/${projectId}/scripts/${s.id}/edit`)
}

// ---- 门禁：脚本没过 gate 不许执行 ----------------------------------------
// 后端有 /scripts/{id}/check（静态检查）和 /scripts/{id}/gate（门禁判定），
// 但界面上没有入口，等于「未过门禁不得执行」这条硬约束只写在工具里。这里把
// 两个动作放出来，并把结果记在卡片上；gate 没过时「运行」直接置灰。

type GateState = { state: 'idle' | 'checking' | 'gating' | 'ok' | 'fail'; detail: string }
const gates = ref<Record<string, GateState>>({})

function gateOf(id: string): GateState {
  return gates.value[id] ?? { state: 'idle', detail: '' }
}

async function checkScript(s: any) {
  gates.value[s.id] = { state: 'checking', detail: '检查中…' }
  try {
    const body = await hostWriteOr<any>(
      'autotest.scripts.check',
      { projectId, scriptId: s.id },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/scripts/${s.id}/check`, {
          method: 'POST',
        })
        const parsed = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(parsed?.detail || `HTTP ${res.status}`)
        return parsed
      },
    ) as any
    const count = Number(body?.errorCount ?? body?.errors?.length ?? 0)
    const firstError = (body?.errors || [])[0]
    const unavailable = body?.unavailable ? `（${body.unavailable}）` : ''
    gates.value[s.id] = {
      state: count > 0 ? 'fail' : 'ok',
      detail: count > 0
        ? `${count} 处问题：${typeof firstError === 'string' ? firstError : JSON.stringify(firstError)}`
        : `静态检查通过${unavailable}`,
    }
  } catch (e) {
    gates.value[s.id] = { state: 'fail', detail: `检查失败：${(e as Error).message}` }
  }
}

async function runGate(s: any) {
  gates.value[s.id] = { state: 'gating', detail: '判定中…' }
  try {
    const body = await hostWriteOr<any>(
      'autotest.scripts.gate',
      { projectId, scriptId: s.id },
      async () => {
        const res = await fetch(`/api/projects/${projectId}/scripts/${s.id}/gate`, { method: 'POST' })
        const parsed = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(parsed?.detail || `HTTP ${res.status}`)
        return parsed
      },
    )
    const ok = body?.ok === true
    const failures = (body?.failures || []) as unknown[]
    gates.value[s.id] = {
      state: ok ? 'ok' : 'fail',
      detail: ok ? '门禁通过，可以执行' : `门禁未过：${failures.map(f => (typeof f === 'string' ? f : JSON.stringify(f))).join('；')}`,
    }
    await loadScripts()
  } catch (e) {
    gates.value[s.id] = { state: 'fail', detail: `门禁失败：${(e as Error).message}` }
  }
}

const columns: DataColumn[] = [
  { key: 'select', label: '选择', width: '44px' },
  { key: 'name', label: '脚本' },
  { key: 'assertion', label: '断言', width: '120px' },
  { key: 'gate', label: '门禁', width: '168px' },
  { key: 'case', label: '关联用例' },
  { key: 'actions', label: '操作', width: '272px', align: 'right' },
]

const {
  hidden: tableHidden,
  density: tableDensity,
  visibleColumns: tableColumns,
  toggleColumn,
  setDensity,
} = useTablePrefs('scripts', columns)

function assertionTone(s: any) {
  return styleOf(SCRIPT_STATE, s.assertion_state ?? 'missing').tone
}

function assertionLabel(s: any): string {
  if (s.assertion_state === 'asserted') return `真断言 ${s.assert_count}`
  return styleOf(SCRIPT_STATE, s.assertion_state ?? 'missing').label
}

function gateLabel(id: string) {
  const state = gateOf(id).state
  if (state === 'ok') return '门禁通过'
  if (state === 'fail') return '门禁未过'
  if (state === 'checking') return '检查中…'
  if (state === 'gating') return '判定中…'
  return '未过门禁'
}
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1200px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">脚本</h1>
          <p class="mt-1 text-body text-muted">
            每条用例一个 pytest 文件。骨架执行只会跳过，补上断言的脚本才会真的判定。
          </p>
        </div>
        <button
          class="flex h-9 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3"
          @click="createScript"
        >
          <Plus class="h-4 w-4" /> 新建脚本
        </button>
      </header>

      <div class="mt-5 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-line bg-surface px-5 py-3">
        <span class="mono text-body text-fg">{{ scripts.length }}<span class="text-muted"> 个</span></span>
        <span class="mono text-meta text-success">真断言 {{ coverage.asserted }}</span>
        <span class="mono text-meta text-warn">骨架 {{ coverage.skeleton }}</span>
        <TableDisplayOptions
          class="ml-auto"
          :columns="columns"
          :hidden="tableHidden"
          :density="tableDensity"
          @toggle-column="toggleColumn"
          @set-density="setDensity"
        />
      </div>

      <!-- 批量条：和用例页同一套样式，只有选中时才出现 -->
      <div
        v-if="selectedIds.length > 0"
        class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[8px] border border-accent-line bg-accent-soft px-4 py-2"
      >
        <span class="mono text-meta text-accent">已选 {{ selectedIds.length }} 个</span>
        <button
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '处理中，请稍候' : '依次执行选中的脚本（门禁未过的会被跳过）'"
          @click="runSelected"
        >批量运行</button>
        <button
          class="text-meta text-fg hover:underline disabled:opacity-40"
          :disabled="batchBusy"
          :title="batchBusy ? '处理中，请稍候' : '对选中的脚本逐个跑静态检查'"
          @click="checkSelected"
        >批量校验</button>
        <button class="ml-auto text-meta text-muted hover:text-fg" @click="selectedIds = []">清空选择</button>
      </div>

      <div class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <DataTable
          :columns="tableColumns"
          :rows="scripts"
          row-key="id"
          caption="脚本"
          :density="tableDensity"
          :tone="(row: any) => assertionTone(row)"
        >
          <template #head-select>
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              aria-label="选择全部脚本"
              :checked="allSelected"
              :indeterminate="someSelected"
              :disabled="!scripts.length"
              :title="scripts.length ? '选择全部脚本' : '还没有脚本可选'"
              @change="toggleAll"
            />
          </template>

          <template #cell-select="{ row }">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 rounded-[3px]"
              :aria-label="`选择脚本 ${row.name}`"
              :checked="selectedIds.includes(row.id)"
              @change="toggleSelect(row.id)"
            />
          </template>

          <template #cell-name="{ row }">
            <div class="min-w-0">
              <p class="mono truncate text-body text-fg">{{ row.name }}</p>
              <p class="mono truncate text-meta text-muted-2">{{ row.language }} · {{ row.status }}</p>
            </div>
          </template>

          <template #cell-assertion="{ row }">
            <Badge :tone="assertionTone(row)">{{ assertionLabel(row) }}</Badge>
          </template>

          <template #cell-gate="{ row }">
            <div class="min-w-0">
              <span class="text-meta" :class="gateOf(row.id).state === 'fail' ? 'text-danger' : 'text-muted'">
                {{ gateLabel(row.id) }}
              </span>
              <p v-if="gateOf(row.id).detail" class="mt-0.5 text-meta leading-4 text-muted-2">
                {{ gateOf(row.id).detail }}
              </p>
            </div>
          </template>

          <template #cell-case="{ row }">
            <div class="min-w-0">
              <p class="mono truncate text-meta" :class="row.case_missing ? 'text-warn' : 'text-muted'">
                {{ row.case_id || '未关联' }}
              </p>
              <p v-if="row.case_missing" class="mt-0.5 text-meta leading-4 text-warn">
                用例已删除，结果对不回需求；重新设计用例后确认是否重出
              </p>
            </div>
          </template>

          <template #cell-actions="{ row }">
            <div class="flex items-center justify-end gap-1">
              <button
                class="h-8 rounded-[8px] px-2 text-body text-muted hover:bg-surface-3 hover:text-fg"
                @click="openEdit(row)"
              >编辑</button>
              <button
                class="h-8 rounded-[8px] px-2 text-body text-muted hover:bg-surface-3 hover:text-fg disabled:opacity-40"
                :disabled="gateOf(row.id).state === 'checking' || gateOf(row.id).state === 'gating'"
                :title="gateOf(row.id).state === 'checking' || gateOf(row.id).state === 'gating' ? '处理中，请稍候' : '跑静态检查，看有没有语法/命名问题'"
                @click="checkScript(row)"
              >校验</button>
              <button
                class="h-8 rounded-[8px] px-2 text-body text-muted hover:bg-surface-3 hover:text-fg disabled:opacity-40"
                :disabled="gateOf(row.id).state === 'checking' || gateOf(row.id).state === 'gating'"
                :title="gateOf(row.id).state === 'checking' || gateOf(row.id).state === 'gating' ? '处理中，请稍候' : '判定是否允许执行'"
                @click="runGate(row)"
              >过门禁</button>
              <button
                class="flex h-8 items-center gap-2 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
                :disabled="runningIds.includes(row.id) || gateOf(row.id).state === 'fail'"
                :title="gateOf(row.id).state === 'fail' ? '门禁未过，先修脚本再过门禁' : '后台执行这条脚本，进度见「执行」页'"
                @click="runScript(row)"
              >
                <Play class="h-3.5 w-3.5" aria-hidden="true" />
                {{ runningIds.includes(row.id) ? '执行中' : '运行' }}
              </button>
            </div>
          </template>
        </DataTable>

        <EmptyState
          v-if="scripts.length === 0"
          class="m-5"
          title="还没有脚本"
          hint="先到「流水线」第 ⑤ 步生成，或点右上角新建一个空脚本自己写"
        >
          <template #action>
            <button
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              :disabled="creating"
              :title="creating ? '正在创建脚本，等这一条建完' : '新建一个空脚本，自己写断言'"
              @click="createScript"
            >{{ creating ? '新建中…' : '新建脚本' }}</button>
          </template>
        </EmptyState>
      </div>
    </div>
  </div>
</template>
