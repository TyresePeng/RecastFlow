import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { getHealth, listProjects, type ProjectSummary } from '../lib/api'

/** Explicit URLs pin project selection; the project workbench keeps its active-root fallback. */
export function useWorkflowProject() {
  const route = useRoute()
  const router = useRouter()
  const projects = ref<ProjectSummary[]>([])
  const global = ref(false)
  const activeProject = ref('')
  const loadingProjects = ref(true)
  const projectError = ref('')
  const explicit = computed(() => typeof route.query.projectId === 'string' ? route.query.projectId : '')
  const projectId = computed(() => explicit.value || (global.value
    ? projects.value.length === 1 ? projects.value[0]!.id : ''
    : activeProject.value))
  const projectOptions = computed(() => {
    const counts = new Map<string, number>()
    for (const { id, name } of projects.value) {
      const label = name || id
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return projects.value.map(item => {
      const name = item.name || item.id
      return { value: item.id, label: counts.get(name)! > 1 ? `${name} · ${item.root || item.path || item.id}` : name }
    })
  })
  const project = computed(() => projectOptions.value.find(item => item.value === projectId.value))
  const projectName = computed(() => project.value?.label || projectId.value || '当前项目')
  const selection = computed(() => global.value ? projectId.value : explicit.value)
  // Keep the placeholder separate from the effective ID so its label is accurate.
  const options = computed(() => [
    ...(global.value
      ? projects.value.length !== 1 ? [{ value: '', label: '选择项目' }] : []
      : [{ value: '', label: activeProject.value ? `当前项目 · ${activeProject.value}` : '当前项目' }]),
    ...projectOptions.value,
  ])
  const needsProject = computed(() => global.value && !projectId.value)
  const missingProject = computed(() => !!explicit.value && !project.value)
  const scopeQuery = computed(() => selection.value ? { projectId: selection.value } : {})

  async function loadProjects() {
    loadingProjects.value = true
    projectError.value = ''
    try {
      const [health, items] = await Promise.all([getHealth(), listProjects()])
      global.value = health.scope === 'global'
      activeProject.value = health.projectId ?? ''
      projects.value = items
    } catch (error) { projectError.value = error instanceof Error ? error.message : '无法加载项目' }
    finally { loadingProjects.value = false }
  }
  void loadProjects()

  function selectProject(id: string, path: string) {
    return router.push({ path, query: id ? { projectId: id } : {} })
  }

  return { projects, projectId, projectName, selection, options, needsProject, missingProject, scopeQuery, loadingProjects, projectError, loadProjects, selectProject }
}
