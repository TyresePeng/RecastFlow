<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Target } from '@recastflow/core'
import DeployDrawer from '../components/DeployDrawer.vue'
import SessionGraph from '../components/SessionGraph.vue'
import { yamlToGraph } from '../lib/graph'
import { getPipelineManifest, listPipelines, listProjects, startManagedRun, type ManifestDetail, type PipelineSummary } from '../lib/api'

const route = useRoute()
const router = useRouter()
const project = ref(typeof route.query.projectId === 'string' ? route.query.projectId : '')
const entries = ref<PipelineSummary[]>([])
const detail = ref<ManifestDetail>()
const error = ref('')
const loading = ref(true)
const deploy = ref(false)
const search = ref('')
const target = ref<Target>('claude-code')
const overrides = ref<Record<string, string>>({})
const runError = ref('')
const starting = ref(false)
const projects = ref<Awaited<ReturnType<typeof listProjects>>>([])
const matches = computed(() => entries.value.filter(entry => `${entry.name} ${entry.description ?? ''}`.includes(search.value.trim())))
const pipeline = computed(() => detail.value?.manifest.pipeline)
const capability = computed(() => detail.value?.managed.find(item => item.target === target.value))
const topology = computed(() => pipeline.value ? yamlToGraph(pipeline.value) : null)

async function start() {
  if (!detail.value || starting.value || !capability.value?.supported) return
  const snapshot = detail.value
  const projectId = snapshot.projectId
  const inputs: Record<string, string | string[]> = Object.create(null)
  for (const input of snapshot.manifest.pipeline.inputs ?? []) {
    if (!Object.hasOwn(overrides.value, input.name) || (input.type === 'list' && !overrides.value[input.name].trim())) continue
    inputs[input.name] = input.type === 'list' ? overrides.value[input.name].split(/\r?\n/).filter(Boolean) : overrides.value[input.name]
  }
  starting.value = true
  runError.value = ''
  try {
    const run = await startManagedRun(snapshot.name, { manifestHash: snapshot.manifest.manifestHash, target: target.value, inputs }, projectId)
    await router.push({ path: `/runs/${run.id}`, query: projectId ? { projectId } : {} })
  } catch (cause) { runError.value = cause instanceof Error ? cause.message : '无法启动运行' }
  finally { starting.value = false }
}

void listProjects().then(items => { projects.value = items }).catch(() => {})
watch(() => [route.params.name, project.value] as const, async ([name, id], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  detail.value = undefined
  entries.value = []
  deploy.value = false
  overrides.value = {}
  runError.value = ''
  error.value = ''
  loading.value = true
  try {
    if (typeof name === 'string') {
      const result = await getPipelineManifest(name, id || undefined)
      if (current) { detail.value = result; target.value = result.manifest.pipeline.targets[0] }
    } else {
      const result = await listPipelines({ projectId: id || undefined })
      if (current) entries.value = result
    }
  } catch (cause) {
    if (current) error.value = cause instanceof Error ? cause.message : '加载失败'
  } finally {
    if (current) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <section class="catalog">
    <h1>{{ pipeline?.name ?? '流水线目录' }}</h1>
    <label v-if="projects.length > 1">项目
      <select v-model="project">
        <option value="">当前项目</option>
        <option v-for="item in projects" :key="item.id" :value="item.id">{{ item.id }}</option>
      </select>
    </label>
    <p v-if="loading" role="status">正在加载…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <template v-else-if="pipeline && detail">
      <RouterLink :to="{ path: '/pipelines', query: project ? { projectId: project } : {} }">返回目录</RouterLink>
      <p>{{ pipeline.description }}</p>
      <p>目标：{{ pipeline.targets.join('、') }}</p>
      <p>版本：<code>{{ detail.manifest.manifestHash }}</code></p>
      <div v-if="topology" class="topology"><SessionGraph :graph="topology" :states="{}" open /></div>
      <h2>声明的输入</h2>
      <label>运行目标 <select v-model="target"><option v-for="item in pipeline.targets" :key="item">{{ item }}</option></select></label>
      <p v-if="capability && !capability.supported">不支持托管运行：{{ capability.error }}</p>
      <form v-else @submit.prevent="start">
        <label v-for="input in pipeline.inputs" :key="input.name" class="input-row">
          {{ input.name }}{{ input.required ? '（必填）' : '' }} {{ input.description }}
          <textarea v-if="input.type === 'list'" v-model="overrides[input.name]" placeholder="每行一项" :required="input.required" />
           <input v-else v-model="overrides[input.name]" :placeholder="input.default" :required="input.required && input.default === undefined" />
        </label>
        <button type="submit" :disabled="starting">开始托管运行</button>
        <p v-if="runError" role="alert">{{ runError }}</p>
      </form>
      <button type="button" @click="deploy = true">预览部署</button>
      <DeployDrawer v-if="deploy" :name="pipeline.name" :targets="pipeline.targets" :project-id="detail.projectId" @close="deploy = false" />
    </template>
    <template v-else>
      <p>流水线由项目代码维护。运行 <code>recastflow compile</code> 后在此查看生成的 manifest。</p>
      <label>搜索 <input v-model="search" type="search" /></label>
      <p v-if="!matches.length">没有可显示的流水线。</p>
      <ul v-else>
        <li v-for="entry in matches" :key="entry.file">
          <RouterLink v-if="entry.valid" :to="{ path: `/pipelines/${entry.name}`, query: entry.projectId ? { projectId: entry.projectId } : {} }">{{ entry.name }}</RouterLink>
          <strong v-else>{{ entry.name }}：{{ entry.error }}</strong>
          <p v-if="entry.description">{{ entry.description }}</p>
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.catalog { display: grid; gap: 12px; padding: 24px; overflow-wrap: anywhere; }
.catalog p { margin: 0; }
.topology { display: flex; height: 360px; border: 1px solid var(--cf-border); }
.input-row { display: block; margin-bottom: 8px; }
</style>
