<template>
  <BackendGuard />
  <LiveRegion />
  <ToastHost />
  <router-view />
</template>

<script setup>
import BackendGuard from '@/components/backend-guard.vue'
import LiveRegion from '@/components/LiveRegion.vue'
import ToastHost from '@/components/ToastHost.vue'
</script>
