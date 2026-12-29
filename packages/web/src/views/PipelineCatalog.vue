<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import DeployDrawer from '../components/DeployDrawer.vue'
import PipelineDirectoryNav from '../components/PipelineDirectoryNav.vue'
import SessionGraph from '../components/SessionGraph.vue'
import AppSelect from '../components/ui/AppSelect.vue'
import EmptyState from '../components/ui/EmptyState.vue'
import StatusBadge from '../components/ui/StatusBadge.vue'
import { useWorkflowProject } from '../composables/useWorkflowProject'
import { yamlToGraph } from '../lib/graph'
import { getPipelineManifest, getPipelineSourceCount, listPipelines, type ManifestDetail, type PipelineSummary } from '../lib/api'
import '../styles/workflow.css'

const route = useRoute()
const { projects, projectId, projectName, selection, options, needsProject, missingProject, scopeQuery,
  loadingProjects, projectError, loadProjects, selectProject } = useWorkflowProject()
const entries = ref<PipelineSummary[]>([])
const detail = ref<ManifestDetail>()
const error = ref('')
const loading = ref(true)
const deploy = ref(false)
const search = ref('')
const sources = ref<number>()
const refresh = ref(0)
const matches = computed(() => entries.value.filter(entry => `${entry.name} ${entry.description ?? ''}`.toLowerCase().includes(search.value.trim().toLowerCase())))
const pipeline = computed(() => detail.value?.manifest.pipeline)
const topology = computed(() => pipeline.value ? yamlToGraph(pipeline.value) : null)

