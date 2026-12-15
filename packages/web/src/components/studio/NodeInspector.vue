<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { ID_PATTERN, type NodeOutput, type NodeType, type PipelineGroup } from '@recastflow/core'
import type { Templates } from '../../lib/api'
import { slugifyNewId, type GraphNode } from '../../lib/graph'
import AppCombobox from '../ui/AppCombobox.vue'
import AppSelect from '../ui/AppSelect.vue'
import type { StudioIssue } from './studioUtils'
import { roleTemplateLabel, stepCopy } from './stepCopy'

const props = defineProps<{
  node: GraphNode
  allNodeIds: string[]
  issues: StudioIssue[]
  templates: Templates | null
  groups?: PipelineGroup[]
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
const editableTypes = ['agent', 'skill', 'command', 'gate'] as const
const typeOptions = editableTypes.map(value => ({ value, label: `${stepCopy[value][0]} · ${value}` }))
const retryOnOptions = [
  { value: 'always', label: '每次失败' },
  { value: 'transient', label: '仅临时性失败' },
] as const
const outputTypeOptions = [
  { value: 'string', label: '字符串 · string' },
  { value: 'number', label: '数字 · number' },
  { value: 'boolean', label: '布尔值 · boolean' },
  { value: 'json', label: 'JSON · json' },
] as const
const runtimeError = ref<string | null>(null)
const runtimeCount = computed(() => (
  ['instructions', 'verify', 'outputs', 'retry', 'timeoutMs', 'continueOnError', 'provider'] as const
).filter(field => props.node[field] !== undefined).length)
const controlNode = computed(() => props.node.type === 'foreach' || props.node.type === 'loop')
const groupOptions = computed(() => (props.groups ?? []).map(group => ({ value: group.id, label: group.id })))
const verifiedNodeOptions = computed(() => {
  const body = props.groups?.find(group => group.id === props.node.body)
  return (body?.nodes ?? []).filter(node => node.verify !== undefined).map(node => ({ value: node.id, label: node.id }))
})
watch(() => [props.node.id, props.node.type] as const, () => { runtimeError.value = null })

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

function patch(value: Partial<Omit<GraphNode, 'id' | 'position'>>): void {
  runtimeError.value = null
  emit('update', props.node.id, value)
}

function setRuntimeText(event: Event, field: 'instructions' | 'provider'): void {
  const value = (event.target as HTMLInputElement).value
  patch({ [field]: value.trim() === '' ? undefined : value })
}

function setVerify(event: Event): void {
  const verify = (event.target as HTMLTextAreaElement).value
    .split(/\r?\n/)
    .map(command => command.trim())
    .filter(command => command !== '')
  patch({ verify: verify.length === 0 ? undefined : verify })
}

function addOutput(): void {
  const outputs = props.node.outputs?.map(output => ({ ...output })) ?? []
  outputs.push({ name: slugifyNewId(outputs.map(output => output.name), 'output') })
  patch({ outputs })
}

function setOutputName(event: Event, index: number): void {
  const input = event.target as HTMLInputElement
  const name = input.value.trim()
  const current = props.node.outputs?.[index]
  if (current === undefined) return
  if (name === current.name) return
  if (!ID_PATTERN.test(name)) {
    runtimeError.value = `产出名称必须匹配 ${ID_PATTERN}`
    input.value = current.name
    return
  }
  if (props.node.outputs?.some((output, outputIndex) => outputIndex !== index && output.name === name)) {
    runtimeError.value = '产出名称不能重复'
    input.value = current.name
    return
  }
  const outputs = props.node.outputs!.map((output, outputIndex) => (
    outputIndex === index ? { ...output, name } : { ...output }
  ))
  patch({ outputs })
}

function setOutputType(type: NodeOutput['type'] | 'string', index: number): void {
  const outputs = props.node.outputs?.map((output, outputIndex) => {
    if (outputIndex !== index) return { ...output }
    const next: NodeOutput = { ...output }
    if (type === 'string') delete next.type
    else next.type = type
    return next
  })
  if (outputs !== undefined) patch({ outputs })
}

function setOutputDescription(event: Event, index: number): void {
  const value = (event.target as HTMLInputElement).value
  const outputs = props.node.outputs?.map((output, outputIndex) => {
    if (outputIndex !== index) return { ...output }
    const next: NodeOutput = { ...output, description: value }
    if (value === '') delete next.description
    return next
  })
  if (outputs !== undefined) patch({ outputs })
}

function removeOutput(index: number): void {
  const outputs = props.node.outputs?.filter((_, outputIndex) => outputIndex !== index)
  patch({ outputs: outputs?.length ? outputs.map(output => ({ ...output })) : undefined })
}

function setRetryEnabled(event: Event): void {
  patch({ retry: (event.target as HTMLInputElement).checked ? { max: 3 } : undefined })
}

function setRetryMax(event: Event): void {
  const input = event.target as HTMLInputElement
  if (!/^\d+$/.test(input.value) || Number(input.value) < 1 || Number(input.value) > 10) {
    runtimeError.value = '重试次数必须是 1 到 10 的整数'
    input.value = String(props.node.retry?.max ?? 3)
    return
  }
  if (Number(input.value) === props.node.retry?.max) return
  patch({ retry: { ...props.node.retry!, max: Number(input.value) } })
}

function setRetryOn(on: 'always' | 'transient'): void {
  patch({ retry: { ...props.node.retry!, on } })
}

function setRetryBackoff(event: Event): void {
  const input = event.target as HTMLInputElement
  if (!/^\d+$/.test(input.value)) {
    runtimeError.value = '重试间隔必须是不小于 0 的整数（毫秒）'
    input.value = String(props.node.retry?.backoffMs ?? 0)
    return
  }
  const retry = { ...props.node.retry! }
  const value = Number(input.value)
  if (value === (props.node.retry?.backoffMs ?? 0)) return
  if (value === 0) delete retry.backoffMs
  else retry.backoffMs = value
  patch({ retry })
}

function setTimeout(event: Event): void {
  const input = event.target as HTMLInputElement
  if (input.value === '') {
    if (props.node.timeoutMs === undefined) return
    patch({ timeoutMs: undefined })
    return
  }
  if (!/^\d+$/.test(input.value) || Number(input.value) < 1) {
    runtimeError.value = '超时时间必须是正整数（毫秒）'
    input.value = props.node.timeoutMs === undefined ? '' : String(props.node.timeoutMs)
    return
  }
  if (Number(input.value) === props.node.timeoutMs) return
  patch({ timeoutMs: Number(input.value) })
}

function setContinueOnError(event: Event): void {
  patch({ continueOnError: (event.target as HTMLInputElement).checked ? true : undefined })
}

function setControlText(event: Event, field: 'over' | 'as'): void {
  const input = event.target as HTMLInputElement
  const value = input.value.trim()
  if (field === 'over' && value === '') {
    runtimeError.value = 'foreach 来源不能为空'
    input.value = props.node.over ?? ''
    return
  }
  if (field === 'as' && value !== '' && !ID_PATTERN.test(value)) {
    runtimeError.value = `条目变量名必须匹配 ${ID_PATTERN}`
    input.value = props.node.as ?? ''
    return
  }
  patch({ [field]: value === '' ? undefined : value })
}

function setControlNumber(event: Event, field: 'maxParallel' | 'max', upper: number): void {
  const input = event.target as HTMLInputElement
  if (field === 'maxParallel' && input.value === '') {
    patch({ maxParallel: undefined })
    return
  }
  if (!/^\d+$/.test(input.value) || Number(input.value) < 1 || Number(input.value) > upper) {
    runtimeError.value = `${field === 'max' ? '循环轮数' : '并发数'}必须是 1 到 ${upper} 的整数`
    input.value = String(props.node[field] ?? (field === 'max' ? 1 : ''))
    return
  }
  patch({ [field]: Number(input.value) })
}

function setBody(body: string): void {
  patch({ body, ...(props.node.type === 'loop' ? { until: undefined } : {}) })
}

function setUntilEnabled(event: Event): void {
  const node = verifiedNodeOptions.value[0]?.value
  patch({ until: (event.target as HTMLInputElement).checked && node !== undefined ? { node, verify: 'pass' } : undefined })
}

function setUntilNode(node: string): void {
  patch({ until: { node, verify: 'pass' } })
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
    <div v-if="node.type === 'foreach'" class="advanced-fields control-fields">
      <label>遍历来源<input data-testid="prop-over" type="text" :value="node.over ?? ''" @change="setControlText($event, 'over')" /></label>
      <label>条目变量（可选）<input data-testid="prop-as" type="text" :value="node.as ?? ''" @change="setControlText($event, 'as')" /></label>
      <label>并发数（可选）<input data-testid="prop-max-parallel" type="number" min="1" max="64" :value="node.maxParallel ?? ''" @change="setControlNumber($event, 'maxParallel', 64)" /></label>
      <label>步骤组<AppSelect data-testid="prop-body" :model-value="node.body ?? ''" :options="groupOptions" aria-label="foreach body" @update:model-value="setBody" /></label>
    </div>
    <div v-else-if="node.type === 'loop'" class="advanced-fields control-fields">
      <label>最多轮数<input data-testid="prop-loop-max" type="number" min="1" max="100" :value="node.max ?? ''" @change="setControlNumber($event, 'max', 100)" /></label>
      <label>步骤组<AppSelect data-testid="prop-body" :model-value="node.body ?? ''" :options="groupOptions" aria-label="loop body" @update:model-value="setBody" /></label>
      <label class="checkbox-field"><input data-testid="prop-until-enabled" type="checkbox" :checked="node.until !== undefined" :disabled="verifiedNodeOptions.length === 0" @change="setUntilEnabled" />验收通过后停止</label>
      <label v-if="node.until !== undefined">验收节点<AppSelect data-testid="prop-until-node" :model-value="node.until.node" :options="verifiedNodeOptions" aria-label="loop until node" @update:model-value="setUntilNode" /></label>
      <p v-if="verifiedNodeOptions.length === 0" class="field-help">当前步骤组没有声明 verify 的节点；请先在 YAML 中配置。</p>
    </div>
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
        <label v-if="!controlNode">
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
          <button v-if="!controlNode" type="button" data-testid="duplicate-node" title="复制节点（Ctrl/⌘ D）" @click="emit('duplicate', node.id)">复制</button>
          <button data-testid="delete-node" type="button" class="danger-action" @click="emit('delete', node.id)">删除节点</button>
        </div>
      </div>
    </details>
    <details v-if="!controlNode" class="runtime-fields" data-testid="prop-runtime">
      <summary>执行设置{{ runtimeCount > 0 ? `（${runtimeCount} 项已配置）` : '' }}</summary>
      <div class="advanced-fields">
        <label v-if="node.type === 'agent' || node.type === 'skill'">
          任务说明
          <textarea data-testid="prop-instructions" :value="node.instructions ?? ''" rows="4"
            @change="setRuntimeText($event, 'instructions')" />
        </label>
        <label v-if="node.type !== 'gate'">
          验收命令（每行一条）
          <textarea data-testid="prop-verify" :value="node.verify?.join('\n') ?? ''" rows="3" @change="setVerify" />
        </label>
        <fieldset v-if="node.type !== 'gate'" class="output-fields">
          <legend>产出</legend>
          <div v-for="(output, index) in node.outputs ?? []" :key="`${index}-${output.name}`" class="output-row">
            <label>
              名称
              <input data-testid="prop-output-name" type="text" :value="output.name" @change="setOutputName($event, index)" />
            </label>
            <label>
              类型
              <AppSelect data-testid="prop-output-type" :model-value="output.type ?? 'string'" :options="outputTypeOptions"
                aria-label="产出类型" @update:model-value="setOutputType($event, index)" />
            </label>
            <label>
              说明
              <input data-testid="prop-output-description" type="text" :value="output.description ?? ''"
                @change="setOutputDescription($event, index)" />
            </label>
            <button data-testid="prop-output-remove" type="button" @click="removeOutput(index)">删除产出</button>
          </div>
          <button data-testid="prop-output-add" type="button" @click="addOutput">添加产出</button>
        </fieldset>
        <template v-if="node.type !== 'gate'">
          <label class="checkbox-field">
            <input data-testid="prop-retry" type="checkbox" :checked="node.retry !== undefined" @change="setRetryEnabled" />
            失败后重试
          </label>
          <template v-if="node.retry !== undefined">
            <label>
              重试次数
              <input data-testid="prop-retry-max" type="number" min="1" max="10" :value="node.retry.max" @change="setRetryMax" />
            </label>
            <label>
              重试范围
              <AppSelect data-testid="prop-retry-on" :model-value="node.retry.on ?? 'always'" :options="retryOnOptions"
                aria-label="重试范围" @update:model-value="setRetryOn" />
            </label>
            <label>
              重试间隔（毫秒）
              <input data-testid="prop-retry-backoff" type="number" min="0" :value="node.retry.backoffMs ?? 0"
                @change="setRetryBackoff" />
            </label>
          </template>
          <label>
            超时（毫秒）
            <input data-testid="prop-timeout" type="number" min="1" :value="node.timeoutMs ?? ''" @change="setTimeout" />
          </label>
          <label class="checkbox-field">
            <input data-testid="prop-continue-on-error" type="checkbox" :checked="node.continueOnError === true"
              @change="setContinueOnError" />
            失败后继续下一步
          </label>
        </template>
        <label v-if="node.type === 'agent'">
          模型提供方
          <input data-testid="prop-provider" type="text" :value="node.provider ?? ''" @change="setRuntimeText($event, 'provider')" />
        </label>
        <p v-if="runtimeError !== null" data-testid="prop-runtime-error" class="field-error">{{ runtimeError }}</p>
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
input, textarea { min-width: 0; padding: 6px var(--cf-space-2); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); font-size: 13px; background: var(--cf-surface); color: var(--cf-text); }
textarea { resize: vertical; font-family: inherit; }
button { padding: 4px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.runtime-fields { border-top: 1px solid var(--cf-border); padding-top: var(--cf-space-2); }
.output-fields { display: grid; gap: var(--cf-space-2); min-width: 0; margin: 0; padding: var(--cf-space-2); border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); }
.output-row { display: grid; gap: var(--cf-space-2); padding-bottom: var(--cf-space-2); border-bottom: 1px solid var(--cf-border); }
.checkbox-field { flex-direction: row; align-items: center; }
.checkbox-field input { min-width: auto; }
.field-error { color: var(--cf-danger); margin: 0; font-size: 12px; }
.inspector-issues { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; font-size: 12px; }
.inspector-issues li { padding: 4px 6px; border-radius: var(--cf-radius-sm); }
.inspector-issues .error { background: var(--cf-danger-bg); color: var(--cf-danger); }
.inspector-issues .warning { background: var(--cf-blocked-bg); color: var(--cf-blocked); }
.danger-action { color: var(--cf-danger); border-color: var(--cf-danger); }
</style>
