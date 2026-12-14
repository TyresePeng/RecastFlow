<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { CLI_IDS } from '@recastflow/core'
import { usePipelineStudio, type StudioMode } from '../../composables/usePipelineStudio'
import { isTextEntryTarget } from './studioUtils'
import DeployDrawer from '../DeployDrawer.vue'
import ConflictDialog from './ConflictDialog.vue'
import EdgeInspector from './EdgeInspector.vue'
import GraphEditor from './GraphEditor.vue'
import InputsEditor from './InputsEditor.vue'
import NodeInspector from './NodeInspector.vue'
import StepsEditor from './StepsEditor.vue'
import TemplatePalette from './TemplatePalette.vue'
import ValidationPanel from './ValidationPanel.vue'
import YamlEditor from './YamlEditor.vue'

const props = defineProps<{
  name: string
  projectId?: string
  initialYaml?: string
  initialStep?: string
  observation?: boolean
  captureWarnings?: string[]
}>()
const emit = defineEmits<{ created: [name: string] }>()

const studio = usePipelineStudio({
  name: props.name,
  projectId: props.projectId,
  observation: props.observation,
  captureWarnings: props.captureWarnings,
  initialDraft: props.initialYaml === undefined ? undefined : {
    yaml: props.initialYaml,
    observation: props.observation,
    warnings: props.captureWarnings,
  },
})
const {
  graph, yamlText, initialized, loadFatal, brokenBanner, targetsLost, localError, errorLocation,
  yamlPending, templates, mode, dirty, baseRevision,
  isNewDraft, restorableDraft, serverResult, validateError, dslError, clientIssues, issuesByNode,
  selectedIssues, selectedNodeId, selectedEdgeId, selectedNode, selectedEdge, selectedEdgeIndex,
  targetsHint, saving, saveMessage, saveError, saveEnabled, conflict, canUndo, canRedo,
} = studio
// 注意：observation / captureWarnings 模板直用 props（与 studio 内初值恒等，
// 且解构同名会触发 vue/no-dupe-keys——props 与 setup 绑定不允许重名）。
// captureWarnings 是 optional prop，收敛为非空列表供模板安全遍历。
const captureWarningsList = computed(() => props.captureWarnings ?? [])

const graphEditor = ref<InstanceType<typeof GraphEditor> | null>(null)
const yamlEditor = ref<InstanceType<typeof YamlEditor> | null>(null)
const deployOpen = ref(false)
const inputsOpen = ref(false)
const paletteOpen = ref(true)
const canDeploy = computed(() => !isNewDraft.value && !dirty.value && !saving.value && !yamlPending.value && graph.value !== null)
watch(canDeploy, allowed => { if (!allowed) deployOpen.value = false })
const allNodeIds = computed(() => graph.value?.nodes.map(node => node.id) ?? [])
watch(initialized, ready => {
  if (ready && props.initialYaml !== undefined && props.initialStep && allNodeIds.value.includes(props.initialStep)) {
    studio.selectNode(props.initialStep)
  }
})
const validationPending = computed(() => initialized.value && serverResult.value === null && validateError.value === null)

function setMode(next: StudioMode): void {
  mode.value = next
}

async function save(): Promise<void> {
  const result = await studio.save()
  if (result?.kind === 'created') emit('created', result.name)
}
async function saveCopy(name: string): Promise<void> {
  const result = await studio.saveAsCopy(name)
  if (result !== null) emit('created', result.name)
}

async function locateYamlError(): Promise<void> {
  if (mode.value === 'graph' || mode.value === 'steps') mode.value = 'split'
  await nextTick()
  if (errorLocation.value !== null) yamlEditor.value?.locate(errorLocation.value)
}

function onKeydown(event: KeyboardEvent): void {
  const key = event.key.toLowerCase()
  const modified = event.metaKey || event.ctrlKey
  if (modified && key === 'z') {
    event.preventDefault()
    event.stopPropagation()
    if (event.shiftKey) studio.redo()
    else studio.undo()
    return
  }
  if (modified && key === 'y') {
    event.preventDefault()
    event.stopPropagation()
    studio.redo()
    return
  }
  if (modified && key === 's') {
    event.preventDefault()
    void save()
    return
  }
  if (modified && key === 'd' && selectedNodeId.value !== null) {
    event.preventDefault()
    studio.duplicateNode()
    return
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') && !isTextEntryTarget(event.target)) {
    if (selectedNodeId.value !== null) {
      event.preventDefault()
      studio.deleteNode(selectedNodeId.value)
    } else if (selectedEdgeId.value !== null) {
      event.preventDefault()
      studio.deleteEdge(selectedEdgeId.value)
    }
  }
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault()
  event.returnValue = '未保存的修改将会丢失'
}

