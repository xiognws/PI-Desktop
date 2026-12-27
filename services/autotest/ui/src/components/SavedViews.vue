<script setup lang="ts">
/**
 * 保存的筛选视图：一排小标签 + 「保存当前筛选」。
 *
 * 只负责显示与输入；存哪、存得下不下由传入的 `save` 决定（`useSavedViews.save`），
 * 它返回的错误文案显示在输入框下面，所以空名字 / 重名 / 超过上限都不用弹窗。
 */
import { nextTick, ref } from 'vue'
import type { SavedView } from '@/lib/savedViews'
import { MAX_NAME } from '@/lib/savedViews'

const props = defineProps<{
  views: SavedView[]
  activeId?: string
  save: (name: string) => string
}>()

const emit = defineEmits<{
  (event: 'apply', id: string): void
  (event: 'remove', id: string): void
}>()

const open = ref(false)
const name = ref('')
const error = ref('')
const input = ref<HTMLInputElement | null>(null)

async function startSave() {
  open.value = true
  error.value = ''
  await nextTick()
  input.value?.focus()
}

function cancel() {
  open.value = false
  name.value = ''
  error.value = ''
}

function submit() {
  const message = props.save(name.value)
  if (message) {
    error.value = message
    return
  }
  cancel()
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2" data-saved-views>
    <span class="text-meta text-muted-2">视图</span>
    <span
      v-for="view in views"
      :key="view.id"
      class="inline-flex h-7 items-center gap-1 rounded-[8px] border px-2 text-meta"
      :class="
        view.id === activeId
          ? 'border-accent-line bg-accent-soft text-accent'
          : 'border-line-strong bg-surface text-fg'
      "
      :data-saved-view="view.name"
    >
      <button
        type="button"
        class="max-w-[12rem] truncate hover:underline"
        :title="`套用视图「${view.name}」`"
        :aria-pressed="view.id === activeId"
        @click="emit('apply', view.id)"
      >{{ view.name }}</button>
      <button
        type="button"
        class="px-0.5 text-muted hover:text-danger"
        :aria-label="`删除视图 ${view.name}`"
        :title="`删除视图「${view.name}」`"
        @click="emit('remove', view.id)"
      >×</button>
    </span>

    <form v-if="open" class="inline-flex flex-wrap items-center gap-1" @submit.prevent="submit">
      <input
        ref="input"
        v-model="name"
        :maxlength="MAX_NAME"
        aria-label="视图名称"
        placeholder="给这个筛选起个名字"
        class="h-7 w-44 rounded-[8px] border border-line-strong bg-surface px-2 text-meta text-fg placeholder:text-muted-2"
        :aria-invalid="Boolean(error)"
      />
      <button
        type="submit"
        class="h-7 rounded-[8px] bg-accent-solid px-2 text-meta text-white hover:bg-accent"
        title="把当前这组筛选存成视图"
      >保存</button>
      <button
        type="button"
        class="h-7 rounded-[8px] px-2 text-meta text-muted hover:text-fg"
        title="不存了"
        @click="cancel"
      >取消</button>
      <span v-if="error" class="text-meta text-danger" role="alert">{{ error }}</span>
    </form>
    <button
      v-else
      type="button"
      class="h-7 rounded-[8px] border border-line-strong px-2 text-meta text-fg hover:bg-surface-3"
      title="把当前的筛选条件存成一个视图，下次点一下就能套回来"
      @click="startSave"
    >保存当前筛选</button>
  </div>
</template>