watch(() => [route.params.name, projectId.value, loadingProjects.value, needsProject.value || missingProject.value || !!projectError.value, refresh.value] as const,
  async ([name, id, waiting, unavailable], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  detail.value = undefined
  entries.value = []
  sources.value = undefined
  deploy.value = false
  error.value = ''
  loading.value = waiting || !unavailable
  if (waiting || unavailable) return
  try {
    if (typeof name === 'string') {
      const result = await getPipelineManifest(name, id || undefined)
       if (current) detail.value = result
    } else {
      const result = await listPipelines({ projectId: id || undefined })
      if (current) entries.value = result
      if (current && !result.length) {
        const sourceInfo = await getPipelineSourceCount(id || undefined).catch(() => undefined)
        if (current) sources.value = sourceInfo?.count
      }
    }
  } catch (cause) {
    if (current) error.value = cause instanceof Error ? cause.message : '加载失败'
  } finally {
    if (current) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <section class="cf-page workflow-page">
    <header class="cf-page-head workflow-head">
      <div>
        <RouterLink v-if="route.params.name" class="cf-back" :to="{ path: '/pipelines', query: scopeQuery }">← 返回目录</RouterLink>
        <p v-else class="cf-eyebrow">项目工作流</p>
        <h1>{{ pipeline?.name ?? '流水线目录' }}</h1>
        <p>{{ pipeline?.description || '查看项目的编译结果和流程拓扑，再预览 CLI 部署。' }}</p>
      </div>
      <div v-if="route.params.name && projectId && !missingProject" class="workflow-tags">
        <span class="workflow-tag">项目 · {{ projectName }}</span>
      </div>
    </header>
    <PipelineDirectoryNav v-if="!route.params.name" current="projects" :project-query="scopeQuery" />

    <div v-if="!route.params.name || needsProject || missingProject" class="workflow-toolbar">
      <label v-if="projects.length > 1 || (projects.length && missingProject)" class="workflow-project"><span>项目</span>
        <AppSelect aria-label="项目" :model-value="selection" :options="options" @update:model-value="selectProject($event, '/pipelines')" />
      </label>
      <span v-else-if="projectId && !missingProject" class="workflow-tag">项目 · {{ projectName }}</span>
      <div v-if="entries.length" class="workflow-field catalog-search">
        <input v-model="search" type="search" aria-label="搜索流水线" placeholder="搜索名称或说明" />
      </div>
      <span v-if="entries.length" class="catalog-count">{{ search.trim() ? `${matches.length} / ` : '' }}{{ entries.length }} 条流水线</span>
    </div>

    <p v-if="projectError" class="workflow-error" role="alert">无法加载项目：{{ projectError }} <button class="cf-button" type="button" @click="loadProjects">重试</button></p>
    <p v-else-if="loading" class="workflow-muted" role="status">正在加载流水线…</p>
    <EmptyState v-else-if="missingProject" class="workflow-empty" align="start" title="找不到链接中的项目" hint="请选择其他项目，或返回目录。">
      <RouterLink class="cf-button" to="/pipelines">返回项目目录</RouterLink>
    </EmptyState>
    <EmptyState v-else-if="needsProject" class="workflow-empty" align="start" :title="projects.length ? '先选择一个项目' : '还没有发现项目'"
      :hint="projects.length ? '使用上方项目选择器查看该项目的流水线。' : '在项目目录使用已接入的 Claude Code 或 OpenCode，记录出现后再刷新。'" />
    <p v-else-if="error" class="workflow-error" role="alert">{{ error }} <button class="cf-button" type="button" @click="refresh++">重新加载</button></p>
    <template v-else-if="pipeline && detail">
      <div class="detail-layout">
        <section class="workflow-panel action-panel deploy-panel">
          <h2>部署到 CLI</h2>
          <p>预览 Claude Code / OpenCode 的原生命令和文件差异，确认后再写入。</p>
          <div class="workflow-tags"><span v-for="item in pipeline.targets" :key="item" class="workflow-tag">{{ item }}</span></div>
          <div class="cf-actions"><button class="cf-button cf-button--primary" type="button" @click="deploy = true">预览部署</button></div>
        </section>
        <section class="workflow-panel topology-panel">
          <div class="cf-list-meta"><h2>流程拓扑</h2><span class="workflow-tag">只读 · {{ pipeline.nodes.length }} 个步骤</span></div>
          <div v-if="topology" class="workflow-graph" :class="{ 'is-compact': topology.nodes.length <= 3 }"><SessionGraph :graph="topology" :states="{}" open /></div>
          <p>版本 <code :title="detail.manifest.manifestHash">{{ detail.manifest.manifestHash.slice(0, 12) }}</code> · 修改源码后用 <code>recastflow compile</code> 更新。</p>
        </section>
      </div>
      <DeployDrawer v-if="deploy" :name="pipeline.name" :targets="pipeline.targets" :project-id="detail.projectId" @close="deploy = false" />
    </template>
    <template v-else>
      <EmptyState v-if="!entries.length" class="workflow-empty" align="start"
        :title="sources ? '项目有流水线源码，尚未编译' : sources === 0 ? '项目还没有流水线' : '没有找到编译结果'"
        :hint="sources === 0 ? '在项目根目录选择模板，再编译并刷新列表。' : '在项目根目录运行编译，生成目录文件后刷新页面。'">
        <div class="workflow-commands"><code v-if="sources === 0">recastflow init</code><code>recastflow compile</code></div>
      </EmptyState>
      <template v-else>
        <EmptyState v-if="!matches.length" class="workflow-empty" align="start" title="没有匹配的流水线" hint="试试其他名称或关键词。" />
        <ul v-else class="catalog-list" aria-label="流水线列表">
          <li v-for="entry in matches" :key="entry.file" class="catalog-row" :class="{ 'is-link': entry.valid }">
            <div class="catalog-copy">
              <h2><RouterLink v-if="entry.valid" :to="{ path: `/pipelines/${entry.name}`, query: { projectId: entry.projectId ?? projectId } }">{{ entry.name }}</RouterLink><span v-else>{{ entry.name }}</span></h2>
              <p v-if="entry.description || entry.error">{{ entry.valid ? entry.description : entry.error }}</p>
            </div>
            <div class="workflow-tags">
              <StatusBadge v-if="!entry.valid" status="failed" label="编译结果无效" />
              <template v-else>
                <span class="workflow-tag">{{ entry.nodes }} 步</span>
                <span v-for="item in entry.targets" :key="item" class="workflow-tag">{{ item }}</span>
              </template>
            </div>
            <span v-if="entry.valid" class="catalog-arrow" aria-hidden="true">→</span>
          </li>
        </ul>
      </template>
      <div v-if="!entries.length" class="cf-actions"><button class="cf-button" type="button" @click="refresh++">刷新目录</button></div>
    </template>
  </section>
</template>

<style scoped>
.workflow-toolbar .catalog-search { flex: 1 1 180px; max-width: 330px; }
.catalog-count { color: var(--cf-text-secondary); font-size: 13px; }
.catalog-list { list-style: none; padding: 0; margin: 0; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); }
.catalog-row { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, min(43%, 350px)) auto; align-items: center; gap: 12px; padding: 14px clamp(12px, 1.75vw, 20px); }
.catalog-row + .catalog-row { border-top: 1px solid var(--cf-border); }
.catalog-row.is-link:is(:hover, :focus-within) { background: var(--cf-surface-muted); }
.catalog-row:first-child { border-start-start-radius: inherit; border-start-end-radius: inherit; }
.catalog-row:last-child { border-end-start-radius: inherit; border-end-end-radius: inherit; }
.catalog-copy h2 { font-size: 16px; margin: 0; }
.catalog-copy a { color: var(--cf-accent); text-decoration: none; }
.catalog-copy a:hover { text-decoration: underline; }
.catalog-copy a::after { content: ''; position: absolute; inset: 0; }
.catalog-copy p { margin: 4px 0 0; color: var(--cf-text-secondary); font-size: 13px; line-height: 1.5; }
.catalog-arrow { color: var(--cf-accent); }
.detail-layout { display: grid; gap: 16px; align-items: start; }
.action-panel { display: grid; align-content: start; gap: 12px; }
.action-panel p { margin: 0; }
.topology-panel > p { margin-top: 10px; }
@media (min-width: 1040px) {
  .detail-layout { grid-template-columns: minmax(0, 1fr) minmax(300px, 34%); grid-template-areas: 'topology deploy'; }
  .topology-panel { grid-area: topology; }
  .deploy-panel { grid-area: deploy; }
}
@media (max-width: 650px) {
  .catalog-row { grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  .catalog-row .workflow-tags { grid-column: 1; grid-row: 2; }
  .catalog-arrow { grid-column: 2; grid-row: 1 / span 2; }
  .workflow-toolbar:has(.catalog-search) .workflow-project { flex-basis: 100%; }
}
</style>