onBeforeRouteLeave(() => {
  if (!dirty.value) return true
  return window.confirm('未保存的修改将会丢失，确定要离开吗？')
})
watch(dirty, value => {
  if (value) window.addEventListener('beforeunload', onBeforeUnload)
  else window.removeEventListener('beforeunload', onBeforeUnload)
})
onMounted(() => {
  window.addEventListener('keydown', onKeydown, true)
  void studio.load()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('beforeunload', onBeforeUnload)
  studio.dispose()
})

defineExpose({
  graph,
  dirty,
  yamlText,
  selectedNodeId,
  selectedEdgeId,
  addNode: studio.addNode,
  connectEdge: studio.connectEdge,
  deleteNode: studio.deleteNode,
  deleteEdge: studio.deleteEdge,
  undo: studio.undo,
  redo: studio.redo,
  restoreDraft: studio.restoreDraft,
  loadLatest: studio.loadLatest,
})
</script>

<template>
  <main class="pipeline-studio">
    <header class="studio-header">
      <div class="studio-title-row">
        <RouterLink class="cf-back" to="/pipelines">← 流水线</RouterLink>
        <h1 data-testid="canvas-title">{{ name }}</h1>
        <span v-if="dirty" data-testid="dirty-dot" class="dirty-dot" title="本地草稿已自动保存，但尚未落盘">●</span>
        <span v-if="isNewDraft" class="draft-badge">新建草稿 · 尚未创建文件</span>
        <span v-else-if="dirty" class="draft-badge">本地草稿 · 未落盘</span>
        <span v-else-if="baseRevision !== null" class="revision">已保存</span>
        <button class="save-primary" data-testid="save" type="button" :disabled="!saveEnabled || saving" :title="saveEnabled ? '保存流水线' : '请先修复校验错误并等待最新校验'" @click="save">
          {{ saving ? '保存中…' : isNewDraft ? '创建流程' : '保存' }}
        </button>
        <button data-testid="deploy-open" type="button" :disabled="!canDeploy" @click="deployOpen = true">预览部署</button>
        <span v-if="dirty || saving" class="revision">保存后可预览部署</span>
        <span v-if="saveMessage !== null" data-testid="save-message" class="save-message">{{ saveMessage }}</span>
      </div>
      <div class="studio-config-row">
        <label class="pipeline-name">流程名称 <input data-testid="pipeline-name" type="text" :value="graph?.name ?? name" :disabled="graph === null" @change="studio.updateName(($event.target as HTMLInputElement).value)" /></label>
        <span v-if="baseRevision !== null" class="revision" :title="baseRevision">版本 {{ baseRevision.slice(0, 8) }}</span>
        <div class="targets-editor" data-testid="targets-editor" role="group" aria-label="部署目标 targets">
          <span class="targets-label">部署目标</span>
          <button
            v-for="target in CLI_IDS"
            :key="target"
            type="button"
            data-testid="target-chip"
            :data-value="target"
            :aria-pressed="graph?.targets.includes(target) ?? false"
            class="target-chip"
            :class="{ 'is-on': graph?.targets.includes(target) ?? false }"
            @click="studio.toggleTarget(target)"
          >{{ target }}</button>
          <span v-if="targetsHint !== null" data-testid="targets-hint" class="targets-hint">{{ targetsHint }}</span>
        </div>
        <button type="button" data-testid="inputs-open" :aria-expanded="inputsOpen" :disabled="graph === null"
          @click="inputsOpen = !inputsOpen">流程输入</button>
        <div class="mode-switch" role="group" aria-label="编辑器模式">
          <button type="button" data-testid="mode-steps" :aria-pressed="mode === 'steps'" :disabled="graph === null" @click="setMode('steps')">步骤</button>
          <button type="button" data-testid="mode-graph" :aria-pressed="mode === 'graph'" @click="setMode('graph')">画布</button>
          <button type="button" data-testid="mode-yaml" :aria-pressed="mode === 'yaml'" @click="setMode('yaml')">YAML</button>
          <button type="button" data-testid="mode-split" :aria-pressed="mode === 'split'" @click="setMode('split')">分栏</button>
        </div>
        <div class="history-actions">
          <button v-if="mode === 'graph' || mode === 'split'" type="button" :aria-pressed="paletteOpen" @click="paletteOpen = !paletteOpen">{{ paletteOpen ? '收起节点库' : '展开节点库' }}</button>
          <button type="button" data-testid="undo" :disabled="!canUndo" title="撤销（Ctrl/⌘ Z）" @click="studio.undo()">撤销</button>
          <button type="button" data-testid="redo" :disabled="!canRedo" title="重做（Shift Ctrl/⌘ Z）" @click="studio.redo()">重做</button>
        </div>
      </div>
      <InputsEditor v-if="inputsOpen && graph !== null" :graph="graph"
        :disabled="yamlPending || localError !== null" @change="studio.setInputs" />
    </header>

    <p v-if="loadFatal !== null" data-testid="load-fatal" class="error-banner">{{ loadFatal }}</p>
    <div v-if="brokenBanner !== null" data-testid="broken-banner" class="warning-banner">
      <p>yaml 已损坏——重建节点并保存即可修复：{{ brokenBanner }}</p>
      <p v-if="targetsLost" data-testid="salvage-warning">未能从原文件找回 targets</p>
    </div>
    <div v-if="observation" data-testid="observation-draft" class="observation-banner">
      <strong>观察会话草稿</strong>
      <span>首现顺序只用于生成草稿连线，不代表原始真实依赖；请在部署前确认节点、边与条件。</span>
      <ul v-if="captureWarningsList.length > 0" data-testid="studio-capture-warnings">
        <li v-for="warning in captureWarningsList" :key="warning">{{ warning }}</li>
      </ul>
    </div>
    <div v-if="restorableDraft !== null" data-testid="draft-recovery" class="recovery-banner">
      <span>发现 {{ restorableDraft.updatedAt }} 的本地草稿（未落盘，baseRevision: {{ restorableDraft.baseRevision ?? '无' }}）。</span>
      <button type="button" data-testid="restore-draft" @click="studio.restoreDraft()">恢复草稿</button>
      <button type="button" data-testid="discard-draft" @click="studio.discardDraft()">丢弃草稿</button>
    </div>
    <p v-if="saveError !== null" data-testid="save-error" class="error-banner">{{ saveError }}</p>
    <p v-if="graph?.groups?.length" data-testid="groups-yaml-notice" class="warning-banner">画布只显示顶层控制节点；group 内部节点请在 YAML 模式中查看和编辑。</p>

    <ValidationPanel
      :local-error="localError"
      :error-location="errorLocation"
      :server-result="serverResult"
      :validate-error="validateError"
      :client-issues="clientIssues"
      :pending="yamlPending || validationPending"
      @locate="locateYamlError"
    />
    <p v-if="dslError !== null" class="sr-only">{{ dslError }}</p>

    <div class="studio-body">
      <TemplatePalette v-if="(mode === 'graph' || mode === 'split') && paletteOpen" :templates="templates" @add="studio.addNode" />
      <div class="editor-modes" :class="`mode-${mode}`">
        <StepsEditor v-if="graph !== null && mode === 'steps'" :graph="graph" :selected="selectedNodeId" :disabled="yamlPending || localError !== null"
          @select-node="id => studio.selectNode(selectedNodeId === id ? null : id)" @select-edge="index => studio.selectEdge(`e-${index}`)"
          @add="(type, after) => studio.addNode(type, undefined, undefined, after)"
          @connect="(source, target, when) => studio.connectEdge({ source, target, when })">
          <NodeInspector v-if="selectedNode !== null" :key="selectedNode.id" guided
            :node="selectedNode" :all-node-ids="allNodeIds" :issues="selectedIssues" :templates="templates" :groups="graph.groups"
            @update="studio.updateNode" @rename="studio.renameNode" @delete="studio.deleteNode" @duplicate="studio.duplicateNode" />
        </StepsEditor>
        <GraphEditor
          v-if="graph !== null && (mode === 'graph' || mode === 'split')"
          ref="graphEditor"
          :graph="graph"
          :issues-by-node="issuesByNode"
          :selected-node-id="selectedNodeId"
          :selected-edge-id="selectedEdgeId"
          @connect="studio.connectEdge"
          @select-node="studio.selectNode"
          @select-edge="studio.selectEdge"
          @move-node="studio.updateNodePosition"
          @add="studio.addNode"
          @duplicate="studio.duplicateNode()"
          @layout="studio.autoLayout"
        />
        <YamlEditor
          v-if="initialized && (mode === 'yaml' || mode === 'split' || (mode === 'steps' && graph === null))"
          ref="yamlEditor"
          :value="yamlText"
          :error="localError"
          :error-location="errorLocation"
          @change="studio.onYamlChange"
        />
      </div>
      <NodeInspector
        v-if="(mode === 'graph' || mode === 'split') && selectedNode !== null"
        :node="selectedNode"
        :all-node-ids="allNodeIds"
        :issues="selectedIssues"
        :templates="templates"
        :groups="graph?.groups"
        @update="studio.updateNode"
        @rename="studio.renameNode"
        @delete="studio.deleteNode"
        @duplicate="studio.duplicateNode"
      />
      <EdgeInspector
        v-else-if="mode !== 'yaml' && selectedEdge !== null && selectedEdgeIndex !== null"
        :edge="selectedEdge"
        :index="selectedEdgeIndex"
        @update="studio.updateEdge"
        @delete="studio.deleteEdge(`e-${$event}`)"
      />
    </div>

    <ConflictDialog
      v-if="conflict !== null"
      :conflict="conflict"
      :name="name"
      :saving="saving"
      @load-latest="studio.loadLatest"
      @save-copy="saveCopy"
    />
    <DeployDrawer
      v-if="deployOpen && graph !== null"
      :name="name"
      :command-name="graph.name"
      :project-id="projectId"
      :targets="graph.targets"
      @close="deployOpen = false"
    />
  </main>
