<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import type { NodeState } from '@recastflow/core'
import SessionGraph from '../components/SessionGraph.vue'
import { yamlToGraph } from '../lib/graph'
import { actOnManagedRun, getManagedRun, listProjects, listManagedRuns, managedRunStream, type ManagedRun, type ManagedSummary } from '../lib/api'

const route = useRoute()
const project = ref(typeof route.query.projectId === 'string' ? route.query.projectId : '')
const runs = ref<ManagedSummary[]>([])
const run = ref<ManagedRun>()
const error = ref('')
const pending = ref(false)
const retryConfirmed = ref(false)
const projects = ref<Awaited<ReturnType<typeof listProjects>>>([])
void listProjects().then(items => { projects.value = items }).catch(() => {})
const graph = computed(() => run.value ? yamlToGraph(run.value.manifest.pipeline) : null)
const states = computed<Record<string, NodeState>>(() => Object.fromEntries((run.value?.tasks ?? []).flatMap(task => {
  const states: Record<string, NodeState> = { running: 'running', succeeded: 'done', waiting_approval: 'blocked', failed: 'failed', interrupted: 'failed' }
  return states[task.status] ? [[task.id, states[task.status]]] : []
})))

watch(() => [route.params.id, project.value] as const, async ([id, selected], _, onCleanup) => {
  let current = true
  let stream: EventSource | undefined
  onCleanup(() => { current = false; stream?.close() })
  run.value = undefined
  runs.value = []
  retryConfirmed.value = false
  error.value = ''
  const projectId = selected || undefined
  try {
    if (typeof id !== 'string' || !id) {
      const history = await listManagedRuns(projectId)
      if (current) runs.value = history
      return
    }
    const snapshot = await getManagedRun(id, projectId)
    if (!current) return
    run.value = snapshot
    stream = new EventSource(managedRunStream(id, projectId))
    stream.onmessage = message => {
      if (!current) return
      run.value = JSON.parse(message.data) as ManagedRun
      if (['succeeded', 'failed', 'cancelled'].includes(run.value.status)) stream?.close()
    }
  } catch (cause) { if (current) error.value = cause instanceof Error ? cause.message : '加载失败' }
}, { immediate: true })

async function act(action: 'cancel' | 'approval' | 'retry', approved?: boolean) {
  if (!run.value || pending.value) return
  if (action === 'retry' && !retryConfirmed.value) return
  const id = run.value.id
  const selected = project.value
  pending.value = true
  error.value = ''
  try {
    const waiting = run.value.tasks.find(task => task.status === 'waiting_approval')
    if (action === 'approval' && (!waiting || approved === undefined)) return
    const updated = await actOnManagedRun(id, action, selected || undefined,
      waiting && approved !== undefined ? { taskId: waiting.id, approved } : undefined)
    if (run.value?.id === id && project.value === selected) {
      run.value = updated
      retryConfirmed.value = false
    }
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '操作失败' }
  finally { pending.value = false }
}
</script>

<template>
  <section class="managed-runs">
    <h1>托管运行</h1>
    <label v-if="projects.length > 1">项目 <select v-model="project"><option value="">当前项目</option><option v-for="item in projects" :key="item.id" :value="item.id">{{ item.id }}</option></select></label>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="run">
      <RouterLink :to="{ path: '/runs', query: project ? { projectId: project } : {} }">返回运行历史</RouterLink>
      <h2>{{ run.manifest.pipeline.name }}</h2>
      <p>{{ run.status }} · {{ run.target }} · <code>{{ run.manifest.manifestHash }}</code></p>
      <p v-if="run.error" role="alert">{{ run.error }}</p>
      <div v-if="graph" class="run-graph" data-testid="managed-run-graph"><SessionGraph :graph="graph" :states="states" open /></div>
      <ol><li v-for="task in run.tasks" :key="task.id">{{ task.id }}：{{ task.status }} <span v-if="task.sessionId">· {{ task.sessionId }}</span></li></ol>
      <div v-if="run.status === 'waiting_approval'">
        <button type="button" :disabled="pending" @click="act('approval', true)">批准</button>
        <button type="button" :disabled="pending" @click="act('approval', false)">拒绝</button>
      </div>
      <div v-if="run.status === 'interrupted'">
        <label><input v-model="retryConfirmed" type="checkbox" />我已确认上次进程结束，并检查了工作区变更。</label>
        <button type="button" :disabled="pending || !retryConfirmed" @click="act('retry')">重试中断任务</button>
      </div>
      <button v-if="['queued', 'running', 'waiting_approval'].includes(run.status)" type="button" :disabled="pending" @click="act('cancel')">取消运行</button>
    </template>
    <ul v-else><li v-for="item in runs" :key="item.id"><RouterLink :to="{ path: `/runs/${item.id}`, query: project ? { projectId: project } : {} }">{{ item.pipeline }} · {{ item.status }} · {{ new Date(item.createdAt).toLocaleString() }}</RouterLink></li></ul>
  </section>
</template>

<style scoped>
.managed-runs { padding: 24px; overflow-wrap: anywhere; }
.run-graph { display: flex; height: 360px; border: 1px solid var(--cf-border); }
</style>
