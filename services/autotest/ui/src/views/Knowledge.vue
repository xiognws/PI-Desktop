<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { Search, Upload, RefreshCw } from 'lucide-vue-next'
import Badge from '@/components/Badge.vue'
import EmptyState from '@/components/EmptyState.vue'
import { hasKnowledgeBridge, knowledgeRead, knowledgeWrite, readBase64 } from '@/lib/host'

const route = useRoute()
const projectId = route.params.projectId as string

type Hit = { title?: string; excerpt?: string; source_ref?: string; score?: number | null; module?: string }
type Doc = { doc_id: string; filename?: string; module?: string; tags?: string; size?: number; chunk_count?: number; created_at?: string }
type Chunk = { title?: string; excerpt?: string; chars?: number; source_ref?: string }

const kw = ref((route.query.q as string) || '')
const kwModule = ref((route.query.module as string) || '')
const kwTags = ref('')
const hits = ref<Hit[]>([])
const docs = ref<Doc[]>([])
const status = ref('')
const busy = ref(false)
const chunkDoc = ref<{ doc: Doc; chunks: Chunk[]; total: number } | null>(null)
const chunkOffset = ref(0)
const CHUNK_PAGE = 50
const fileInput = ref<HTMLInputElement | null>(null)
const uploadModule = ref('')
const uploadTags = ref('')

function shortTime(value?: string) {
  return value ? value.replace('T', ' ').slice(5, 16) : ''
}

// 从左侧「项目结构」点模块进来时，没有关键词也要能看该模块的文档。
// 「未分组」在后端口径里是空 module，这里统一成一个标签，避免两处各写一遍。
const UNGROUPED = '未分组'
const moduleOf = (doc: Doc) => doc.module || UNGROUPED
const visibleDocs = computed(() =>
  kwModule.value ? docs.value.filter(d => moduleOf(d) === kwModule.value) : docs.value,
)

async function searchKnowledge() {
  if (!kw.value.trim()) {
    status.value = '先输入关键词'
    return
  }
  busy.value = true
  try {
    const qs = new URLSearchParams({ q: kw.value.trim(), limit: '20' })
    if (kwModule.value) qs.set('module', kwModule.value)
    if (kwTags.value) qs.set('tags', kwTags.value)
    // Host read in the desktop shell (ADR 0413 step B): same three-tier search,
    // same `{ records, total }` answer; the route stays for the engine-served
    // page.
    const hostSearch = knowledgeRead<any>('knowledge.records.search', {
      scope: 'project',
      projectId,
      q: kw.value.trim(),
      module: kwModule.value,
      tags: kwTags.value,
      limit: 20,
    })
    const body = hostSearch
      ? await hostSearch
      : await (
          await fetch(`/api/projects/${projectId}/workflow/knowledge/search?${qs.toString()}`)
        ).json()
    hits.value = body?.data?.records || []
    status.value = hits.value.length ? `命中 ${hits.value.length} 条` : '没有命中'
  } catch {
    status.value = '检索失败'
  } finally {
    busy.value = false
  }
}

async function loadDocs() {
  try {
    const hostDocs = knowledgeRead<any>('knowledge.documents.list', {
      scope: 'project',
      projectId,
    })
    const body = hostDocs
      ? await hostDocs
      : await (await fetch(`/api/projects/${projectId}/knowledge/documents`)).json()
    docs.value = body?.data?.documents || []
    void loadStats()
  } catch {
    status.value = '加载文档库失败'
  }
}

// 模块分组：文档数与切分数由后端一次算好，前端不再自己加总（两套口径迟早对不上）。
const stats = ref<{ modules: { module: string; docs: number; chunks: number }[]; total: { docs: number; chunks: number } } | null>(null)

async function loadStats() {
  try {
    const hostStats = knowledgeRead<any>('knowledge.documents.stats', {
      scope: 'project',
      projectId,
    })
    const body = hostStats
      ? await hostStats
      : await (await fetch(`/api/projects/${projectId}/knowledge/documents/stats`)).json()
    stats.value = body?.data || null
  } catch {
    stats.value = null
  }
}

// 改模块/标签：只动元数据，不重切。空字符串是合法值（清空 → 未分组）。
const editingId = ref('')
const editModule = ref('')
const editTags = ref('')

