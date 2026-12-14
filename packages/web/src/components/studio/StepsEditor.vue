<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GraphData, GraphNode } from '../../lib/graph'
import AppCombobox from '../ui/AppCombobox.vue'
import AppSelect from '../ui/AppSelect.vue'
import { stepAction, stepCopy, stepTitle, transitionCopy, transitionOptions } from './stepCopy'

type StepType = keyof typeof stepAction
type Condition = keyof typeof transitionCopy
const props = defineProps<{ graph: GraphData; selected: string | null; disabled: boolean }>()
const emit = defineEmits<{
  selectNode: [id: string]; selectEdge: [index: number]; add: [type: StepType, after?: { from: string; when: Condition }]; connect: [from: string, to: string, when: Condition]
}>()
const type = ref<StepType>('agent')
const typeOptions = (Object.keys(stepAction) as StepType[]).map(value => ({ value, label: stepAction[value] }))
const from = ref<string | null>(null)
const target = ref('')
const adding = ref(false)
const chain = computed(() => {
  const { nodes, edges } = props.graph
  if (nodes.length === 0) return []
  if (edges.length !== nodes.length - 1 || edges.some(edge => edge.when && edge.when !== 'always')) return null
  const incoming = new Set(edges.map(edge => edge.to))
  const roots = nodes.filter(node => !incoming.has(node.id))
  if (roots.length !== 1) return null
  const next = new Map(edges.map(edge => [edge.from, edge.to]))
  if (next.size !== edges.length) return null
  const byId = new Map(nodes.map(node => [node.id, node]))
  const ordered: GraphNode[] = []
  const seen = new Set<string>()
  let node: GraphNode | undefined = roots[0]
  while (node && !seen.has(node.id)) {
    ordered.push(node)
    seen.add(node.id)
    node = byId.get(next.get(node.id) ?? '')
  }
  return ordered.length === nodes.length ? ordered : null
})
const ordered = computed(() => chain.value ?? props.graph.nodes)
function nameOf(id: string): string {
  const node = props.graph.nodes.find(item => item.id === id)
  return node ? stepTitle(node) : id
}
function stepSummary(node: GraphNode): string {
  if (node.type === 'command') return node.command?.trim() || (node.id === 'run-tests' ? '待配置：项目的测试命令' : '待配置：要运行的命令')
  if (node.type === 'gate') return node.mode === 'auto' ? '直接放行' : '等待人工确认'
  if (node.type === 'agent') return node.template ? `角色：${node.template === 'reviewer' ? '审查员' : node.template}` : '未选择角色模板（可选）'
  if (node.type === 'skill') return node.template ? `技能：${node.template}` : '未选择技能（可选）'
  return stepCopy[node.type][1]
}
function addSimple(type: StepType): void {
  const last = chain.value?.at(-1)
  emit('add', type, last ? { from: last.id, when: 'always' } : undefined)
  adding.value = false
}
const conditions = computed(() => {
  const outgoing = props.graph.edges.filter(edge => edge.from === from.value)
  if (outgoing.length === 0) return ['always', 'on-success', 'on-failure'] as const
  return outgoing.some(edge => (edge.when ?? 'always') === 'always') ? ['always'] as const : ['on-success', 'on-failure'] as const
})
const when = ref<Condition>('always')
const conditionOptions = computed(() => transitionOptions.filter(option => conditions.value.some(value => value === option.value)))
watch(conditions, values => { if (!values.some(value => value === when.value)) when.value = values[0] })
const available = computed(() => {
  const excluded = new Set([from.value])
  for (const edge of props.graph.edges) if (edge.from === from.value) excluded.add(edge.to)
  const queue = from.value === null ? [] : [from.value]
  const visited = new Set(queue)
  for (const id of queue) for (const edge of props.graph.edges) {
    if (edge.to !== id || visited.has(edge.from)) continue
    queue.push(edge.from)
    visited.add(edge.from)
    excluded.add(edge.from)
  }
  return props.graph.nodes.filter(node => !excluded.has(node.id))
})
const targetOptions = computed(() => [
  { value: '', label: '请选择' }, ...available.value.map(item => ({ value: item.id, label: stepTitle(item) })),
])
function begin(id: string | null): void {
  from.value = id
  target.value = ''
  when.value = 'always'
  adding.value = false
}
function toggleAdd(): void {
  const open = !adding.value
  begin(null)
  adding.value = open
}
const outcome = ref<'on-success' | 'on-failure'>('on-success')
const outcomeOptions = [{ value: 'on-success', label: '成功' }, { value: 'on-failure', label: '失败' }] as const
const preview = computed(() => {
  const reached = new Set(props.graph.nodes.filter(node => !props.graph.edges.some(edge => edge.to === node.id)).map(node => node.id))
  const path = [...reached]
  for (const id of path) for (const edge of props.graph.edges) {
    if (edge.from !== id || reached.has(edge.to) || (edge.when && edge.when !== 'always' && edge.when !== outcome.value)) continue
    reached.add(edge.to)
    path.push(edge.to)
  }
  return path
})
</script>