</template>

<style scoped>
.pipeline-studio { height: 100%; display: flex; flex-direction: column; gap: var(--cf-space-2); padding: var(--cf-gutter); box-sizing: border-box; overflow: auto; }
.studio-header { display: flex; flex-direction: column; gap: var(--cf-space-3); flex-shrink: 0; padding: 14px; background: var(--cf-surface); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); }
.studio-title-row, .studio-config-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--cf-space-3); }
h1 { margin: 0; font-size: 20px; }
.dirty-dot { color: var(--cf-blocked); }
.draft-badge, .revision { padding: 2px 7px; border-radius: var(--cf-radius-pill); background: var(--cf-blocked-bg); color: var(--cf-blocked); font-size: 11px; }
.revision { background: var(--cf-surface-muted); color: var(--cf-text-tertiary); font-family: var(--cf-font-mono); }
.pipeline-name { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--cf-text-tertiary); }
.pipeline-name input { width: 180px; padding: 4px 6px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); font-family: var(--cf-font-mono); }
.studio-header button { padding: 5px 10px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.studio-header button:disabled { opacity: 0.5; cursor: not-allowed; }
.studio-header .save-primary { margin-inline-start: auto; background: var(--cf-accent-fill); color: var(--cf-text-on-fill); border-color: transparent; }
.targets-editor { display: flex; align-items: center; gap: var(--cf-space-2); }
.targets-label { font-size: 12px; color: var(--cf-text-tertiary); text-transform: uppercase; }
.target-chip { padding: 2px 10px !important; border-radius: var(--cf-radius-pill) !important; font-size: 12px; }
.target-chip.is-on { background: var(--cf-accent-bg) !important; border-color: var(--cf-accent) !important; color: var(--cf-accent) !important; font-weight: 600; }
.targets-hint { color: var(--cf-blocked); font-size: 12px; }
.mode-switch, .history-actions { display: flex; gap: 3px; }
.mode-switch button[aria-pressed='true'] { background: var(--cf-accent-bg); border-color: var(--cf-accent); color: var(--cf-accent); }
.save-message { color: var(--cf-success); font-size: 13px; }
.error-banner, .warning-banner, .observation-banner, .recovery-banner { margin: 0; padding: var(--cf-space-2) var(--cf-space-3); border-radius: var(--cf-radius-sm); font-size: 13px; white-space: pre-wrap; }
.error-banner { background: var(--cf-danger-bg); border: 1px solid var(--cf-danger); color: var(--cf-danger); }
.warning-banner, .observation-banner { background: var(--cf-blocked-bg); border: 1px solid var(--cf-blocked); color: var(--cf-blocked); }
.warning-banner p { margin: 0; }
.observation-banner { display: flex; flex-wrap: wrap; gap: 8px; }
.observation-banner ul { flex-basis: 100%; margin: 0; padding-left: 20px; }
.recovery-banner { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; background: var(--cf-accent-bg); border: 1px solid var(--cf-accent); color: var(--cf-accent); }
.recovery-banner button { padding: 3px 8px; border: 1px solid currentColor; border-radius: var(--cf-radius-sm); background: transparent; color: inherit; cursor: pointer; }
.studio-body { flex: 1; min-height: 360px; display: flex; gap: var(--cf-space-3); overflow: hidden; }
.editor-modes { flex: 1; min-width: 0; min-height: 0; display: grid; gap: var(--cf-space-2); }
.editor-modes.mode-split { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 1000px) {
  .pipeline-studio { height: auto; min-height: 100%; overflow: visible; }
  .studio-body { min-height: 600px; }
  .editor-modes.mode-split { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
}
@media (max-width: 760px) {
  .studio-body { flex-direction: column; }
  .editor-modes { min-height: 420px; }
  .studio-body :deep(aside) { width: auto; max-width: none; }
}
</style>
