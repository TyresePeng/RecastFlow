<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { ID_PATTERN, NODE_TYPES, type NodeType } from '@recastflow/core'
import type { Templates } from '../../lib/api'
import type { GraphNode } from '../../lib/graph'
import AppCombobox from '../ui/AppCombobox.vue'
import AppSelect from '../ui/AppSelect.vue'
import type { StudioIssue } from './studioUtils'
import { roleTemplateLabel, stepCopy } from './stepCopy'

const props = defineProps<{
  node: GraphNode
  allNodeIds: string[]
  issues: StudioIssue[]
  templates: Templates | null
  guided?: boolean
}>()

const emit = defineEmits<{
  update: [id: string, patch: Partial<Omit<GraphNode, 'id' | 'position'>>]
  rename: [id: string, nextId: string]
  delete: [id: string]
  duplicate: [id: string]
}>()

const idDraft = ref('')
const toolsDraft = ref('')
watch(
  () => [props.node.id, props.node.tools] as const,
  () => {
    idDraft.value = props.node.id
    toolsDraft.value = props.node.tools?.join(', ') ?? ''
  },
  { immediate: true },
)

const idError = computed(() => {
  const next = idDraft.value.trim()
  if (next === props.node.id) return null
  if (next === '' || !ID_PATTERN.test(next)) return `id 必须匹配 ${ID_PATTERN}`
  if (props.allNodeIds.includes(next)) return 'id 已存在'
  return null
})

const templateId = useId()
const skillOptions = computed(() => (props.templates?.skills ?? []).map(({ name }) => ({ value: name, label: name })))
const roleOptions = computed(() => [
  { value: '', label: '不指定模板' },
  ...(props.templates?.agents ?? []).map(({ name }) => {
    const label = roleTemplateLabel(name)
    return { value: name, label, detail: label === name ? undefined : name }
  }),
])
const rolePicker = ref<InstanceType<typeof AppCombobox>>()
const customButton = ref<HTMLButtonElement>()
const customInput = ref<HTMLInputElement>()
const editingCustomRole = ref(false)
const customRole = ref('')
watch(() => [props.node.id, props.node.type, props.node.template] as const, () => {
  editingCustomRole.value = false
})
const modeOptions = [{ value: 'human', label: '等待人工确认' }, { value: 'auto', label: '直接放行' }] as const
const typeOptions = NODE_TYPES.map(value => ({ value, label: `${stepCopy[value][0]} · ${value}` }))

function commitId(): void {
  if (idError.value !== null) return
  const next = idDraft.value.trim()
  if (next !== props.node.id) emit('rename', props.node.id, next)
}

function commitTools(): void {
  const tools = toolsDraft.value.split(',').map(item => item.trim()).filter(item => item !== '')
  emit('update', props.node.id, { tools: tools.length === 0 ? undefined : tools })
}

function onTypeChange(type: NodeType): void {
  emit('update', props.node.id, { type })
}

function setOptionalField(event: Event, field: 'model' | 'command'): void {
  const value = (event.target as HTMLInputElement).value
  emit('update', props.node.id, { [field]: field !== 'command' && value === '' ? undefined : value })
}

function setTemplate(value: string): void {
  emit('update', props.node.id, { template: value || undefined })
}

async function editCustomRole(): Promise<void> {
  const current = props.node.template ?? ''
  customRole.value = roleOptions.value.some(option => option.value === current) ? '' : current
  editingCustomRole.value = true
  await nextTick()
  customInput.value?.focus()
  customInput.value?.select()
}

function cancelCustomRole(): void {
  editingCustomRole.value = false
  customButton.value?.focus()
}

function applyCustomRole(): void {
  if (customRole.value.trim() === '') return
  setTemplate(customRole.value.trim())
  editingCustomRole.value = false
  rolePicker.value?.focusTrigger()
}

function setMode(mode: 'human' | 'auto'): void {
  emit('update', props.node.id, { mode })
}
</script>

