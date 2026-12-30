<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { RefreshCw, Plug } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import { useFeedbackRef } from '@/composables/useFeedbackRef'
import { hostWriteOr } from '@/lib/host'
import { mergeDrafts, type StageDraftLike } from '@/lib/stageDrafts'

const route = useRoute()
const projectId = route.params.projectId as string

type Adapter = { stage: string; kind: string; target: string; args: string[]; timeout_s: number }
type Stage = {
  stage: string
  label: string
  contract: string
  adapter: Adapter
  manual: Record<string, unknown> | null
}

type Draft = StageDraftLike

const stages = ref<Stage[]>([])
const drafts = ref<Record<string, Draft>>({})
// 上一次从服务端读回来的草稿原样：用来分辨「用户改过」与「没动过」，见 lib/stageDrafts。
const baselineDrafts = ref<Record<string, Draft>>({})
const loading = ref(false)
const busy = ref('')
const error = useFeedbackRef('error')
const message = useFeedbackRef('success')

// 阶段提示词：每个阶段的规则可以直接改，改的是这个项目自己的那份（存项目库），
// 改完的 ref 会变成 `…+local`，输出里能看出是按人工规则跑的。
type PromptItem = { stage: string; id: string; version: string; ref: string; source: string }
type PromptBody = { stage: string; ref: string; source: string; builtin_ref: string; body: string }
const prompts = ref<PromptItem[]>([])
const promptBodies = ref<Record<string, PromptBody>>({})
const promptDrafts = ref<Record<string, string>>({})
const promptOpen = ref<Record<string, boolean>>({})
const promptBusy = ref('')

async function loadPrompts() {
  try {
    const response = await fetch(`/api/projects/${projectId}/workflow/prompts`)
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`)
    prompts.value = body?.data?.prompts || []
  } catch (e) {
    message.value = `加载提示词列表失败：${(e as Error).message}`
  }
}

async function openPrompt(stage: string) {
  promptBusy.value = `${stage}:load`
  try {
    const response = await fetch(`/api/projects/${projectId}/workflow/prompts/${stage}`)
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`)
    const current: PromptBody = body?.data?.prompt
    promptBodies.value[stage] = current
    promptDrafts.value[stage] = current.body
    promptOpen.value[stage] = true
  } catch (e) {
    message.value = `加载「${stage}」提示词失败：${(e as Error).message}`
  } finally {
    promptBusy.value = ''
  }
}

