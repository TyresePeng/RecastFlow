import { computed, ref } from 'vue'
import { loadPipeline, type NodeType, type PipelineInput, type Target, type ValidationIssue } from '@recastflow/core'
import {
  createPipeline,
  getPipeline,
  getTemplates,
  listSkills,
  putPipeline,
  setPipelineProjectContext,
  validatePipeline,
  type PipelineDetail,
  type PipelineRequestOptions,
  type SkillSummary,
  type Templates,
  type ValidateResult,
} from '../lib/api'
import { graphToYaml, renameNodeId, yamlToGraph, type GraphData, type GraphEdge, type GraphNode } from '../lib/graph'
import { loadPositions, savePositions } from '../lib/positions'
import {
  changeGraphNodeType,
  cloneGraph,
  dagLayout,
  describeError,
  duplicateGraphNode,
  edgeIndex,
  graphPositions,
  inspectGraph,
  makeNode,
  narrowSaveConflict,
  salvageTargets,
  yamlErrorLocation,
  type SaveConflict,
  type StudioIssue,
  type YamlErrorLocation,
} from '../components/studio/studioUtils'
import {
  draftDiffersFromServer,
  loadStoredDraft,
  removeStoredDraft,
  storeDraft,
  type DraftStorage,
  type StoredPipelineDraft,
} from './pipelineDraftStore'

export type StudioMode = 'steps' | 'graph' | 'yaml' | 'split'
export type StudioInitialDraft = { yaml: string; observation?: boolean; warnings?: string[] }
export type StudioSaveOutcome = { kind: 'saved' | 'created' | 'copy'; name: string } | null

type StudioApi = {
  getPipeline: typeof getPipeline
  putPipeline: typeof putPipeline
  createPipeline: typeof createPipeline
  validatePipeline: typeof validatePipeline
  getTemplates: typeof getTemplates
  listSkills: typeof listSkills
}

export type PipelineStudioOptions = {
  name: string
  projectId?: string
  initialDraft?: StudioInitialDraft
  observation?: boolean
  captureWarnings?: string[]
  storage?: DraftStorage | null
  api?: Partial<StudioApi>
  validateDelay?: number
  yamlDelay?: number
}