<template>
  <section class="steps-editor" data-testid="steps-editor">
    <header><h2>流程步骤</h2></header>
    <p>点开一步，填写这一步需要的内容。</p>
    <ol>
      <li v-for="(node, index) in ordered" :key="node.id" class="step">
        <div class="step-heading">
          <span class="step-number" aria-hidden="true">{{ String(index + 1).padStart(2, '0') }}</span>
          <button type="button" class="step-title" :aria-expanded="selected === node.id" @click="begin(null); emit('selectNode', node.id)">{{ stepTitle(node) }}</button>
          <button type="button" class="cf-button branch-toggle" :aria-expanded="from === node.id" @click="begin(from === node.id ? null : node.id)">分支</button>
        </div>
        <p>{{ stepSummary(node) }}</p>
        <slot v-if="selected === node.id" />
        <div v-if="chain === null || from === node.id" class="links branch-links">
          <template v-for="(edge, index) in graph.edges" :key="index">
            <template v-if="edge.from === node.id">
              <button v-if="from === node.id" class="cf-button" type="button" @click="emit('selectEdge', index)">{{ transitionCopy[edge.when ?? 'always'] }} → {{ nameOf(edge.to) }}</button>
              <span v-else>{{ transitionCopy[edge.when ?? 'always'] }} → {{ nameOf(edge.to) }}</span>
            </template>
          </template>
        </div>
        <div v-if="from === node.id" class="links">
          <label>步骤用途 <AppSelect v-model="type" :options="typeOptions" aria-label="步骤用途" /></label>
          <label>进入条件 <AppSelect v-model="when" :options="conditionOptions" aria-label="进入条件" /></label>
          <button type="button" class="cf-button" :disabled="disabled" @click="emit('add', type, { from: node.id, when }); begin(null)">新建并连接</button>
          <label>已有步骤 <AppCombobox v-model="target" :options="targetOptions" label="已有步骤" search-placeholder="搜索步骤…" /></label>
          <button type="button" class="cf-button" :disabled="disabled || !available.some(item => item.id === target)" @click="emit('connect', node.id, target, when); begin(null)">连接已有步骤</button>
        </div>
      </li>
    </ol>
    <button v-if="chain !== null" type="button" class="cf-button" :aria-expanded="adding" :disabled="disabled" @click="toggleAdd">{{ chain.length ? '＋ 添加下一步' : '＋ 添加第一步' }}</button>
    <div v-if="adding" class="links step-actions">
      <button v-for="(action, key) in stepAction" :key="key" type="button" class="cf-button" :disabled="disabled" @click="addSimple(key)">{{ action }}</button>
    </div>
    <details class="flow-options">
      <summary>流程选项</summary>
      <div class="links">
        <label>步骤用途 <AppSelect v-model="type" :options="typeOptions" aria-label="步骤用途" /></label>
        <button type="button" class="cf-button" :disabled="disabled" @click="begin(null); emit('add', type)">＋ 添加独立步骤</button>
      </div>
      <details>
        <summary>预览配置走向</summary>
        <label>假设每步 <AppSelect v-model="outcome" :options="outcomeOptions" aria-label="假设每步" /></label>
        <p>可能到达：{{ preview.map(nameOf).join('、') || '没有有效入口' }}。仅展示可达步骤，不执行命令，也不代表实际运行顺序。</p>
      </details>
    </details>
  </section>
</template>

<style scoped>
.steps-editor { min-height: 0; overflow: auto; padding: 16px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); }
header,.links { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
header { justify-content: space-between; }
h2 { margin: 0; font-size: 16px; }
p,label,.links,summary { font-size: 13px; color: var(--cf-text-secondary); overflow-wrap: anywhere; }
ol { padding: 0; list-style: none; display: grid; gap: 8px; }
.step { padding: 12px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); }
.step > .links, .step-actions, .flow-options > .links { margin-block: 8px; }
.step-heading { display: flex; align-items: center; gap: 8px; }
.step-number { color: var(--cf-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.step-title { min-width: 0; border: 0; padding: 4px; background: transparent; color: var(--cf-text); font: inherit; font-weight: 600; text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.step-title[aria-expanded='true'] { color: var(--cf-accent); }
.branch-toggle { margin-inline-start: auto; flex-shrink: 0; }
.step p { margin: 6px 0 0; }
.flow-options { margin-top: 12px; }
.flow-options summary { cursor: pointer; }
.links label { display: flex; align-items: center; flex-wrap: wrap; gap: var(--cf-space-2); min-width: 0; max-width: 100%; }
</style>
