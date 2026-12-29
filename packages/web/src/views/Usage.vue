<script setup lang="ts">
import { useRoute } from 'vue-router'
import TokenUsagePanel from '../components/TokenUsagePanel.vue'

const route = useRoute()
</script>

<template>
  <section class="cf-page">
    <header class="cf-page-head"><div><h1>用量</h1><p>查看已采集的模型请求和 Token，按项目、CLI 或模型追溯到会话。</p></div></header>
    <TokenUsagePanel :project="typeof route.query.projectId === 'string' ? route.query.projectId : ''"
      :initial-cli="typeof route.query.cli === 'string' ? route.query.cli : ''" />
  </section>
</template>