export function usePipelineStudio(options: PipelineStudioOptions) {
  const api: StudioApi = {
    getPipeline: options.api?.getPipeline ?? getPipeline,
    putPipeline: options.api?.putPipeline ?? putPipeline,
    createPipeline: options.api?.createPipeline ?? createPipeline,
    validatePipeline: options.api?.validatePipeline ?? validatePipeline,
    getTemplates: options.api?.getTemplates ?? getTemplates,
    listSkills: options.api?.listSkills ?? listSkills,
  }
  const storage = options.storage === undefined
    ? (typeof localStorage === 'undefined' ? null : localStorage)
    : options.storage
  const routeName = options.name
  const projectId = ref(options.projectId)
  const observation = options.observation === true || options.initialDraft?.observation === true
  const captureWarnings = ref<string[]>([...new Set([
    ...(options.captureWarnings ?? []),
    ...(options.initialDraft?.warnings ?? []),
  ])])
  const mode = ref<StudioMode>(observation ? 'split' : 'steps')

  const graph = ref<GraphData | null>(null)
  const yamlText = ref('')
  const initialized = ref(false)
  const loading = ref(false)
  const loadFatal = ref<string | null>(null)
  const brokenBanner = ref<string | null>(null)
  const targetsLost = ref(false)
  const localError = ref<string | null>(null)
  const errorLocation = ref<YamlErrorLocation | null>(null)
  const yamlPending = ref(false)
  const builtInTemplates = ref<Templates | null>(null)
  const librarySkills = ref<SkillSummary[] | null>(null)
  const templates = computed<Templates | null>(() => {
    if (librarySkills.value === null) return builtInTemplates.value
    return {
      pipelines: builtInTemplates.value?.pipelines ?? [],
      agents: builtInTemplates.value?.agents ?? [],
      skills: librarySkills.value.filter(skill => skill.enabled !== false).map(({ name, description }) => ({ name, description })),
    }
  })
  const lastPersistedYaml = ref<string | null>(null)
  const baseRevision = ref<string | null>(null)
  const isNewDraft = ref(options.initialDraft !== undefined)
  const restorableDraft = ref<StoredPipelineDraft | null>(null)

  const serverResult = ref<ValidateResult | null>(null)
  const validateError = ref<string | null>(null)
  const validatedYaml = ref<string | null>(null)
  const saving = ref(false)
  const saveMessage = ref<string | null>(null)
  const saveError = ref<string | null>(null)
  const conflict = ref<SaveConflict | null>(null)

  const selectedNodeId = ref<string | null>(null)
  const selectedEdgeId = ref<string | null>(null)
  const targetsHint = ref<string | null>(null)

  const past = ref<string[]>([])
  const future = ref<string[]>([])
  const historyPending = ref(false)
  let pendingYamlBase: string | null = null

  let validateTimer: ReturnType<typeof setTimeout> | null = null
  let yamlTimer: ReturnType<typeof setTimeout> | null = null
  let historyTimer: ReturnType<typeof setTimeout> | null = null
  let positionsTimer: ReturnType<typeof setTimeout> | null = null
  let validateToken = 0
  let disposed = false

  const dirty = computed(() => initialized.value && (
    lastPersistedYaml.value === null || yamlText.value !== lastPersistedYaml.value
  ))
  const clientIssues = computed(() => inspectGraph(graph.value))
  const clientBlocking = computed(() => clientIssues.value.some(issue => issue.level === 'error'))
  const dslError = computed(() => {
    const result = serverResult.value
    return result !== null && !result.ok ? result.error : null
  })
  const saveEnabled = computed(() => dirty.value
    && !saving.value
    && conflict.value === null
    && localError.value === null
    && !yamlPending.value
    && !clientBlocking.value
    && serverResult.value !== null
    && serverResult.value.ok
    && validatedYaml.value === yamlText.value)

  const issuesByNode = computed<Map<string, StudioIssue[]>>(() => {
    const map = new Map<string, StudioIssue[]>()
    const push = (id: string, issue: StudioIssue): void => {
      const list = map.get(id)
      if (list === undefined) map.set(id, [issue])
      else list.push(issue)
    }
    for (const issue of clientIssues.value) {
      if (issue.node !== undefined) push(issue.node, issue)
    }
    const result = serverResult.value
    if (result?.ok) {
      for (const warning of result.warnings as ValidationIssue[]) {
        if (warning.node !== undefined) push(warning.node, { level: warning.level, message: warning.message })
      }
    }
    return map
  })

  const selectedNode = computed(() => graph.value?.nodes.find(node => node.id === selectedNodeId.value) ?? null)
  const selectedEdgeIndex = computed(() => selectedEdgeId.value === null ? null : edgeIndex(selectedEdgeId.value))
  const selectedEdge = computed(() => {
    const index = selectedEdgeIndex.value
    return index === null ? null : graph.value?.edges[index] ?? null
  })
  const selectedIssues = computed(() => selectedNodeId.value === null
    ? []
    : issuesByNode.value.get(selectedNodeId.value) ?? [])
  const canUndo = computed(() => past.value.length > 0 || historyPending.value)
  const canRedo = computed(() => future.value.length > 0 && !historyPending.value)

  function requestOptions(): PipelineRequestOptions {
    return projectId.value === undefined ? {} : { projectId: projectId.value }
  }

  function getDetail(name = routeName): Promise<PipelineDetail> {
    return projectId.value === undefined ? api.getPipeline(name) : api.getPipeline(name, requestOptions())
  }

  let ownedDraft: ReturnType<typeof storeDraft> = null
  function persistDraft(): void {
    if (storage === null || !initialized.value) return
    if (!dirty.value) {
      const current = loadStoredDraft(storage, projectId.value, routeName)
      if (ownedDraft && current && current.updatedAt === ownedDraft.updatedAt && current.yaml === ownedDraft.yaml &&
          current.baseRevision === ownedDraft.baseRevision && current.isNew === ownedDraft.isNew) {
        removeStoredDraft(storage, projectId.value, routeName)
      }
      ownedDraft = null
      return
    }
    ownedDraft = storeDraft(storage, projectId.value, routeName, yamlText.value, baseRevision.value, isNewDraft.value)
  }

  function clearRestorableIfCurrent(detail: PipelineDetail): void {
    if (storage === null) return
    const stored = loadStoredDraft(storage, projectId.value, routeName)
    if (stored === null) return
    if (draftDiffersFromServer(stored, detail)) restorableDraft.value = stored
    else removeStoredDraft(storage, projectId.value, routeName)
  }

  function resetHistory(text: string): void {
    past.value = []
    future.value = []
    pendingYamlBase = null
    historyPending.value = false
    yamlText.value = text
  }

  /** 将 loadPipeline 结论应用到图。非初始 YAML 失败时严格保留最后可用图。 */
  function applyParsed(text: string, initial = false): string {
    const loaded = loadPipeline(text)
    yamlPending.value = false
    localError.value = loaded.ok ? null : loaded.error
    errorLocation.value = yamlErrorLocation(text, loaded.ok ? null : loaded.error)
    if (loaded.ok) {
      const previousEdge = selectedEdge.value
      graph.value = yamlToGraph(loaded.pipeline, {
        ...loadPositions(routeName),
        ...graphPositions(graph.value),
      })
      brokenBanner.value = null
      targetsLost.value = false
      if (previousEdge) {
        const index = graph.value.edges.findIndex(edge => edge.from === previousEdge.from && edge.to === previousEdge.to)
        selectedEdgeId.value = index < 0 ? null : `e-${index}`
      }
      pruneSelection()
      return text
    }
    if (initial || graph.value === null) {
      const salvaged = salvageTargets(text)
      targetsLost.value = salvaged === null
      graph.value = { name: routeName, targets: salvaged ?? ['claude-code'], nodes: [], edges: [] }
      if (initial) brokenBanner.value = loaded.error
      return graphToYaml(graph.value)
    }
    return text
  }

  function pruneSelection(): void {
    if (selectedNodeId.value !== null && !graph.value?.nodes.some(node => node.id === selectedNodeId.value)) {
      selectedNodeId.value = null
    }
    const index = selectedEdgeIndex.value
    if (index !== null && (graph.value === null || index >= graph.value.edges.length)) selectedEdgeId.value = null
  }

  async function loadTemplates(): Promise<void> {
    try {
      const result = await api.getTemplates()
      if (!disposed) builtInTemplates.value = result
    } catch {
      if (!disposed) builtInTemplates.value = null
    }
  }

  async function loadLibrarySkills(): Promise<void> {
    try {
      const result = await api.listSkills()
      if (!disposed) librarySkills.value = result
    } catch {
      if (!disposed) librarySkills.value = null
    }
  }

  async function load(): Promise<void> {
    if (loading.value || initialized.value) return
    loading.value = true
    loadFatal.value = null
    setPipelineProjectContext(projectId.value)
    void loadTemplates()
    void loadLibrarySkills()
    try {
      let validationText: string
      if (options.initialDraft !== undefined) {
        baseRevision.value = null
        lastPersistedYaml.value = null
        isNewDraft.value = true
        resetHistory(options.initialDraft.yaml)
        initialized.value = true
        validationText = applyParsed(options.initialDraft.yaml, true)
        const stored = storage === null ? null : loadStoredDraft(storage, projectId.value, routeName)
        if (stored?.isNew && stored.yaml !== options.initialDraft.yaml) restorableDraft.value = stored
        // 恢复提示尚未处理时，初始观察 YAML 不得覆盖更新的本地草稿。
        if (restorableDraft.value === null) persistDraft()
      } else {
        const detail = await getDetail()
        if (disposed) return
        if (projectId.value === undefined && detail.projectId !== undefined) {
          projectId.value = detail.projectId
          setPipelineProjectContext(detail.projectId)
        }
        baseRevision.value = detail.revision ?? null
        lastPersistedYaml.value = detail.yaml
        isNewDraft.value = false
        resetHistory(detail.yaml)
        initialized.value = true
        validationText = applyParsed(detail.yaml, true)
        clearRestorableIfCurrent(detail)
      }
      scheduleValidation(validationText)
    } catch (error) {
      loadFatal.value = describeError(error, '加载失败')
    } finally {
      loading.value = false
    }
  }

  function scheduleValidation(text: string): void {
    serverResult.value = null
    validatedYaml.value = null
    validateError.value = null
    const token = ++validateToken
    if (validateTimer !== null) clearTimeout(validateTimer)
    validateTimer = setTimeout(() => {
      validateTimer = null
      void runValidation(text, token)
    }, options.validateDelay ?? 500)
  }

  async function runValidation(text: string, token: number): Promise<void> {
    if (disposed || routeName === '') return
    try {
      const result = projectId.value === undefined
        ? await api.validatePipeline(routeName, text)
        : await api.validatePipeline(routeName, text, requestOptions())
      if (disposed || token !== validateToken) return
      serverResult.value = result
      validatedYaml.value = text
    } catch (error) {
      if (disposed || token !== validateToken) return
      serverResult.value = null
      validatedYaml.value = null
      validateError.value = describeError(error, '校验失败')
    }
  }

  function afterDraftChange(): void {
    saveMessage.value = null
    saveError.value = null
    if (conflict.value !== null) conflict.value = { ...conflict.value, localYaml: yamlText.value }
    // 用户忽略恢复提示并继续编辑，即以当前编辑内容作为新的唯一自动草稿。
    if (restorableDraft.value !== null && restorableDraft.value.yaml !== yamlText.value) {
      restorableDraft.value = null
    }
    persistDraft()
    scheduleValidation(yamlText.value)
  }

  function pushHistory(text: string): void {
    if (past.value.at(-1) !== text) past.value.push(text)
    if (past.value.length > 100) past.value.splice(0, past.value.length - 100)
    future.value = []
  }

  function flushYamlHistory(): void {
    if (historyTimer !== null) clearTimeout(historyTimer)
    historyTimer = null
    if (pendingYamlBase !== null && pendingYamlBase !== yamlText.value) pushHistory(pendingYamlBase)
    pendingYamlBase = null
    historyPending.value = false
  }

  function onYamlChange(text: string): void {
    if (!initialized.value || text === yamlText.value) return
    if (pendingYamlBase === null) {
      pendingYamlBase = yamlText.value
      historyPending.value = true
    }
    yamlText.value = text
    yamlPending.value = true
    brokenBanner.value = null
    future.value = []
    if (yamlTimer !== null) clearTimeout(yamlTimer)
    yamlTimer = setTimeout(() => {
      yamlTimer = null
      applyParsed(yamlText.value)
    }, options.yamlDelay ?? 300)
    if (historyTimer !== null) clearTimeout(historyTimer)
    historyTimer = setTimeout(flushYamlHistory, 600)
    afterDraftChange()
  }

  function syncYamlNow(): void {
    if (yamlTimer !== null) clearTimeout(yamlTimer)
    yamlTimer = null
    applyParsed(yamlText.value)
  }

  function commitGraph(next: GraphData): void {
    flushYamlHistory()
    if (yamlTimer !== null) clearTimeout(yamlTimer)
    yamlTimer = null
    const text = graphToYaml(next)
    if (text === yamlText.value) return
    pushHistory(yamlText.value)
    yamlText.value = text
    yamlPending.value = false
    graph.value = next
    const loaded = loadPipeline(text)
    localError.value = loaded.ok ? null : loaded.error
    errorLocation.value = null
    brokenBanner.value = null
    afterDraftChange()
  }

  function mutateGraph(mutator: (draft: GraphData) => void): void {
    if (!prepareGraphEdit() || graph.value === null) return
    const next = cloneGraph(graph.value)
    mutator(next)
    commitGraph(next)
  }

  function prepareGraphEdit(): boolean {
    if (yamlPending.value) syncYamlNow()
    return localError.value === null || brokenBanner.value !== null
  }

  function addNode(type: NodeType, template?: string, position?: { x: number; y: number }, after?: { from: string; when: 'always' | 'on-success' | 'on-failure' }): void {
    if (!prepareGraphEdit() || graph.value === null || (after && !graph.value.nodes.some(node => node.id === after.from))) return
    const node = makeNode(graph.value, type, template, position)
    mutateGraph(draft => {
      draft.nodes.push(node)
      if (after) draft.edges.push({ ...after, to: node.id })
    })
    selectedNodeId.value = node.id
    selectedEdgeId.value = null
  }

  function duplicateNode(id = selectedNodeId.value): void {
    if (!prepareGraphEdit() || graph.value === null || id === null) return
    const copy = duplicateGraphNode(graph.value, id)
    if (copy === null) return
    mutateGraph(draft => { draft.nodes.push(copy) })
    selectedNodeId.value = copy.id
    selectedEdgeId.value = null
  }

  function connectEdge(connection: { source: string | null; target: string | null; when?: 'always' | 'on-success' | 'on-failure' }): void {
    const { source, target, when } = connection
    if (!prepareGraphEdit() || graph.value === null || source === null || target === null || source === target ||
        !graph.value.nodes.some(node => node.id === source) || !graph.value.nodes.some(node => node.id === target)) return
    if (graph.value.edges.some(edge => edge.from === source && edge.to === target)) return
    mutateGraph(draft => { draft.edges.push({ from: source, to: target, ...(when && when !== 'always' ? { when } : {}) }) })
  }

  function deleteNode(id: string): void {
    mutateGraph(draft => {
      draft.nodes = draft.nodes.filter(node => node.id !== id)
      draft.edges = draft.edges.filter(edge => edge.from !== id && edge.to !== id)
    })
    if (selectedNodeId.value === id) selectedNodeId.value = null
  }

  function deleteEdge(id: string): void {
    const index = edgeIndex(id)
    if (index === null || graph.value === null || index >= graph.value.edges.length) return
    const edge = graph.value.edges[index]!
    if (!prepareGraphEdit()) return
    const selected = selectedEdge.value
    mutateGraph(draft => { draft.edges = draft.edges.filter(item => item.from !== edge.from || item.to !== edge.to) })
    const next = selected ? graph.value.edges.findIndex(item => item.from === selected.from && item.to === selected.to) : -1
    selectedEdgeId.value = next < 0 ? null : `e-${next}`
  }

  function updateNode(id: string, patch: Partial<Omit<GraphNode, 'id' | 'position'>>): void {
    mutateGraph(draft => {
      const index = draft.nodes.findIndex(node => node.id === id)
      if (index < 0) return
      const current = draft.nodes[index]
      if (current === undefined) return
      draft.nodes[index] = patch.type !== undefined && patch.type !== current.type
        ? changeGraphNodeType({ ...current, ...patch }, patch.type)
        : { ...current, ...patch, position: current.position }
    })
  }

  function renameNode(id: string, nextId: string): boolean {
    if (!prepareGraphEdit() || graph.value === null || !/^[a-z][a-z0-9-]*$/.test(nextId)
      || graph.value.nodes.some(node => node.id === nextId && node.id !== id)) return false
    const next = renameNodeId(cloneGraph(graph.value), id, nextId)
    if (next === graph.value) return true
    commitGraph(next)
    selectedNodeId.value = nextId
    return true
  }

  function updateEdge(index: number, patch: Partial<Pick<GraphEdge, 'when' | 'label'>>): void {
    const original = graph.value?.edges[index]
    if (!original) return
    mutateGraph(draft => {
      const index = draft.edges.findIndex(edge => edge.from === original.from && edge.to === original.to)
      const edge = draft.edges[index]
      if (edge === undefined) return
      draft.edges[index] = { ...edge, ...patch }
      if (patch.label === '') delete draft.edges[index]?.label
    })
  }

  function updateName(name: string): void {
    mutateGraph(draft => { draft.name = name })
  }

  function setInputs(inputs: PipelineInput[]): void {
    mutateGraph(draft => {
      if (inputs.length === 0) delete draft.inputs
      else draft.inputs = inputs.map(input => ({ ...input }))
    })
  }

  function toggleTarget(target: Target): void {
    if (!prepareGraphEdit() || graph.value === null) return
    targetsHint.value = null
    if (graph.value.targets.includes(target) && graph.value.targets.length === 1) {
      targetsHint.value = '至少保留一个 target'
      return
    }
    mutateGraph(draft => {
      draft.targets = draft.targets.includes(target)
        ? draft.targets.filter(item => item !== target)
        : [...draft.targets, target]
    })
  }

  function writePositions(): void {
    if (graph.value === null) return
    savePositions(routeName, graphPositions(graph.value), graph.value.nodes.map(node => node.id))
  }

  function schedulePositions(): void {
    if (positionsTimer !== null) clearTimeout(positionsTimer)
    positionsTimer = setTimeout(() => {
      positionsTimer = null
      writePositions()
    }, 300)
  }

  function updateNodePosition(id: string, position: { x: number; y: number }): void {
    if (graph.value === null) return
    graph.value = {
      ...graph.value,
      nodes: graph.value.nodes.map(node => node.id === id ? { ...node, position: { ...position } } : node),
    }
    schedulePositions()
  }

  function autoLayout(): void {
    if (graph.value === null) return
    graph.value = dagLayout(graph.value)
    schedulePositions()
  }

  function selectNode(id: string | null): void {
    selectedNodeId.value = id
    if (id !== null) selectedEdgeId.value = null
  }

  function selectEdge(id: string | null): void {
    selectedEdgeId.value = id
    if (id !== null) selectedNodeId.value = null
  }

  function applyHistorical(text: string): void {
    if (yamlTimer !== null) clearTimeout(yamlTimer)
    yamlTimer = null
    yamlText.value = text
    const validationText = applyParsed(text)
    afterDraftChange()
    if (validationText !== text) scheduleValidation(validationText)
  }

  function undo(): void {
    flushYamlHistory()
    const previous = past.value.pop()
    if (previous === undefined) return
    future.value.push(yamlText.value)
    applyHistorical(previous)
  }

  function redo(): void {
    flushYamlHistory()
    const next = future.value.pop()
    if (next === undefined) return
    past.value.push(yamlText.value)
    applyHistorical(next)
  }

  function restoreDraft(): void {
    const draft = restorableDraft.value
    if (draft === null) return
    baseRevision.value = draft.baseRevision
    isNewDraft.value = draft.isNew
    resetHistory(draft.yaml)
    initialized.value = true
    const validationText = applyParsed(draft.yaml)
    restorableDraft.value = null
    afterDraftChange()
    if (validationText !== draft.yaml) scheduleValidation(validationText)
  }

  function discardDraft(): void {
    if (storage !== null) removeStoredDraft(storage, projectId.value, routeName)
    restorableDraft.value = null
  }

  async function refreshRevision(): Promise<void> {
    try {
      const detail = await getDetail()
      baseRevision.value = detail.revision ?? null
      if (projectId.value === undefined && detail.projectId !== undefined) projectId.value = detail.projectId
    } catch {
      // PUT 已成功；revision 刷新失败时下一次保存退回旧契约，不伪报保存失败。
      baseRevision.value = null
    }
  }

  async function save(): Promise<StudioSaveOutcome> {
    if (!saveEnabled.value) return null
    flushYamlHistory()
    const text = yamlText.value
    const wasNew = isNewDraft.value
    const previousRevision = baseRevision.value
    const saveName = wasNew ? graph.value?.name ?? routeName : routeName
    let createdName = saveName
    saving.value = true
    saveMessage.value = null
    saveError.value = null
    try {
      let resultRevision: string | undefined
      if (wasNew) {
        const created = await api.createPipeline({
          name: saveName,
          yaml: text,
          ...(projectId.value === undefined ? {} : { projectId: projectId.value }),
        })
        createdName = created.name
        resultRevision = created.revision
      } else {
        const saveOptions = {
          ...(projectId.value === undefined ? {} : { projectId: projectId.value }),
          ...(previousRevision === null ? {} : { baseRevision: previousRevision }),
        }
        const result = Object.keys(saveOptions).length === 0
          ? await api.putPipeline(routeName, text)
          : await api.putPipeline(routeName, text, saveOptions)
        resultRevision = result.revision
      }
      lastPersistedYaml.value = text
      baseRevision.value = resultRevision ?? null
      isNewDraft.value = false
      conflict.value = null
      restorableDraft.value = null
      saveMessage.value = wasNew ? '草稿已创建' : '已保存'
      if (!wasNew && resultRevision === undefined && previousRevision !== null) await refreshRevision()
      if (storage !== null) {
        removeStoredDraft(storage, projectId.value, routeName)
        // 保存请求在途时产生的新编辑仍属未落盘草稿，不能随旧文本成功回包一起清除。
        if (yamlText.value !== text) {
          storeDraft(storage, projectId.value, wasNew ? createdName : routeName,
            yamlText.value, baseRevision.value, false)
        }
      }
      return { kind: wasNew ? 'created' : 'saved', name: wasNew ? createdName : saveName }
    } catch (error) {
      const saveConflict = narrowSaveConflict(error, yamlText.value)
      if (saveConflict !== null) conflict.value = saveConflict
      else saveError.value = describeError(error, wasNew ? '创建失败' : '保存失败')
      return null
    } finally {
      saving.value = false
    }
  }

  function loadLatest(): void {
    const current = conflict.value
    if (current === null) return
    if (storage !== null) {
      restorableDraft.value = storeDraft(
        storage,
        projectId.value,
        routeName,
        current.localYaml,
        baseRevision.value,
        isNewDraft.value,
      )
    }
    baseRevision.value = current.remoteRevision
    lastPersistedYaml.value = current.remoteYaml
    isNewDraft.value = false
    resetHistory(current.remoteYaml)
    const validationText = applyParsed(current.remoteYaml, true)
    conflict.value = null
    saveMessage.value = '已加载最新落盘版本；冲突前本地草稿仍可恢复'
    scheduleValidation(validationText)
  }

  async function saveAsCopy(name: string): Promise<StudioSaveOutcome> {
    const loaded = loadPipeline(yamlText.value)
    if (!loaded.ok) {
      saveError.value = '请先修复 YAML，再另存副本'
      return null
    }
    saving.value = true
    saveError.value = null
    try {
      const copy = yamlToGraph(loaded.pipeline, graphPositions(graph.value))
      copy.name = name
      const yaml = graphToYaml(copy)
      await api.createPipeline({
        name,
        yaml,
        ...(projectId.value === undefined ? {} : { projectId: projectId.value }),
      })
      saveMessage.value = `已创建副本 ${name}`
      return { kind: 'copy', name }
    } catch (error) {
      saveError.value = describeError(error, '另存副本失败')
      return null
    } finally {
      saving.value = false
    }
  }

  function dispose(): void {
    disposed = true
    validateToken++
    for (const timer of [validateTimer, yamlTimer, historyTimer, positionsTimer]) {
      if (timer !== null) clearTimeout(timer)
    }
    if (positionsTimer !== null) writePositions()
    setPipelineProjectContext(undefined)
  }

  return {
    graph,
    yamlText,
    initialized,
    loading,
    loadFatal,
    brokenBanner,
    targetsLost,
    localError,
    errorLocation,
    yamlPending,
    templates,
    projectId,
    mode,
    observation,
    captureWarnings,
    dirty,
    baseRevision,
    isNewDraft,
    restorableDraft,
    serverResult,
    validateError,
    dslError,
    clientIssues,
    issuesByNode,
    selectedIssues,
    selectedNodeId,
    selectedEdgeId,
    selectedNode,
    selectedEdge,
    selectedEdgeIndex,
    targetsHint,
    saving,
    saveMessage,
    saveError,
    saveEnabled,
    conflict,
    canUndo,
    canRedo,
    load,
    onYamlChange,
    syncYamlNow,
    addNode,
    duplicateNode,
    connectEdge,
    deleteNode,
    deleteEdge,
    updateNode,
    renameNode,
    updateEdge,
    updateName,
    setInputs,
    toggleTarget,
    updateNodePosition,
    autoLayout,
    selectNode,
    selectEdge,
    undo,
    redo,
    restoreDraft,
    discardDraft,
    save,
    loadLatest,
    saveAsCopy,
    dispose,
  }
}
