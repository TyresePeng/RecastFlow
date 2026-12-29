<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Pipeline } from '@recastflow/core'
import PipelineDirectoryNav from '../components/PipelineDirectoryNav.vue'
import SessionGraph from '../components/SessionGraph.vue'
import AppSelect from '../components/ui/AppSelect.vue'
import { useToast } from '../composables/useToast'
import { applyPipelineTemplate, getPipelineTemplate, getTemplates, listProjects, type ProjectSummary, type TemplateEntry } from '../lib/api'
import { yamlToGraph } from '../lib/graph'
import '../styles/workflow.css'

const route = useRoute()
const router = useRouter()
const { toast } = useToast()
const name = typeof route.params.template === 'string' ? route.params.template : ''
const projectQuery = typeof route.query.projectId === 'string' ? { projectId: route.query.projectId } : {}
const entries = ref<TemplateEntry[]>([])
const definition = ref<Pipeline>()
const projects = ref<ProjectSummary[]>([])
const selection = ref('')
const loading = ref(true)
const loadingProjects = ref(false)
const loadError = ref('')
const projectError = ref('')
const applyError = ref('')
const applying = ref(false)
const graph = computed(() => definition.value ? yamlToGraph(definition.value) : null)
const available = computed(() => projects.value.filter(item => item.valid !== false && item.templateWritable !== false))
const project = computed(() => available.value.find(item => item.id === selection.value))
const projectName = (item: ProjectSummary) => item.name || item.id
const options = computed(() => [{ value: '', label: '选择已识别的项目' }, ...available.value.map(item => {
  const label = projectName(item)
  const duplicate = available.value.some(other => other.id !== item.id && projectName(other) === label)
  return { value: item.id, label: duplicate ? `${label} · ${item.root || item.path || item.id}` : label }
})])
const descriptions = new Map([
  ['feature-dev', '从需求说明、计划和任务拆分，到实现、验证与人工评审。'],
  ['bugfix', '复现问题、修复、验证，再交给人工评审。'],
  ['refactor', '分析现状、制定计划、实施重构并验证。'],
  ['role-pack', '由产品、架构、开发和测试角色协作，最后人工评审。'],
])
const description = (item: TemplateEntry) => descriptions.get(item.name) ?? item.description

async function load(): Promise<void> {
  loadError.value = ''
  loading.value = true
  try {
    if (name) definition.value = await getPipelineTemplate(name)
    else entries.value = (await getTemplates()).pipelines
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '无法加载模板'
  } finally { loading.value = false }
}

async function loadProjects(): Promise<void> {
  projectError.value = ''
  loadingProjects.value = true
  try { projects.value = await listProjects() }
  catch (error) { projectError.value = error instanceof Error ? error.message : '无法加载项目' }
  finally { loadingProjects.value = false }
}

let mounted = true
onScopeDispose(() => { mounted = false })
async function apply(): Promise<void> {
  if (!definition.value || !project.value || applying.value) return
  const { id } = project.value
  applyError.value = ''
  applying.value = true
  try {
    const result = await applyPipelineTemplate(name, id)
    if (!mounted) return
    toast('模板已添加并编译', 'success')
    await router.push({ name: 'canvas', params: { name: result.name }, query: { projectId: result.projectId } })
  } catch (error) {
    applyError.value = error instanceof Error ? error.message : '无法应用模板'
  } finally { applying.value = false }
}

void load()
if (name) void loadProjects()
</script>

<template>
  <section class="cf-page workflow-page">
    <header class="cf-page-head workflow-head">
      <div>
        <RouterLink v-if="name" class="cf-back" :to="{ name: 'pipeline-templates', query: projectQuery }">← 返回内置模板</RouterLink>
        <p v-else class="cf-eyebrow">流水线目录</p>
        <h1>{{ name || '内置流水线模板' }}</h1>
        <p>{{ definition ? description(definition) : '先浏览流程，再将合适的模板添加到项目。' }}</p>
      </div>
    </header>
    <PipelineDirectoryNav v-if="!name" current="templates" :project-query="projectQuery" />
    <p v-if="loading" class="workflow-muted" role="status">正在加载模板…</p>
    <p v-else-if="loadError" class="workflow-error" role="alert">{{ loadError }} <button class="cf-button" type="button" @click="load">重试</button></p>
    <div v-else-if="definition" class="template-detail">
      <section class="workflow-panel apply-panel">
        <h2>添加到项目</h2>
        <p>应用后会生成流水线源文件和编译产物。同名文件不会被覆盖，可随后预览 CLI 部署。</p>
        <p v-if="loadingProjects" class="workflow-muted" role="status">正在加载项目…</p>
        <p v-else-if="projectError" class="workflow-error" role="alert">{{ projectError }} <button class="cf-button" type="button" @click="loadProjects">重试</button></p>
        <p v-else-if="!available.length" class="workflow-muted">没有可用的目标项目。项目需要已被工作台识别，且目录可访问。</p>
        <div v-else class="workflow-field">
          <span>目标项目</span>
          <AppSelect v-model="selection" aria-label="目标项目" :options="options" :disabled="applying" @update:model-value="applyError = ''" />
        </div>
        <p v-if="project" class="project-destination" :title="project.root || project.path">{{ project.root || project.path }}</p>
        <p v-if="applyError" class="workflow-error" role="alert">{{ applyError }}</p>
        <div class="cf-actions"><button class="cf-button cf-button--primary" type="button" :disabled="!project || applying || loadingProjects" @click="apply">{{ applying ? '正在添加并编译…' : '应用到项目' }}</button></div>
      </section>
      <section class="workflow-panel template-topology">
        <div class="cf-list-meta">
          <h2>流程拓扑</h2>
          <div class="workflow-tags"><span class="workflow-tag">只读 · {{ definition.nodes.length }} 个步骤</span><span v-for="target in definition.targets" :key="target" class="workflow-tag">{{ target }}</span></div>
        </div>
        <div v-if="graph" class="workflow-graph"><SessionGraph :graph="graph" :states="{}" open /></div>
      </section>
    </div>
    <ul v-else class="template-list" aria-label="内置流水线模板">
      <li v-for="item in entries" :key="item.name" class="workflow-panel template-card">
        <span class="workflow-tag">内置模板</span>
        <h2><RouterLink :to="{ name: 'pipeline-template', params: { template: item.name }, query: projectQuery }">{{ item.name }}</RouterLink></h2>
        <p>{{ description(item) }}</p>
        <span class="template-preview" aria-hidden="true">预览流程 →</span>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.template-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr)); gap: 12px; list-style: none; margin: 0; padding: 0; }
.template-card { display: grid; gap: 8px; position: relative; }
.template-card .workflow-tag { justify-self: start; }
.template-card p { margin: 0; }
.template-card a, .template-preview { color: var(--cf-accent); }
.template-card a::after { content: ''; position: absolute; inset: 0; }
.template-card:is(:hover, :focus-within) { border-color: var(--cf-accent); }
.template-preview { font-size: 13px; }
.template-detail { display: grid; gap: 16px; align-items: start; }
.apply-panel { display: grid; gap: 12px; }
.apply-panel p { margin: 0; }
.project-destination { overflow-wrap: anywhere; }
.template-topology .cf-list-meta { flex-wrap: wrap; gap: 8px; }
@media (min-width: 1040px) {
  .template-detail { grid-template-columns: minmax(0, 1fr) minmax(300px, 34%); grid-template-areas: 'topology apply'; }
  .apply-panel { grid-area: apply; }
  .template-topology { grid-area: topology; }
}
</style>
