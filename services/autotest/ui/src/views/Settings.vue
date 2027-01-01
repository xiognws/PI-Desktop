<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { Save, Plug, Settings2, RefreshCw, Download, Upload, AlertTriangle } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'

const activeTab = ref('system')
const tabs = [
  { id: 'mcp', name: 'MCP 插件', icon: Plug },
  { id: 'system', name: '系统', icon: Settings2 },
]

// 这一页过去有四块写死的假配置：一个长安内部大模型的 baseUrl 和一个截断的
// apiKey、一套 Hindsight 记忆参数、七个 Agent 角色的 temperature、以及一个对话
// 设置。它们没有后端，也没有任何代码读它们 —— 平台侧不装模型层（模型由桌面端
// Agent 通过 pi.agent.complete 提供）。留下可编辑的假表单比留空更危险：用户会
// 以为改了就生效。现在这一页只显示真实存在、且真实生效的东西。

const DEFAULT_FRAMEWORK_REPO_URL =
  'ssh://gaia.changan.com.cn:30022/changan/changankeji/BSW/hardware_integration_test/ComTestTool.git'
const MERGE_HINT = '请在会话中让 Agent 合并后确认'

type Tone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger'

type Runtime = {
  healthy?: boolean
  workspace?: string
  python?: string
  backend_port?: number
  agents?: { id: string; name?: string }[]
  frameworkRepoUrl?: string
  frameworkRepoPath?: string
  frameworkRepoStatus?: string
  frameworkRepoHead?: string
  e2eCdpEndpoint?: string
}

// 后端状态值可能扩展；未收录的值原样显示，只把颜色降为中性，不隐藏信息。
const STATUS_META: Record<string, { label: string; tone: Tone }> = {
  missing: { label: '未下载', tone: 'danger' },
  ready: { label: '就绪', tone: 'success' },
  synced: { label: '已同步', tone: 'success' },
  outdated: { label: '待更新', tone: 'warn' },
  out_of_sync: { label: '待更新', tone: 'warn' },
  error: { label: '异常', tone: 'danger' },
}
function statusMeta(status?: string): { label: string; tone: Tone } {
  return STATUS_META[status ?? ''] ?? { label: status || '未知', tone: 'neutral' }
}

// /api/framework/repo/* 的响应形状由后端决定；这里只做保守的归一化读取，
// 不假设具体 schema，也不把未知字段当成成功。
type JsonObject = Record<string, unknown>
function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' ? (value as JsonObject) : {}
}
function detailObject(payload: unknown): JsonObject {
  const outer = asObject(payload)
  const detail = outer.detail
  return detail && typeof detail === 'object' ? (detail as JsonObject) : outer
}
function pickMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'string') return payload || fallback
  const outer = asObject(payload)
  const detail = outer.detail
  if (typeof detail === 'string') return detail || fallback
  const src = detail && typeof detail === 'object' ? (detail as JsonObject) : outer
  for (const key of ['message', 'conflict', 'detail', 'error']) {
    const value = src[key]
    if (typeof value === 'string' && value) return value
  }
  return fallback
}
function isMergeRequired(payload: unknown): boolean {
  if (typeof payload === 'string') return payload.includes('MERGE_REQUIRED')
  for (const obj of [asObject(payload), detailObject(payload)]) {
    for (const key of ['code', 'error', 'reason']) {
      if (obj[key] === 'MERGE_REQUIRED') return true
    }
  }
  return pickMessage(payload, '').includes('MERGE_REQUIRED')
}
function conflictInfo(payload: unknown): string {
  const src = detailObject(payload)
  const parts: string[] = []
  for (const key of ['conflict', 'conflicts', 'files', 'message', 'detail']) {
    const value = src[key]
    if (value == null || value === '') continue
    parts.push(typeof value === 'string' ? value : JSON.stringify(value))
  }
  return parts.join('\n')
}

