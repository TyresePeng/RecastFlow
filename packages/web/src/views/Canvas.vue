<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { NodeType } from '@tyrese_guo_peng/recastflow-core'
import PipelineStudio from '../components/studio/PipelineStudio.vue'

const route = useRoute()
const router = useRouter()
const studio = ref<InstanceType<typeof PipelineStudio> | null>(null)

function queryText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.find((item): item is string => typeof item === 'string')
  return undefined
}

const pipelineName = computed(() => String(route.params.name ?? ''))
const projectId = computed(() => queryText(route.query.projectId))
const initialYaml = computed(() => queryText(route.query.initialYaml))
const initialStep = computed(() => queryText(route.query.initialStep))
const observation = computed(() => {
  const value = queryText(route.query.observation)
  return value === '1' || value === 'true'
})
const captureWarnings = computed(() => {
  const repeated = route.query.warning
  const warnings = (Array.isArray(repeated) ? repeated : [repeated])
    .filter((item): item is string => typeof item === 'string')
  const serialized = queryText(route.query.captureWarnings)
  if (serialized !== undefined) {
    try {
      const parsed: unknown = JSON.parse(serialized)
      if (Array.isArray(parsed)) {
        warnings.push(...parsed.filter((item): item is string => typeof item === 'string'))
      }
    } catch {
      warnings.push(serialized)
    }
  }
  return [...new Set(warnings)]
})
const studioKey = computed(() => JSON.stringify([
  pipelineName.value,
  projectId.value,
  initialYaml.value,
  initialStep.value,
  observation.value,
]))

async function onCreated(name: string): Promise<void> {
  await router.replace({
    path: `/pipelines/${encodeURIComponent(name)}`,
    query: projectId.value === undefined ? {} : { projectId: projectId.value },
  })
}

const graph = computed(() => studio.value?.graph ?? null)
const dirty = computed(() => studio.value?.dirty ?? false)
const yamlText = computed(() => studio.value?.yamlText ?? '')
const selectedNodeId = computed(() => studio.value?.selectedNodeId ?? null)
const selectedEdgeId = computed(() => studio.value?.selectedEdgeId ?? null)

function addNode(type: NodeType, template?: string, position?: { x: number; y: number }): void {
  studio.value?.addNode(type, template, position)
}
function connectEdge(connection: { source: string | null; target: string | null }): void {
  studio.value?.connectEdge(connection)
}
function deleteNode(id: string): void {
  studio.value?.deleteNode(id)
}
function deleteEdge(id: string): void {
  studio.value?.deleteEdge(id)
}

defineExpose({
  graph,
  dirty,
  yamlText,
  selectedNodeId,
  selectedEdgeId,
  addNode,
  connectEdge,
  deleteNode,
  deleteEdge,
  undo: () => studio.value?.undo(),
  redo: () => studio.value?.redo(),
  restoreDraft: () => studio.value?.restoreDraft(),
  loadLatest: () => studio.value?.loadLatest(),
})
</script>

<template>
  <PipelineStudio
    :key="studioKey"
    ref="studio"
    :name="pipelineName"
    :project-id="projectId"
    :initial-yaml="initialYaml"
    :initial-step="initialStep"
    :observation="observation"
    :capture-warnings="captureWarnings"
    @created="onCreated"
  />
</template>
