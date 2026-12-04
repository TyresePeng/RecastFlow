<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ID_PATTERN, NODE_TYPES, type NodeType } from '@tyrese_guo_peng/recastflow-core'
import type { Templates } from '../../lib/api'
import type { GraphNode } from '../../lib/graph'
import type { StudioIssue } from './studioUtils'
import { stepCopy } from './stepCopy'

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

const templateOptions = computed(() => {
  if (props.templates === null) return []
  return props.node.type === 'skill'
    ? props.templates.skills.map(item => item.name)
    : props.templates.agents.map(item => item.name)
})

function commitId(): void {
  if (idError.value !== null) return
  const next = idDraft.value.trim()
  if (next !== props.node.id) emit('rename', props.node.id, next)
}

function commitTools(): void {
  const tools = toolsDraft.value.split(',').map(item => item.trim()).filter(item => item !== '')
  emit('update', props.node.id, { tools: tools.length === 0 ? undefined : tools })
}

function onTypeChange(event: Event): void {
  emit('update', props.node.id, { type: (event.target as HTMLSelectElement).value as NodeType })
}

function setOptionalField(event: Event, field: 'template' | 'model' | 'command'): void {
  const value = (event.target as HTMLInputElement).value
  emit('update', props.node.id, { [field]: field !== 'command' && value === '' ? undefined : value })
}

function setMode(event: Event): void {
  emit('update', props.node.id, { mode: (event.target as HTMLSelectElement).value as 'human' | 'auto' })
}
</script>

<template>
  <aside class="studio-inspector" :class="{ guided }" data-testid="property-form">
    <h2 v-if="!guided">步骤配置</h2>

    <label v-if="node.type === 'agent' || node.type === 'skill'">
      {{ node.type === 'skill' ? '技能名称' : '角色模板' }}
      <span class="field-help">{{ node.type === 'skill' ? '从建议中选择，或填写已有技能的名称。' : '从建议中选择角色，例如 reviewer（审查员）。留空时不指定角色模板。' }}</span>
      <input
        data-testid="prop-template"
        type="text"
        list="cf-template-options"
        :value="node.template ?? ''"
        aria-label="节点模板"
        @change="setOptionalField($event, 'template')"
      />
      <datalist id="cf-template-options">
        <option v-for="template in templateOptions" :key="template" :value="template" />
      </datalist>
    </label>

    <label v-if="node.type === 'gate'">
      放行方式
      <select data-testid="prop-mode" :value="node.mode ?? 'human'" aria-label="gate 模式" @change="setMode">
        <option value="human">等待人工确认</option>
        <option value="auto">直接放行</option>
      </select>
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
          <select data-testid="prop-type" :value="node.type" aria-label="节点类型" @change="onTypeChange">
            <option v-for="type in NODE_TYPES" :key="type" :value="type">{{ stepCopy[type][0] }} · {{ type }}</option>
          </select>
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
label { display: flex; flex-direction: column; gap: var(--cf-space-1); font-size: 12px; color: var(--cf-text-secondary); }
input, select { min-width: 0; padding: 6px var(--cf-space-2); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); font-size: 13px; background: var(--cf-surface); color: var(--cf-text); }
button { padding: 4px 8px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.field-error { color: var(--cf-danger); margin: 0; font-size: 12px; }
.inspector-issues { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; font-size: 12px; }
.inspector-issues li { padding: 4px 6px; border-radius: var(--cf-radius-sm); }
.inspector-issues .error { background: var(--cf-danger-bg); color: var(--cf-danger); }
.inspector-issues .warning { background: var(--cf-blocked-bg); color: var(--cf-blocked); }
.danger-action { color: var(--cf-danger); border-color: var(--cf-danger); }
</style>