const runtime = ref<Runtime>({})
const runtimeError = ref('')
const loading = ref(false)
const frameworkStatus = computed(() => statusMeta(runtime.value.frameworkRepoStatus))

// MCP 服务器：来自平台登记的真实清单，不是写死的四行。
type McpServer = { id: string; name?: string; url?: string; enabled?: boolean }
const mcpServers = ref<McpServer[]>([])

const systemConfig = ref({
  projectPath: '',
  frameworkRepoUrl: DEFAULT_FRAMEWORK_REPO_URL,
  // 空 = 本地 Playwright；填 CDP URL = attach 外部浏览器。env 优先于这里。
  e2eCdpEndpoint: '',
})
const saveMessage = ref('')
const saveError = ref('')

type RepoOp = { busy: boolean; message: string; error: string; conflict: string }
const syncOp = ref<RepoOp>({ busy: false, message: '', error: '', conflict: '' })
type SyncProgress = { phase: string; percent: number | null; detail: string }
const syncProgress = ref<SyncProgress>({ phase: '', percent: null, detail: '' })
const pushOp = ref<RepoOp>({ busy: false, message: '', error: '', conflict: '' })
const projectName = ref('')

async function loadRuntime() {
  loading.value = true
  runtimeError.value = ''
  try {
    // /api/platform 是「平台装成什么样」（与项目无关）；/api/runtime 是
    // 「某个项目跑到哪」，不带 projectId 时只回版本号，设置页要的是前者。
    const res = await fetch('/api/platform')
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    const data = (await res.json()) as Runtime & { mcp_servers?: McpServer[] }
    runtime.value = data
    if (data.workspace) systemConfig.value.projectPath = data.workspace
    if (data.frameworkRepoUrl) systemConfig.value.frameworkRepoUrl = data.frameworkRepoUrl
    systemConfig.value.e2eCdpEndpoint = data.e2eCdpEndpoint ?? ''
    mcpServers.value = (data.mcp_servers ?? []).map((s) => ({
      id: String(s.id ?? s.name ?? ''),
      name: s.name ?? s.id,
      url: s.url ?? '',
      enabled: Boolean(s.enabled),
    }))
  } catch (e) {
    runtimeError.value = `读取平台运行时失败：${(e as Error).message}`
  } finally {
    loading.value = false
  }
}

// 保存：把 workspace 与仓库地址一起写回平台配置。后端没有该字段时明确报错，不假装保存成功。
async function saveSettings() {
  saveMessage.value = ''
  saveError.value = ''
  try {
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: systemConfig.value.projectPath,
        frameworkRepoUrl: systemConfig.value.frameworkRepoUrl,
        e2eCdpEndpoint: systemConfig.value.e2eCdpEndpoint,
      }),
    })
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}))
      throw new Error(pickMessage(detail, `${res.status} ${res.statusText}`))
    }
    saveMessage.value = '已保存（下次启动后端生效）'
  } catch (e) {
    saveError.value = `保存失败：${(e as Error).message}`
  }
}

// 只刷新只读状态，不覆盖用户尚未保存的输入。
async function refreshRepoState() {
  try {
    const res = await fetch('/api/platform')
    if (!res.ok) return
    runtime.value = (await res.json()) as Runtime
  } catch {
    // 保留上一次已知状态
  }
}

// 下载/更新：页面只发请求，不在浏览器里调用模型。远端分叉交由会话里的 Agent 合并。
async function syncRepo() {
  if (syncOp.value.busy) return
  syncOp.value = { busy: true, message: '', error: '', conflict: '' }
  syncProgress.value = { phase: '准备下载', percent: null, detail: '' }
  const progressTimer = window.setInterval(() => { void pollSyncProgress() }, 800)
  void pollSyncProgress()
  try {
    const res = await fetch('/api/framework/repo/sync', { method: 'POST' })
    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      // 无响应体
    }
    if (!res.ok) {
      if (res.status === 409 && isMergeRequired(payload)) {
        syncOp.value.conflict = conflictInfo(payload)
        syncOp.value.error = '远端已分叉，需先合并（MERGE_REQUIRED）'
        return
      }
      throw new Error(pickMessage(payload, `${res.status} ${res.statusText}`))
    }
    const info = asObject(payload)
    const parts = [pickMessage(payload, '代码库已更新')]
    if (typeof info.head === 'string' && info.head) parts.push(`HEAD: ${info.head}`)
    syncOp.value.message = parts.join(' · ')
    await refreshRepoState()
  } catch (e) {
    syncOp.value.error = `同步失败：${(e as Error).message}`
  } finally {
    window.clearInterval(progressTimer)
    syncOp.value.busy = false
  }
}

