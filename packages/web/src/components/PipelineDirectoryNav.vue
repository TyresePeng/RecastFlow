<script setup lang="ts">
defineProps<{ current: 'projects' | 'templates'; projectQuery?: { projectId?: string } }>()
</script>

<template>
  <nav class="directory-nav" aria-label="流水线目录分类">
    <RouterLink :to="{ path: '/pipelines', query: projectQuery }" :aria-current="current === 'projects' ? 'page' : undefined">项目流水线</RouterLink>
    <RouterLink :to="{ name: 'pipeline-templates', query: projectQuery }" :aria-current="current === 'templates' ? 'page' : undefined">内置模板</RouterLink>
  </nav>
</template>

<style scoped>
.directory-nav { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px; width: fit-content; max-width: 100%; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface-muted); }
.directory-nav a { border-radius: var(--cf-radius-sm); padding: 8px 14px; color: var(--cf-text-secondary); text-decoration: none; font-size: 13px; font-weight: 600; }
.directory-nav a:hover { color: var(--cf-accent); }
.directory-nav a[aria-current='page'] { color: var(--cf-accent); background: var(--cf-surface); box-shadow: 0 1px 3px var(--cf-border-strong); }
</style>
