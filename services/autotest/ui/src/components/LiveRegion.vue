<script setup lang="ts">
import { useAnnounced } from '@/composables/useAnnounce'

const message = useAnnounced()
</script>

<template>
  <!-- 读屏专用的状态播报区：不占视觉布局，文案由 announce() 写入 -->
  <p role="status" aria-live="polite" aria-atomic="true" class="sr-only">{{ message }}</p>
</template>