// 首次克隆内网仓库要几分钟，轮询后端进度而不是只转圈。
async function pollSyncProgress() {
  try {
    const res = await fetch('/api/framework/repo/progress')
    if (!res.ok) return
    const data = asObject(await res.json())
    syncProgress.value = {
      phase: typeof data.phase === 'string' ? data.phase : '',
      percent: typeof data.percent === 'number' ? data.percent : null,
      detail: typeof data.detail === 'string' ? data.detail : '',
    }
  } catch {
    // 保留上一次已知进度
  }
}

// 提交并推送：只提交 target/<项目显示名>/；分叉同样不强制推送。
async function commitPush() {
  if (pushOp.value.busy) return
  const name = projectName.value.trim()
  if (!name) {
    pushOp.value = { busy: false, message: '', error: '请先填写项目显示名', conflict: '' }
    return
  }
  pushOp.value = { busy: true, message: '', error: '', conflict: '' }
  try {
    const res = await fetch('/api/framework/repo/commit-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectName: name }),
    })
    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      // 无响应体
    }
    if (!res.ok) {
      if (res.status === 409 && isMergeRequired(payload)) {
        pushOp.value.conflict = conflictInfo(payload)
        pushOp.value.error = '远端已分叉，需先合并（MERGE_REQUIRED）'
        return
      }
      throw new Error(pickMessage(payload, `${res.status} ${res.statusText}`))
    }
    const info = asObject(payload)
    const parts = [pickMessage(payload, '已提交并推送')]
    for (const key of ['commit', 'commitHash', 'sha']) {
      if (typeof info[key] === 'string' && info[key]) {
        parts.push(`提交: ${String(info[key])}`)
        break
      }
    }
    if (typeof info.head === 'string' && info.head) parts.push(`HEAD: ${info.head}`)
    pushOp.value.message = parts.join(' · ')
    await refreshRepoState()
  } catch (e) {
    pushOp.value.error = `提交推送失败：${(e as Error).message}`
  } finally {
    pushOp.value.busy = false
  }
}

onMounted(loadRuntime)
</script>