function startEdit(doc: Doc) {
  editingId.value = doc.doc_id
  editModule.value = doc.module || ''
  editTags.value = doc.tags || ''
}

async function saveEdit(doc: Doc) {
  try {
    const payload = { module: editModule.value.trim(), tags: editTags.value.trim() }
    const hostPatch = knowledgeWrite<any>('knowledge.documents.patch', {
      scope: 'project',
      projectId,
      docId: doc.doc_id,
      ...payload,
    })
    let body: any
    if (hostPatch) {
      body = await hostPatch
    } else {
      const res = await fetch(`/api/projects/${projectId}/knowledge/documents/${doc.doc_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    status.value = body?.summary || '已更新'
    editingId.value = ''
    await loadDocs()
  } catch (e: any) {
    status.value = e?.message || '更新失败'
  }
}

// 批量删除：选中的文档逐个走单删（文件 + 切分 + 文档行），失败的那些留在列表里。
const checkedIds = ref<string[]>([])
const allChecked = computed(
  () => visibleDocs.value.length > 0 && visibleDocs.value.every(d => checkedIds.value.includes(d.doc_id)),
)

function toggleCheck(id: string) {
  const idx = checkedIds.value.indexOf(id)
  if (idx > -1) checkedIds.value.splice(idx, 1)
  else checkedIds.value.push(id)
}

function toggleAll() {
  checkedIds.value = allChecked.value ? [] : visibleDocs.value.map(d => d.doc_id)
}

async function removeChecked() {
  if (!checkedIds.value.length) return
  const ids = [...checkedIds.value]
  try {
    const hostDelete = knowledgeWrite<any>('knowledge.documents.deleteBatch', {
      scope: 'project',
      projectId,
      ids,
    })
    let body: any
    if (hostDelete) {
      body = await hostDelete
    } else {
      const res = await fetch(`/api/projects/${projectId}/knowledge/documents/delete-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    status.value = body?.summary || `已删除 ${ids.length} 份`
    checkedIds.value = []
    if (chunkDoc.value && ids.includes(chunkDoc.value.doc.doc_id)) chunkDoc.value = null
    await loadDocs()
  } catch (e: any) {
    status.value = e?.message || '批量删除失败'
  }
}

async function upload(files: FileList | null) {
  if (!files || !files.length) return
  busy.value = true
  try {
    let body: any
    if (hasKnowledgeBridge()) {
      // The IPC channel carries JSON (ADR 0413 step D), so each file goes over
      // as base64 and the host runs the same import pipeline.
      const payloadFiles = await Promise.all(
        Array.from(files).map(async (file) => ({
          filename: file.name,
          contentBase64: await readBase64(file),
        })),
      )
      body = await knowledgeWrite<any>('knowledge.documents.uploadBatch', {
        scope: 'project',
        projectId,
        module: uploadModule.value,
        tags: uploadTags.value,
        chunkChars: 1200,
        files: payloadFiles,
      })
    } else {
      const form = new FormData()
      for (const file of Array.from(files)) form.append('files', file)
      form.append('module', uploadModule.value)
      form.append('tags', uploadTags.value)
      form.append('chunk_chars', '1200')
      const res = await fetch(`/api/projects/${projectId}/knowledge/documents/batch`, {
        method: 'POST',
        body: form,
      })
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    const imported = body?.data?.imported?.length ?? 0
    const failed = body?.data?.failed?.length ?? 0
    status.value = imported
      ? `已导入 ${imported} 篇${failed ? `，失败 ${failed} 篇` : ''}`
      : `导入失败：${body?.data?.failed?.[0]?.reason || body?.detail || '未知原因'}`
    await loadDocs()
  } catch (e: any) {
    status.value = e?.message || '上传失败'
  } finally {
    busy.value = false
    if (fileInput.value) fileInput.value.value = ''
  }
}

async function previewChunks(doc: Doc, offset = 0) {
  try {
    // Same host-first rule as the rest of this page: the shell has no
    // `/api/...` route (it answers 410 on purpose), so the host read is the
    // live path and the fetch only serves the engine's own HTTP.
    const hostChunks = knowledgeRead<any>('knowledge.documents.chunks', {
      scope: 'project',
      projectId,
      docId: doc.doc_id,
      offset,
      limit: CHUNK_PAGE,
    })
    let body: any
    if (hostChunks) {
      body = await hostChunks
    } else {
      const res = await fetch(
        `/api/projects/${projectId}/knowledge/documents/${doc.doc_id}/chunks?offset=${offset}&limit=${CHUNK_PAGE}`,
      )
      body = await res.json()
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    chunkOffset.value = offset
    chunkDoc.value = {
      doc,
      chunks: body?.data?.chunks || [],
      total: body?.data?.total || 0,
    }
  } catch (e: any) {
    status.value = e?.message || '读取切分失败'
  }
}

async function removeDoc(doc: Doc) {
  try {
    const hostDelete = knowledgeWrite<any>('knowledge.documents.delete', {
      scope: 'project',
      projectId,
      docId: doc.doc_id,
    })
    let body: any
    if (hostDelete) {
      body = await hostDelete
      // The host answers `{ ok, data }`; the page shows a summary line.
      body = { ...body, summary: body?.summary || `已删除 ${doc.filename || doc.doc_id}` }
    } else {
      const res = await fetch(`/api/projects/${projectId}/knowledge/documents/${doc.doc_id}`, {
        method: 'DELETE',
      })
      body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body?.detail || `HTTP ${res.status}`)
    }
    status.value = body?.summary || '已删除'
    if (chunkDoc.value?.doc.doc_id === doc.doc_id) chunkDoc.value = null
    await loadDocs()
  } catch (e: any) {
    status.value = e?.message || '删除失败'
  }
}

function copyHit(hit: Hit) {
  const text = [hit.title, hit.source_ref, hit.excerpt].filter(Boolean).join('\n')
  navigator.clipboard?.writeText(text)
  status.value = '已复制到剪贴板'
}

// 「加入上下文」：把这条件送进桌面会话的输入框（工作台窗口的 preload 只暴露
// 这一个能力）。浏览器里直接打开时没有 preload，回落到复制 —— 不装作成功。
function hitText(hit: Hit) {
  const excerpt = (hit.excerpt || '').slice(0, 400)
  return [hit.title || hit.source_ref || '知识片段', hit.source_ref, excerpt].filter(Boolean).join('\n')
}

const CONTEXT_ERRORS: Record<string, string> = {
  NO_WINDOW: '桌面主窗口没打开，先把主窗口打开再试',
  FORBIDDEN: '这条通道不接受主窗口自调用',
  EMPTY: '内容为空，没有可插入的文本',
  TOO_LONG: '片段太长（上限 8KB）',
  NOT_TEXT: '内容格式不对',
}

async function insertHit(hit: Hit) {
  if (!window.autotestHost?.insertContext) {
    copyHit(hit)
    status.value = '浏览器里没有桌面会话，已复制到剪贴板'
    return
  }
  try {
    const result = await window.autotestHost.insertContext(hitText(hit))
    if (result.ok) {
      status.value = '已插入到桌面会话的输入框'
      return
    }
    status.value = CONTEXT_ERRORS[String(result.error)] || `插入失败（${result.error || '未知原因'}），已复制`
    copyHit(hit)
  } catch (e) {
    status.value = `插入失败：${(e as Error).message}，已复制`
    copyHit(hit)
  }
}

// 定位器库：agent-browser 真跑通过后沉淀的「页面 + 控件 → 已验证 ref」。
// 只展示已验证条目，和知识库「没依据不生成」同一口径。
type LocatorRow = {
  page_key: string
  intent: string
  action: string
  ref: string
  hits: number
  verified_at: string
}
const locators = ref<LocatorRow[]>([])
const locatorStatus = ref('')
async function loadLocators() {
  try {
    // Host read in the desktop shell (ADR 0413 step B); the route stays for the
    // engine-served page.
    const hostLocators = knowledgeRead<any>('knowledge.recipe.locators', {
      scope: 'project',
      projectId,
    })
    const body = hostLocators
      ? await hostLocators
      : await (await fetch(`/api/projects/${projectId}/recipe/locators`)).json()
    locators.value = body?.data?.locators || []
    locatorStatus.value = locators.value.length ? '' : '还没有已验证定位器（跑通一次 agent-browser 用例后自动沉淀）'
  } catch {
    locatorStatus.value = '定位器库加载失败'
  }
}

onMounted(async () => {
  await loadDocs()
  await loadLocators()
  if (kw.value) await searchKnowledge()
})
</script>

<template>
  <div class="flex-1 overflow-auto bg-surface-2">
    <div class="mx-auto w-full max-w-[1100px] px-8 py-7">
      <header class="flex items-start justify-between gap-4">
        <div>
          <h1 class="text-[20px] font-medium text-fg">知识库</h1>
          <p class="mt-1 text-body text-muted">
            文档按段落切分入库，生成用例时逐条回查这里；报告也会归档进来。
          </p>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
          <input v-model="uploadModule" class="h-9 w-24 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="模块" />
          <input v-model="uploadTags" class="h-9 w-24 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="标签" />
          <input ref="fileInput" type="file" multiple class="hidden" @change="upload(($event.target as HTMLInputElement).files)" />
          <button
            class="flex h-9 items-center gap-2 rounded-[8px] bg-accent-solid px-3 text-body text-white hover:bg-accent disabled:opacity-40"
            :disabled="busy"
            @click="fileInput?.click()"
          :title="busy ? '处理中，请稍候' : undefined">
            <Upload class="h-4 w-4" /> 导入文件
          </button>
        </div>
      </header>

      <!-- 检索 -->
      <div class="mt-5 rounded-[12px] border border-line bg-surface px-5 py-3">
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative min-w-[260px] flex-1">
            <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-2" />
            <input
              v-model="kw"
              type="text"
              placeholder="搜历史经验、用例、修复方案，如 DTC / 0x22"
              class="h-9 w-full rounded-[8px] border border-line-strong bg-surface pl-9 pr-3 text-body text-fg placeholder:text-muted-2 focus:border-accent focus:outline-none"
              @keydown.enter="searchKnowledge"
            />
          </div>
          <input v-model="kwModule" class="h-9 w-32 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="限定模块" />
          <input v-model="kwTags" class="h-9 w-32 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="限定标签" />
          <button
            class="h-9 rounded-[8px] border border-line-strong px-3 text-body text-fg hover:bg-surface-3 disabled:opacity-40"
            :disabled="busy"
            @click="searchKnowledge"
          :title="busy ? '处理中，请稍候' : undefined">检索</button>
          <span v-if="status" class="text-meta text-muted">{{ status }}</span>
        </div>
      </div>

      <!-- 检索结果 -->
      <section v-if="hits.length" class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex items-center justify-between border-b border-line px-5 py-2">
          <h2 class="text-body font-medium text-fg">检索结果</h2>
          <span class="num text-meta text-muted-2">{{ hits.length }} 条</span>
        </div>
        <article
          v-for="(hit, idx) in hits"
          :key="idx"
          class="border-b border-line-soft px-5 py-3 last:border-b-0"
        >
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span class="min-w-0 flex-1 truncate text-body text-fg">{{ hit.title || hit.source_ref || '未命名段落' }}</span>
            <Badge v-if="hit.module" tone="accent">{{ hit.module }}</Badge>
            <Badge v-if="hit.score === null || hit.score === undefined" tone="neutral">模糊匹配</Badge>
            <span v-if="hit.score !== null && hit.score !== undefined" class="num text-meta text-muted-2">
              相关度 {{ Number(hit.score).toFixed(3) }}
            </span>
            <button class="text-meta text-fg hover:underline" @click="insertHit(hit)">加入上下文</button>
            <button class="text-meta text-muted hover:text-fg" @click="copyHit(hit)">复制</button>
          </div>
          <p class="mt-1.5 text-body leading-6 text-muted">{{ hit.excerpt || '' }}</p>
          <p class="mono mt-1 text-meta text-muted-2">{{ hit.source_ref || '' }}</p>
        </article>
      </section>

      <!-- 文档库 -->
      <section class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-5 py-2">
          <h2 class="text-body font-medium text-fg">文档库</h2>
          <span class="num text-meta text-muted-2">
            {{ visibleDocs.length }} 篇<template v-if="kwModule">（{{ kwModule }}）</template>
            <template v-if="stats"> · 共 {{ stats.total.chunks }} 段</template>
          </span>
          <button
            v-if="checkedIds.length"
            class="text-meta text-danger hover:underline"
            @click="removeChecked()"
          >删除选中 {{ checkedIds.length }}</button>
          <button type="button" class="ml-auto rounded-[4px] px-1 text-muted-2 hover:text-fg" aria-label="刷新文档列表" title="刷新文档列表" @click="loadDocs">
            <RefreshCw class="h-3.5 w-3.5" />
          </button>
        </div>

        <!-- 模块分组：只筛文档库，不动上面的检索条件 -->
        <div v-if="stats && stats.modules.length" class="flex flex-wrap items-center gap-1 border-b border-line px-3 py-2">
          <button
            class="h-7 rounded-[4px] px-2 text-meta"
            :class="!kwModule ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            @click="kwModule = ''"
          >全部 <span class="num">{{ stats.total.docs }}</span></button>
          <button
            v-for="m in stats.modules"
            :key="m.module"
            class="h-7 rounded-[4px] px-2 text-meta"
            :class="kwModule === m.module ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'"
            @click="kwModule = kwModule === m.module ? '' : m.module"
          >{{ m.module }} <span class="num text-muted-2">{{ m.docs }} / {{ m.chunks }} 段</span></button>
        </div>

        <div
          v-for="doc in visibleDocs"
          :key="doc.doc_id"
          class="state-bar border-b border-line-soft px-5 py-3 last:border-b-0 hover:bg-surface-2"
          :data-tone="'neutral'"
        >
          <div class="flex items-start gap-3">
            <input
              type="checkbox"
              class="mt-1 h-3.5 w-3.5 flex-shrink-0 rounded-[3px]"
              :checked="checkedIds.includes(doc.doc_id)"
              @change="toggleCheck(doc.doc_id)"
            />
            <div class="min-w-0 flex-1">
              <p class="mono truncate text-body text-fg">{{ doc.filename || doc.doc_id }}</p>

              <p v-if="editingId !== doc.doc_id" class="num mt-0.5 text-meta text-muted-2">
                {{ moduleOf(doc) }} · {{ doc.chunk_count ?? 0 }} 段 · {{ shortTime(doc.created_at) }}
                <span v-if="doc.tags" class="text-muted"> · {{ doc.tags }}</span>
              </p>
              <div v-else class="mt-1.5 flex flex-wrap items-center gap-2">
                <input v-model="editModule" class="h-8 w-48 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="模块（留空 = 未分组）" />
                <input v-model="editTags" class="h-8 w-48 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2" placeholder="标签，逗号分隔" />
              </div>

              <div class="mt-1.5 flex items-center gap-4 text-meta">
                <button class="text-fg hover:underline" @click="previewChunks(doc, 0)">查看切分</button>
                <template v-if="editingId === doc.doc_id">
                  <button class="text-fg hover:underline" @click="saveEdit(doc)">保存</button>
                  <button class="text-muted hover:text-fg" @click="editingId = ''">取消</button>
                </template>
                <button v-else class="text-muted hover:text-fg" @click="startEdit(doc)">改模块</button>
                <button class="text-muted hover:text-danger" @click="removeDoc(doc)">删除</button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="visibleDocs.length" class="flex items-center gap-2 border-t border-line px-5 py-2 text-meta text-muted-2">
          <input type="checkbox" :checked="allChecked" class="h-3.5 w-3.5 rounded-[3px]" @change="toggleAll()" />
          <span>全选本页 {{ visibleDocs.length }} 篇</span>
        </div>

        <EmptyState
          v-if="!visibleDocs.length"
          class="m-5"
          title="还没有文档"
          hint="点右上「导入文件」把需求文档、协议表、历史报告导进来"
        >
          <template #action>
            <button
              type="button"
              class="h-8 rounded-[8px] border border-line-strong px-3 text-meta text-fg hover:bg-surface-3"
              @click="fileInput?.click()"
            >导入文件</button>
          </template>
        </EmptyState>
      </section>

      <!-- 定位器库 -->
      <section class="mt-5 overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex h-11 items-center justify-between border-b border-line px-4">
          <span class="text-body text-fg">已验证定位器 <span class="num text-muted-2">{{ locators.length }}</span></span>
          <button class="text-meta text-muted hover:text-fg" title="重新载入" @click="loadLocators">刷新</button>
        </div>
        <p v-if="locatorStatus" class="m-4 text-meta text-muted">{{ locatorStatus }}</p>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-meta">
            <thead>
              <tr class="border-b border-line text-muted-2">
                <th class="px-4 py-2 text-left font-normal">控件</th>
                <th class="px-4 py-2 text-left font-normal">动作</th>
                <th class="px-4 py-2 text-left font-normal">已验证 ref</th>
                <th class="px-4 py-2 text-left font-normal">命中</th>
                <th class="px-4 py-2 text-left font-normal">页面指纹</th>
                <th class="px-4 py-2 text-left font-normal">最近验证</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(item, idx) in locators" :key="idx" class="border-b border-line-soft">
                <td class="px-4 py-2 text-fg">{{ item.intent }}</td>
                <td class="px-4 py-2 text-muted">{{ item.action }}</td>
                <td class="px-4 py-2"><span class="mono text-fg">{{ item.ref }}</span></td>
                <td class="px-4 py-2 num text-muted">{{ item.hits }}</td>
                <td class="px-4 py-2 mono truncate text-muted-2" :title="item.page_key" style="max-width: 220px">{{ item.page_key }}</td>
                <td class="px-4 py-2 num text-muted-2">{{ shortTime(item.verified_at) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <!-- 切分预览 -->
    <div v-if="chunkDoc" class="fixed inset-0 z-40 flex items-center justify-center bg-black/30" @click.self="chunkDoc = null">
      <div class="flex max-h-[82vh] w-[780px] flex-col overflow-hidden rounded-[12px] border border-line bg-surface">
        <div class="flex h-11 items-center justify-between border-b border-line px-4">
          <span class="mono truncate text-body text-fg">
            {{ chunkDoc.doc.filename || chunkDoc.doc.doc_id }} · {{ chunkDoc.total }} 段
          </span>
          <button class="text-meta text-muted hover:text-fg" @click="chunkDoc = null">关闭</button>
        </div>
        <div class="flex-1 space-y-2 overflow-auto px-4 py-3">
          <div v-for="(chunk, idx) in chunkDoc.chunks" :key="idx" class="overflow-hidden rounded-[8px] border border-line">
            <div class="flex items-center gap-3 border-b border-line-soft bg-surface-2 px-3 py-1.5">
              <span class="min-w-0 flex-1 truncate text-meta text-fg">{{ chunk.title || '未命名段落' }}</span>
              <span class="num text-meta text-muted-2">{{ chunk.chars || 0 }} 字符</span>
            </div>
            <div class="whitespace-pre-wrap px-3 py-2 text-meta leading-5 text-muted">{{ chunk.excerpt }}</div>
          </div>
        </div>
        <div class="flex h-11 items-center justify-center gap-3 border-t border-line text-meta text-muted">
          <button
            class="h-7 rounded-[4px] border border-line-strong px-2 text-fg disabled:opacity-40"
            :disabled="chunkOffset <= 0"
            :title="chunkOffset <= 0 ? '已经是第一页' : '上一页'"
            @click="previewChunks(chunkDoc.doc, Math.max(0, chunkOffset - CHUNK_PAGE))"
          >上一页</button>
          <span class="num">{{ chunkOffset + 1 }} - {{ Math.min(chunkOffset + CHUNK_PAGE, chunkDoc.total) }} / {{ chunkDoc.total }}</span>
          <button
            class="h-7 rounded-[4px] border border-line-strong px-2 text-fg disabled:opacity-40"
            :disabled="chunkOffset + CHUNK_PAGE >= chunkDoc.total"
            :title="chunkOffset + CHUNK_PAGE >= chunkDoc.total ? '已经是最后一页' : '下一页'"
            @click="previewChunks(chunkDoc.doc, chunkOffset + CHUNK_PAGE)"
          >下一页</button>
        </div>
      </div>
    </div>
  </div>
</template>