async function savePrompt(stage: string, bodyText: string | null) {
  promptBusy.value = `${stage}:save`
  message.value = ''
  try {
    const saved = await hostWriteOr<any>(
      'autotest.prompts.save',
      { projectId, stage, body: bodyText },
      async () => {
        const response = await fetch(`/api/projects/${projectId}/workflow/prompts/${stage}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ body: bodyText }),
        })
        const parsed = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(parsed?.detail || `HTTP ${response.status}`)
        return parsed
      },
    )
    message.value = saved?.summary || `「${stage}」提示词已更新`
    await loadPrompts()
    if (promptOpen.value[stage]) await openPrompt(stage)
  } catch (e) {
    message.value = `保存提示词失败：${(e as Error).message}`
  } finally {
    promptBusy.value = ''
  }
}

function makeDraft(stage: Stage): Draft {
  return {
    kind: stage.adapter.kind,
    target: stage.adapter.target,
    tool: (stage.adapter.args && stage.adapter.args[0]) || '',
    timeout_s: stage.adapter.timeout_s || 120,
    manualText: stage.manual ? JSON.stringify(stage.manual, null, 2) : '',
  }
}

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    const response = await fetch(`/api/projects/${projectId}/workflow/stages`)
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(body?.detail || `HTTP ${response.status}`)
    const loaded: Stage[] = body?.data?.stages || []
    const fresh: Record<string, Draft> = {}
    for (const stage of loaded) fresh[stage.stage] = makeDraft(stage)
    // 保存后的静默重读：用户在这一瞬改过的格子保持原样（不冲掉正在编辑的接入方式），
    // 没改过的取服务端值；显式点「刷新」仍按服务端原样重置。
    drafts.value = quiet ? mergeDrafts(drafts.value, baselineDrafts.value, fresh) : fresh
    baselineDrafts.value = fresh
    stages.value = loaded
    error.value = ''
  } catch (e) {
    error.value = `加载步骤失败：${(e as Error).message}`
  } finally {
    loading.value = false
  }
}

async function saveAdapter(stage: Stage) {
  const draft = drafts.value[stage.stage]
  if (!draft) return
  busy.value = `${stage.stage}:adapter`
  message.value = ''
  try {
    const adapter = {
      kind: draft.kind,
      target: draft.target,
      args: draft.kind === 'mcp' ? [draft.tool] : [],
      timeout_s: draft.timeout_s,
    }
    const saved = await hostWriteOr<any>(
      'autotest.stages.saveAdapter',
      { projectId, stage: stage.stage, adapter },
      async () => {
        const response = await fetch(
          `/api/projects/${projectId}/workflow/stages/${stage.stage}/adapter`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(adapter),
          },
        )
        const parsed = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(parsed?.detail || `HTTP ${response.status}`)
        return parsed
      },
    )
    message.value = saved?.summary || `「${stage.label}」已保存`
    await load(true)
  } catch (e) {
    message.value = `保存失败：${(e as Error).message}`
  } finally {
    busy.value = ''
  }
}

async function saveManual(stage: Stage) {
  const draft = drafts.value[stage.stage]
  if (!draft) return
  busy.value = `${stage.stage}:manual`
  message.value = ''
  try {
    let payload: unknown = null
    const text = draft.manualText.trim()
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error('手工结果必须是合法的 JSON')
      }
    }
    const saved = await hostWriteOr<any>(
      'autotest.stages.saveManual',
      { projectId, stage: stage.stage, payload },
      async () => {
        const response = await fetch(
          `/api/projects/${projectId}/workflow/stages/${stage.stage}/manual`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ payload }),
          },
        )
        const parsed = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(parsed?.detail || `HTTP ${response.status}`)
        return parsed
      },
    )
    message.value = saved?.summary || `「${stage.label}」手工结果已保存`
    await load(true)
  } catch (e) {
    message.value = `保存手工结果失败：${(e as Error).message}`
  } finally {
    busy.value = ''
  }
}

const kindLabel = (kind: string) =>
  kind === 'command'
    ? '我的命令'
    : kind === 'http'
      ? 'HTTP 服务'
      : kind === 'mcp'
        ? 'MCP 工具'
        : kind === 'manual'
          ? '手工结果'
          : '内置'
const kindIsExternal = (kind: string) => kind === 'command' || kind === 'http' || kind === 'mcp'

onMounted(async () => {
  await load()
  await loadPrompts()
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[960px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">步骤接入</h1>
          <p class="mt-1 text-body text-muted">
            某一步不适合当前测试项时，把这一步交给你自己的命令或手工结果；下游照常跑。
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

      <div class="mt-5 space-y-4">
        <article v-for="stage in stages.filter((item) => drafts[item.stage])" :key="stage.stage" class="rounded-[12px] border border-line bg-surface px-5 py-4">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Plug class="h-4 w-4 text-muted" />
            <span class="text-[14px] text-fg">{{ stage.label }}</span>
            <span class="mono text-meta text-muted-2">{{ stage.stage }}</span>
            <Badge :tone="stage.adapter.kind !== 'builtin' ? 'warn' : 'neutral'">
              {{ kindLabel(stage.adapter.kind) }}
            </Badge>
            <span v-if="stage.manual" class="text-meta text-muted">已有手工结果</span>
          </div>
          <p class="mono mt-2 text-meta text-muted">{{ stage.contract }}</p>

          <div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-4">
            <label class="text-meta text-muted">
              接入方式
              <select
                v-model="drafts[stage.stage].kind"
                class="mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg"
              >
                <option value="builtin">内置</option>
                <option value="command">我的命令</option>
                <option value="http">HTTP 服务</option>
                <option value="mcp">MCP 工具</option>
                <option value="manual">手工结果</option>
              </select>
            </label>
            <label class="text-meta text-muted md:col-span-2">
              {{ drafts[stage.stage].kind === 'mcp' || drafts[stage.stage].kind === 'http' ? '服务地址（http://…，POST JSON 收、JSON 回）' : '命令（stdin 收 JSON，stdout 回 JSON）' }}
              <input
                v-model="drafts[stage.stage].target"
                class="mono mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg disabled:opacity-40"
                :disabled="!kindIsExternal(drafts[stage.stage].kind)"
                :title="kindIsExternal(drafts[stage.stage].kind) ? '这一步要调的外部入口' : '只有「我的命令 / HTTP 服务 / MCP 工具」才需要填命令或服务地址'"
                :placeholder="drafts[stage.stage].kind === 'command' ? 'python scripts/my_step.py' : 'http://127.0.0.1:9100/mcp'"
              />
            </label>
            <label class="text-meta text-muted">
              超时（秒）
              <input
                v-model.number="drafts[stage.stage].timeout_s"
                type="number"
                min="1"
                max="3600"
                class="num mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg disabled:opacity-40"
                :disabled="!kindIsExternal(drafts[stage.stage].kind)"
                :title="kindIsExternal(drafts[stage.stage].kind) ? '这一步最多等多久，超时按失败算' : '内置步骤没有可配的超时'"
              />
            </label>
            <label v-if="drafts[stage.stage].kind === 'mcp'" class="text-meta text-muted">
              MCP 工具名（args[0]）
              <input
                v-model="drafts[stage.stage].tool"
                class="mono mt-1 h-8 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 text-body text-fg"
                placeholder="run_case"
              />
            </label>
          </div>
          <div class="mt-3 flex items-center gap-2">
            <button
              class="h-8 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
              :disabled="busy === `${stage.stage}:adapter`"
              @click="saveAdapter(stage)"
            :title="busy === `${stage.stage}:adapter` ? '处理中，请稍候' : undefined">保存接入方式</button>
          </div>

          <div v-if="drafts[stage.stage].kind === 'manual'" class="mt-4 border-t border-line pt-3">
            <label class="text-meta text-muted">
              手工结果（JSON，留空＝清除）
              <textarea
                v-model="drafts[stage.stage].manualText"
                rows="4"
                class="mono mt-1 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 py-1 text-meta text-fg"
                placeholder='{"status": "pass", "message": "手工判定"}'
              ></textarea>
            </label>
            <div class="mt-2 flex items-center gap-2">
              <button
                class="h-8 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:border-accent hover:text-accent disabled:opacity-40"
                :disabled="busy === `${stage.stage}:manual`"
                @click="saveManual(stage)"
              :title="busy === `${stage.stage}:manual` ? '处理中，请稍候' : undefined">保存手工结果</button>
            </div>
          </div>
        </article>
      </div>

      <section class="mt-8">
        <h2 class="text-[15px] font-medium text-fg">阶段提示词</h2>
        <p class="mt-1 text-meta text-muted">
          每个阶段按哪份规则产出，在这里看得见也能改。改完存的是本项目的副本（ref 变成
          <span class="mono">…+local</span>），改回内置用「恢复内置」。
        </p>
        <div v-if="prompts.length" class="mt-3 space-y-3">
          <article
            v-for="item in prompts"
            :key="item.stage"
            class="rounded-[12px] border border-line bg-surface px-5 py-4"
          >
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span class="text-body text-fg">{{ item.stage }}</span>
              <span class="mono text-meta text-muted-2">{{ item.ref }}</span>
              <Badge :tone="item.source === 'local' ? 'warn' : 'neutral'">
                {{ item.source === 'local' ? '项目自改' : '内置' }}
              </Badge>
              <button
                class="ml-auto h-8 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:border-accent hover:text-accent disabled:opacity-40"
                :disabled="promptBusy === `${item.stage}:load`"
                :title="promptBusy === `${item.stage}:load` ? '正在读取提示词，请稍候' : '查看并修改这一步的提示词（只影响本项目）'"
                @click="openPrompt(item.stage)"
              >{{ promptOpen[item.stage] ? '刷新' : '查看/编辑' }}</button>
            </div>

            <div v-if="promptOpen[item.stage] && promptDrafts[item.stage] !== undefined" class="mt-3 border-t border-line pt-3">
              <p v-if="promptBodies[item.stage]" class="mono text-micro text-muted-2">
                当前 {{ promptBodies[item.stage].ref }} ← 内置 {{ promptBodies[item.stage].builtin_ref }}
              </p>
              <textarea
                v-model="promptDrafts[item.stage]"
                rows="10"
                class="mono mt-2 w-full rounded-[8px] border border-line-strong bg-surface-2 px-2 py-1 text-meta text-fg"
              ></textarea>
              <div class="mt-2 flex flex-wrap items-center gap-2">
                <button
                  class="h-8 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
                  :disabled="promptBusy === `${item.stage}:save`"
                  :title="promptBusy === `${item.stage}:save` ? '正在保存，请稍候' : '保存为本项目专用提示词，这一步生成时优先用它'"
                  @click="savePrompt(item.stage, promptDrafts[item.stage])"
                >保存本项目规则</button>
                <button
                  class="h-8 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:border-accent hover:text-accent disabled:opacity-40"
                  :disabled="promptBusy === `${item.stage}:save` || promptBodies[item.stage]?.source !== 'local'"
                  :title="promptBodies[item.stage]?.source !== 'local' ? '当前用的就是内置提示词，无需恢复' : (promptBusy === `${item.stage}:save` ? '正在保存，请稍候' : '丢弃本项目改动，回到内置提示词')"
                  @click="savePrompt(item.stage, null)"
                >恢复内置</button>
              </div>
            </div>
          </article>
        </div>
        <p v-else class="mt-3 text-meta text-muted">还没有读到提示词目录。</p>
      </section>
    </div>
  </div>
</template>