<template>
  <aside class="studio-inspector" :class="{ guided }" data-testid="property-form">
    <h2 v-if="!guided">步骤配置</h2>

    <div v-if="node.type === 'agent'" class="template-field">
      <div class="template-heading">
        <label :for="templateId">角色模板</label>
        <button ref="customButton" type="button" class="custom-toggle" :aria-expanded="editingCustomRole"
          @click="editingCustomRole ? cancelCustomRole() : editCustomRole()">自定义名称</button>
      </div>
      <AppCombobox :id="templateId" :key="node.id" ref="rolePicker" label="角色模板" data-testid="prop-template"
        search-placeholder="搜索用途或模板名称…" :options="roleOptions" :model-value="node.template ?? ''"
        @update:model-value="setTemplate" />
      <form v-if="editingCustomRole" class="custom-role" @submit.prevent="applyCustomRole" @keydown.esc.stop="cancelCustomRole">
        <label :for="`${templateId}-custom`">自定义角色模板名称</label>
        <input :id="`${templateId}-custom`" ref="customInput" v-model="customRole" type="text" placeholder="输入已有角色模板名称" />
        <div class="custom-actions">
          <button type="button" @click="cancelCustomRole">取消</button>
          <button type="submit" class="apply-role" :disabled="customRole.trim() === ''">应用名称</button>
        </div>
      </form>
    </div>

    <div v-if="node.type === 'skill'" class="template-field">
      <label :for="templateId">技能名称</label>
      <span :id="`${templateId}-help`" class="field-help">从技能库选择，或填写已有技能的名称。</span>
      <AppCombobox :id="templateId" :key="node.id" editable label="技能名称" placeholder="搜索技能或输入名称"
        data-testid="prop-template" :aria-describedby="`${templateId}-help`" :options="skillOptions" :model-value="node.template ?? ''"
        @update:model-value="setTemplate" />
    </div>

    <label v-if="node.type === 'gate'">
      放行方式
      <AppSelect data-testid="prop-mode" :model-value="node.mode ?? 'human'" :options="modeOptions"
        aria-label="gate 模式" @update:model-value="setMode" />
    </label>

    <label v-if="node.type === 'command'">
      命令内容
      <span class="field-help">{{ node.id === 'run-tests' ? '填写项目的测试命令，例如 pnpm test。' : '填写目标 CLI 要运行的命令。编辑器不会执行它。' }}</span>
      <input data-testid="prop-command" type="text" :value="node.command ?? ''" :placeholder="node.id === 'run-tests' ? '例如 pnpm test' : undefined" aria-label="节点 command" @change="setOptionalField($event, 'command')" />
    </label>

    <ul v-if="issues.length > 0" data-testid="node-issues" class="inspector-issues">
      <li v-for="(issue, index) in issues" :key="index" :class="issue.level">{{ issue.message }}</li>
    </ul>
    <details :open="!guided">
      <summary>高级设置</summary>
      <div class="advanced-fields">
        <label>
          步骤标识（ID）
          <span class="field-help">流程内部引用名，同一条流程中不能重复。</span>
          <input data-testid="prop-id" type="text" :value="idDraft" aria-label="节点 id"
            @input="idDraft = ($event.target as HTMLInputElement).value" @change="commitId" />
        </label>
        <p v-if="idError !== null" data-testid="prop-id-error" class="field-error">{{ idError }}</p>
        <label>
          步骤类型
          <AppSelect data-testid="prop-type" :model-value="node.type" :options="typeOptions"
            aria-label="节点类型" @update:model-value="onTypeChange" />
        </label>
        <label v-if="node.type === 'agent'">
          模型（可选）
          <span class="field-help">留空由宿主决定。目前仅 Claude Code 部署产物使用此设置。</span>
          <input data-testid="prop-model" type="text" :value="node.model ?? ''" aria-label="节点模型" @change="setOptionalField($event, 'model')" />
        </label>
        <label v-if="node.type === 'agent'">
          可用工具（逗号分隔）
          <span class="field-help">目前仅 Claude Code 部署产物使用此设置。</span>
          <input data-testid="prop-tools" type="text" :value="toolsDraft" aria-label="节点 tools"
            @input="toolsDraft = ($event.target as HTMLInputElement).value" @change="commitTools" />
        </label>
        <div class="inspector-actions">
          <button type="button" data-testid="duplicate-node" title="复制节点（Ctrl/⌘ D）" @click="emit('duplicate', node.id)">复制</button>
          <button data-testid="delete-node" type="button" class="danger-action" @click="emit('delete', node.id)">删除节点</button>
        </div>
      </div>
    </details>
  </aside>
</template>

<style scoped>
.studio-inspector { width: 270px; flex-shrink: 0; overflow-y: auto; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: var(--cf-space-3); display: flex; flex-direction: column; gap: var(--cf-space-2); }
.studio-inspector.guided { width: auto; margin-top: 10px; background: var(--cf-surface-muted); }
.advanced-fields { display: grid; gap: var(--cf-space-2); margin-top: var(--cf-space-2); }
.inspector-actions { display: flex; flex-wrap: wrap; gap: var(--cf-space-2); }
summary { cursor: pointer; font-size: 12px; color: var(--cf-text-secondary); }
.field-help { margin: 0; color: var(--cf-text-tertiary); font-size: 12px; line-height: 1.5; }
h2 { margin: 0; font-size: 13px; text-transform: uppercase; color: var(--cf-text-tertiary); }
label, .template-field { display: flex; flex-direction: column; gap: var(--cf-space-1); font-size: 12px; color: var(--cf-text-secondary); }
.template-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--cf-space-2); }
.template-heading label { font-weight: 600; color: var(--cf-text); }
.template-heading .custom-toggle { padding: 4px 0 4px 8px; border: 0; background: transparent; color: var(--cf-accent); font: inherit; }
.custom-toggle:hover { text-decoration: underline; }
.custom-role { display: grid; min-width: 0; gap: var(--cf-space-2); margin-top: var(--cf-space-1); padding: var(--cf-space-2); border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.custom-actions { display: flex; justify-content: flex-end; gap: var(--cf-space-2); }
.custom-actions .apply-role { border-color: transparent; background: var(--cf-accent-fill); color: var(--cf-text-on-fill); }
.custom-actions .apply-role:disabled { opacity: .55; cursor: not-allowed; }
.studio-inspector { --cf-picker-max-width: 100%; }
input { min-width: 0; padding: 6px var(--cf-space-2); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); font-size: 13px; background: var(--cf-surface); color: var(--cf-text); }
button { padding: 4px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.field-error { color: var(--cf-danger); margin: 0; font-size: 12px; }
.inspector-issues { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; font-size: 12px; }
.inspector-issues li { padding: 4px 6px; border-radius: var(--cf-radius-sm); }
.inspector-issues .error { background: var(--cf-danger-bg); color: var(--cf-danger); }
.inspector-issues .warning { background: var(--cf-blocked-bg); color: var(--cf-blocked); }
.danger-action { color: var(--cf-danger); border-color: var(--cf-danger); }
</style>