<template>
  <div class="min-h-screen bg-surface-2">
    <header class="flex h-14 items-center justify-between border-b border-line bg-surface px-6">
      <button class="text-body text-muted hover:text-fg" @click="$router.push('/')">← 返回工作台</button>
      <h1 class="text-[15px] font-medium text-fg">系统设置</h1>
      <span class="w-8"></span>
    </header>

    <div class="mx-auto flex max-w-[1040px] gap-6 px-8 py-7">
      <!-- 左侧：分组用文字标签，选中项一根竖条 -->
      <aside class="sticky top-7 h-fit w-44 rounded-[12px] border border-line bg-surface p-2">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          class="mb-0.5 flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-body"
          :class="activeTab === tab.id ? 'state-bar bg-surface-3 text-fg' : 'text-muted hover:bg-surface-3 hover:text-fg'"
          @click="activeTab = tab.id"
        >
          <component :is="tab.icon" class="h-4 w-4" />
          {{ tab.name }}
        </button>
      </aside>

      <main class="flex-1 space-y-5">
        <p v-if="runtimeError" class="rounded-[8px] border border-danger-line bg-danger-soft px-4 py-2 text-meta text-danger">{{ runtimeError }}</p>

        <!-- 平台运行时：平台跑在哪、用什么解释器的唯一答案 -->
        <section class="rounded-[12px] border border-line bg-surface">
          <div class="flex items-center justify-between border-b border-line px-5 py-3">
            <h2 class="text-body font-medium text-fg">平台运行时</h2>
            <button
              class="flex h-8 items-center gap-2 rounded-[8px] px-2 text-meta text-muted hover:bg-surface-3 hover:text-fg disabled:opacity-40"
              :disabled="loading"
              @click="loadRuntime"
            :title="loading ? '处理中，请稍候' : undefined">
              <RefreshCw class="h-3.5 w-3.5" :class="loading ? 'animate-spin' : ''" /> 刷新
            </button>
          </div>
          <dl class="divide-y divide-line-soft text-body">
            <div class="flex items-center justify-between px-5 py-2.5">
              <dt class="text-muted">状态</dt>
              <dd><Badge :tone="runtime.healthy ? 'success' : 'danger'">{{ runtime.healthy ? '运行中' : '不可用' }}</Badge></dd>
            </div>
            <div class="flex items-center justify-between gap-4 px-5 py-2.5">
              <dt class="flex-shrink-0 text-muted">Python 解释器</dt>
              <dd class="mono min-w-0 truncate text-meta text-fg">{{ runtime.python || '（未配置）' }}</dd>
            </div>
            <div class="flex items-center justify-between px-5 py-2.5">
              <dt class="text-muted">后端端口</dt>
              <dd class="num text-meta text-fg">{{ runtime.backend_port ?? '（未知）' }}</dd>
            </div>
            <div class="flex items-start justify-between gap-4 px-5 py-2.5">
              <dt class="flex-shrink-0 text-muted">项目工作空间</dt>
              <dd class="mono break-all text-right text-meta text-fg">{{ runtime.workspace || '（未知）' }}</dd>
            </div>
            <div v-if="runtime.agents?.length" class="px-5 py-2.5">
              <dt class="text-meta text-muted-2">平台侧阶段（模型由桌面端 Agent 提供）</dt>
              <dd class="mt-2 flex flex-wrap gap-2">
                <Badge v-for="a in runtime.agents" :key="a.id" tone="neutral">{{ a.name || a.id }}</Badge>
              </dd>
            </div>
          </dl>
        </section>

        <!-- MCP -->
        <section v-if="activeTab === 'mcp'" class="rounded-[12px] border border-line bg-surface">
          <div class="border-b border-line px-5 py-3">
            <h2 class="text-body font-medium text-fg">MCP 服务器</h2>
          </div>
          <p v-if="mcpServers.length === 0" class="px-5 py-4 text-body text-muted-2">
            平台没有登记 MCP 服务器。MCP 的启用与授权在桌面端的设置里管理。
          </p>
          <ul v-else class="divide-y divide-line-soft">
            <li v-for="server in mcpServers" :key="server.id" class="flex items-center gap-3 px-5 py-2.5">
              <span class="h-3 w-[3px]" :class="server.enabled ? 'bg-success' : 'bg-surface-4'"></span>
              <div class="min-w-0 flex-1">
                <p class="text-body text-fg">{{ server.name }}</p>
                <p class="mono truncate text-meta text-muted-2">{{ server.url }}</p>
              </div>
              <span class="text-meta" :class="server.enabled ? 'text-fg' : 'text-muted-2'">
                {{ server.enabled ? '已启用' : '未启用' }}
              </span>
            </li>
          </ul>
        </section>

        <!-- 系统 -->
        <section v-if="activeTab === 'system'" class="rounded-[12px] border border-line bg-surface">
          <div class="border-b border-line px-5 py-3">
            <h2 class="text-body font-medium text-fg">系统设置</h2>
          </div>
          <div class="px-5 py-4">
            <label class="block text-meta text-muted">项目工作空间路径</label>
            <input
              v-model="systemConfig.projectPath"
              type="text"
              class="mono mt-1 h-9 w-full rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg"
            />
            <p class="mt-1 text-meta text-muted-2">每个项目的数据（data.db、脚本、执行记录）都落在这个目录下。</p>

            <div class="mt-4 border-t border-line-soft pt-4">
              <label class="block text-meta text-muted">e2e 浏览器模式</label>
              <input
                v-model="systemConfig.e2eCdpEndpoint"
                type="text"
                placeholder="留空：本地 Playwright；填 CDP URL：连接外部浏览器"
                class="mono mt-1 h-9 w-full rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg"
              />
              <p class="mt-1 text-meta text-muted-2">
                留空用本地 Playwright；填 <span class="mono">http://127.0.0.1:9335</span> 之类的 CDP 地址则连接已启动的浏览器（本机没装 Playwright 浏览器时用这个）。
              </p>
            </div>

            <p v-if="saveMessage" class="mt-2 text-meta text-success">{{ saveMessage }}</p>
            <p v-if="saveError" class="mt-2 text-meta text-danger">{{ saveError }}</p>
          </div>
        </section>

        <!-- 测试代码库：ComTestTool 代码库的下载/更新与提交推送 -->
        <section v-if="activeTab === 'system'" class="rounded-[12px] border border-line bg-surface">
          <div class="border-b border-line px-4 py-3">
            <h2 class="text-body font-medium text-fg">测试代码库</h2>
          </div>

          <!-- 仓库缺失：给出首次使用入口的三步引导，不禁用其它设置控件 -->
          <div
            v-if="runtime.frameworkRepoStatus === 'missing'"
            class="m-4 rounded-[8px] border border-danger-line bg-danger-soft px-3 py-2 text-meta text-danger"
          >
            <p class="flex items-center gap-2 font-medium">
              <AlertTriangle class="h-4 w-4 shrink-0" />
              <span>测试代码库尚未下载</span>
            </p>
            <ol class="mt-2 list-decimal space-y-1 pl-5">
              <li>在浏览器中打开内部 Gitea 并登录，确认能打开该仓库页面。</li>
              <li>确认本机 git 凭据可用（SSH key 或 credential helper）；本应用不保存任何账号与密码。</li>
              <li>回到本页点击下方「下载代码库」。</li>
            </ol>
          </div>

          <dl class="divide-y divide-line-soft text-body">
            <div class="flex items-center justify-between gap-4 px-4 py-3">
              <dt class="shrink-0 text-muted">状态</dt>
              <dd><Badge :tone="frameworkStatus.tone">{{ frameworkStatus.label }}</Badge></dd>
            </div>
            <div class="flex items-start justify-between gap-4 px-4 py-3">
              <dt class="shrink-0 text-muted">本地路径</dt>
              <dd class="mono min-w-0 break-all text-right text-meta text-fg">
                {{ runtime.frameworkRepoPath || '（未下载）' }}
              </dd>
            </div>
            <div class="flex items-start justify-between gap-4 px-4 py-3">
              <dt class="shrink-0 text-muted">HEAD 提交</dt>
              <dd class="mono min-w-0 break-all text-right text-meta text-fg">
                {{ runtime.frameworkRepoHead || '（未知）' }}
              </dd>
            </div>
          </dl>

          <!-- 仓库地址：与 workspace 一起由底部「保存设置」写入 /api/settings -->
          <div class="px-4 py-4">
            <label class="block text-meta text-muted">仓库地址</label>
            <input
              v-model="systemConfig.frameworkRepoUrl"
              type="text"
              class="mono mt-2 h-9 w-full rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg"
            />
            <p class="mt-2 text-meta text-muted-2">默认指向内部 Gitea 的 ComTestTool；修改后请点击「保存设置」。</p>
          </div>

          <!-- 下载/更新：本区块唯一主操作 -->
          <div class="border-t border-line-soft px-4 py-4">
            <div class="flex items-center justify-between gap-4">
              <p class="text-meta text-muted-2">仅在点击时拉取；远端分叉不会强制覆盖。</p>
              <button
                class="flex h-9 shrink-0 items-center gap-2 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
                :disabled="syncOp.busy"
                @click="syncRepo"
              :title="syncOp.busy ? '处理中，请稍候' : undefined">
                <Download class="h-4 w-4" :class="syncOp.busy ? 'animate-spin' : ''" /> 下载/更新代码库
              </button>
            </div>
            <div v-if="syncOp.busy" class="mt-2">
              <div class="flex items-center justify-between gap-3 text-meta text-muted">
                <span class="truncate">{{ syncProgress.detail || syncProgress.phase || '正在下载代码库…' }}</span>
                <span class="mono shrink-0">{{ syncProgress.percent === null ? '' : `${syncProgress.percent}%` }}</span>
              </div>
              <div class="mt-1 h-1.5 overflow-hidden rounded-full bg-line-soft">
                <div
                  class="h-full rounded-full bg-accent transition-[width] duration-300 ease-out"
                  :class="syncProgress.percent === null ? 'w-1/3 animate-pulse' : ''"
                  :style="syncProgress.percent === null ? undefined : { width: `${syncProgress.percent}%` }"
                />
              </div>
            </div>
            <p v-if="syncOp.message" class="mono mt-2 break-all text-meta text-success">{{ syncOp.message }}</p>
            <p v-if="syncOp.error" class="mt-2 text-meta text-danger">{{ syncOp.error }}</p>
            <p
              v-if="syncOp.conflict"
              class="mono mt-2 whitespace-pre-wrap break-all rounded-[8px] border border-warn-line bg-warn-soft px-3 py-2 text-meta text-warn"
            >{{ syncOp.conflict }}</p>
          </div>

          <!-- 提交并推送：次操作 -->
          <div class="border-t border-line-soft px-4 py-4">
            <label class="block text-meta text-muted">项目显示名</label>
            <div class="mt-2 flex items-center gap-3">
              <input
                v-model="projectName"
                type="text"
                placeholder="用于 target/&lt;项目显示名&gt;/"
                class="h-9 min-w-0 flex-1 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg"
              />
              <button
                class="flex h-9 shrink-0 items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
                :disabled="pushOp.busy"
                @click="commitPush"
              :title="pushOp.busy ? '处理中，请稍候' : undefined">
                <Upload class="h-4 w-4" /> 提交并推送
              </button>
            </div>
            <p class="mt-2 text-meta text-muted-2">仅提交 target/&lt;项目显示名&gt;/；.cache 与 __pycache__ 不会上传。该目录就是本地写脚本的基础，可直接用编辑器修改后提交。远端分叉时需在会话中合并后再推送。</p>
            <p v-if="pushOp.message" class="mono mt-2 break-all text-meta text-success">{{ pushOp.message }}</p>
            <p v-if="pushOp.error" class="mt-2 text-meta text-danger">{{ pushOp.error }}</p>
            <p
              v-if="pushOp.conflict"
              class="mono mt-2 whitespace-pre-wrap break-all rounded-[8px] border border-warn-line bg-warn-soft px-3 py-2 text-meta text-warn"
            >{{ pushOp.conflict }}</p>
          </div>

          <!-- MERGE_REQUIRED 统一提示：页面不调用模型，交给会话里的 Agent -->
          <p
            v-if="syncOp.conflict || pushOp.conflict"
            class="flex items-center gap-2 border-t border-line-soft px-4 py-3 text-meta text-warn"
          >
            <AlertTriangle class="h-4 w-4 shrink-0" /> {{ MERGE_HINT }}
          </p>
        </section>

        <div class="flex justify-end">
          <button
            class="flex h-9 items-center gap-2 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent"
            @click="saveSettings"
          >
            <Save class="h-4 w-4" /> 保存设置
          </button>
        </div>
      </main>
    </div>
  </div>
</template>
