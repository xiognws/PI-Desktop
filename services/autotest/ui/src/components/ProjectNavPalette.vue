<script setup lang="ts">
/**
 * 导航命令面板 + 快捷键帮助（Ctrl/Cmd+K 打开；`?` 看键位；`g` 后接字母跳页）。
 *
 * 依据 Linear / GitHub 的做法：目的地多于十几个时，键盘直达比在侧栏里找快。
 * 面板只做两件事：过滤页面、回车跳转；动作类命令等后续批次再加。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

type NavGroup = { group: string; items: { path: string; name: string }[] }

const props = defineProps<{ projectId: string; groups: NavGroup[] }>()
const router = useRouter()

const open = ref(false)
const helpOpen = ref(false)
const keyword = ref('')
const active = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const helpCloseRef = ref<HTMLButtonElement | null>(null)

const flat = computed(() =>
  props.groups.flatMap((group) => group.items.map((item) => ({ ...item, group: group.group }))),
)
const filtered = computed(() => {
  const needle = keyword.value.trim().toLowerCase()
  if (!needle) return flat.value
  return flat.value.filter(
    (item) => item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle),
  )
})

const SEQUENCES: Record<string, string> = {
  p: 'pipeline',
  s: 'stages',
  l: 'plans',
  r: 'runs',
  a: 'approvals',
  c: 'cases',
  t: 'scripts',
  e: 'executions',
  b: 'bugs',
  k: 'knowledge',
  d: 'contract',
  n: 'settings',
}
let gPressedAt = 0
/** 打开浮层前的焦点元素：关掉浮层要把焦点还回去，不然焦点掉到 body 上。 */
let openerEl: HTMLElement | null = null
let helpOpenerEl: HTMLElement | null = null

function rememberFocus(): HTMLElement | null {
  return (document.activeElement as HTMLElement | null) ?? null
}

function restoreFocus(target: HTMLElement | null): void {
  if (target && document.contains(target)) void nextTick(() => target.focus())
}

async function openPalette() {
  openerEl = rememberFocus()
  open.value = true
  keyword.value = ''
  active.value = 0
  await nextTick()
  inputRef.value?.focus()
}

function closePalette() {
  open.value = false
  const target = openerEl
  openerEl = null
  restoreFocus(target)
}

function openHelp() {
  helpOpenerEl = rememberFocus()
  helpOpen.value = true
  // 弹层打开就把焦点收进来：不然键盘用户 Tab 到的还是背后的页面。
  void nextTick(() => helpCloseRef.value?.focus())
}

function closeHelp() {
  helpOpen.value = false
  const target = helpOpenerEl
  helpOpenerEl = null
  restoreFocus(target)
}

function go(path: string) {
  open.value = false
  void router.push(`/project/${props.projectId}/${path}`)
}

function onPaletteKey(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    closePalette()
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    active.value = Math.min(active.value + 1, filtered.value.length - 1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    active.value = Math.max(active.value - 1, 0)
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const target = filtered.value[active.value]
    if (target) go(target.path)
  }
}

function isTyping(): boolean {
  const element = document.activeElement as HTMLElement | null
  if (!element) return false
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
}

function onWindowKey(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    if (open.value) closePalette()
    else void openPalette()
    return
  }
  if (isTyping() || open.value) return
  if (event.key === '?') {
    event.preventDefault()
    if (helpOpen.value) closeHelp()
    else openHelp()
    return
  }
  if (helpOpen.value && event.key === 'Escape') {
    event.preventDefault()
    closeHelp()
    return
  }
  const key = event.key.toLowerCase()
  if (key === 'g') {
    gPressedAt = Date.now()
    return
  }
  if (gPressedAt && Date.now() - gPressedAt < 1200 && SEQUENCES[key]) {
    gPressedAt = 0
    go(SEQUENCES[key])
  }
}

onMounted(() => window.addEventListener('keydown', onWindowKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKey))
</script>

<template>
  <!-- Ctrl/Cmd+K：跳转命令面板 -->
  <div
    v-if="open"
    class="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[12vh]"
    @click.self="closePalette"
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label="跳转到页面"
      class="w-[520px] max-w-[92vw] overflow-hidden rounded-[12px] border border-line bg-surface shadow-xl"
      @keydown="onPaletteKey"
    >
      <div class="flex items-center gap-2 border-b border-line px-3 py-2">
        <span class="text-meta text-muted-2">跳转</span>
        <input
          ref="inputRef"
          v-model="keyword"
          type="text"
          aria-label="输入页面名称"
          placeholder="输入页面名，回车跳转"
          class="h-8 flex-1 rounded-[6px] border border-line-strong bg-surface px-2 text-body text-fg placeholder:text-muted-2"
        />
        <kbd class="rounded-[4px] border border-line-strong px-1 text-micro text-muted-2">Esc</kbd>
      </div>
      <ul class="max-h-[320px] overflow-auto py-1">
        <li v-for="(item, index) in filtered" :key="item.path">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-body"
            :class="index === active ? 'bg-surface-3 text-fg' : 'text-fg-2 hover:bg-surface-2'"
            @mouseenter="active = index"
            @click="go(item.path)"
          >
            <span>{{ item.name }}</span>
            <span class="text-micro text-muted-2">{{ item.group }} · {{ item.path }}</span>
          </button>
        </li>
        <li v-if="!filtered.length" class="px-3 py-4 text-center text-meta text-muted">
          没有匹配「{{ keyword }}」的页面 · 按 Esc 关闭
        </li>
      </ul>
    </div>
  </div>

  <!-- ?：快捷键帮助 -->
  <div
    v-if="helpOpen"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
    @click.self="closeHelp"
  >
    <div role="dialog" aria-modal="true" aria-labelledby="shortcut-help-title" class="w-[440px] max-w-full rounded-[12px] border border-line bg-surface p-5 shadow-xl">
      <div class="flex items-center justify-between">
        <h2 id="shortcut-help-title" class="text-[15px] font-medium text-fg">快捷键</h2>
        <button ref="helpCloseRef" type="button" class="rounded-[4px] px-1.5 py-0.5 text-meta text-muted hover:bg-surface-3 hover:text-fg" @click="closeHelp">关闭</button>
      </div>
      <dl class="mt-3 space-y-1.5 text-body">
        <div class="flex justify-between gap-4"><dt class="text-fg">打开跳转面板</dt><dd class="mono text-muted">Ctrl / ⌘ + K</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">显示这份快捷键表</dt><dd class="mono text-muted">?</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">新建用例（用例页）</dt><dd class="mono text-muted">Ctrl + N</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">搜索用例（用例页）</dt><dd class="mono text-muted">Ctrl + F</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">列表 / 脑图切换（用例页）</dt><dd class="mono text-muted">Ctrl + /</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">关掉浮层 / 对话框</dt><dd class="mono text-muted">Esc</dd></div>
        <div class="flex justify-between gap-4"><dt class="text-fg">跳到下一个失败步骤（执行详情）</dt><dd class="mono text-muted">f</dd></div>
      </dl>
      <h3 class="mt-4 text-meta font-medium text-muted-2">g 后接字母跳转</h3>
      <ul class="mt-1 grid grid-cols-2 gap-x-6 gap-y-1 text-meta">
        <li v-for="(path, key) in SEQUENCES" :key="key" class="flex justify-between">
          <span class="text-muted">{{ flat.find((item) => item.path === path)?.name ?? path }}</span>
          <span class="mono text-muted-2">g {{ key }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
