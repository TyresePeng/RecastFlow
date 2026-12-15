<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { ID_PATTERN, type PipelineInput } from '@recastflow/core'
import { slugifyNewId, type GraphData } from '../../lib/graph'
import AppSelect from '../ui/AppSelect.vue'
import { referencingNodes } from './studioUtils'

const props = defineProps<{ graph: GraphData; disabled?: boolean }>()
const emit = defineEmits<{ change: [inputs: PipelineInput[]] }>()

const root = ref<HTMLElement>()
const nameError = ref<string | null>(null)
const referenceError = ref<string | null>(null)
const typeOptions = [
  { value: 'string', label: '字符串' },
  { value: 'list', label: '列表' },
] as const

function clearErrors(): void {
  nameError.value = null
  referenceError.value = null
}

function submit(inputs: PipelineInput[]): void {
  clearErrors()
  emit('change', inputs.map(input => ({ ...input })))
}

function apply(index: number, patch: Partial<PipelineInput>): void {
  const inputs = (props.graph.inputs ?? []).map(input => ({ ...input }))
  const current = inputs[index]
  if (current === undefined) return
  const next = { ...current, ...patch }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key as keyof PipelineInput]
  }
  inputs[index] = next
  submit(inputs)
}

function referenceMessage(name: string): string | null {
  const nodes = referencingNodes(props.graph, name)
  return nodes.length === 0
    ? null
    : `仍有步骤引用 \${input.${name}}：${nodes.join('、')}。请先修改这些步骤。`
}

function setName(event: Event, index: number): void {
  const input = event.target as HTMLInputElement
  const current = props.graph.inputs?.[index]
  if (current === undefined) return
  const name = input.value.trim()
  if (name === current.name) return
  if (!ID_PATTERN.test(name)) {
    nameError.value = `名称必须匹配 ${ID_PATTERN}`
    input.value = current.name
    return
  }
  if (props.graph.inputs?.some((item, itemIndex) => itemIndex !== index && item.name === name)) {
    nameError.value = '名称已存在'
    input.value = current.name
    return
  }
  const error = referenceMessage(current.name)
  if (error !== null) {
    referenceError.value = error
    input.value = current.name
    return
  }
  apply(index, { name })
}

function setType(type: 'string' | 'list', index: number): void {
  apply(index, type === 'list' ? { type, default: undefined } : { type: undefined })
}

function setRequired(event: Event, index: number): void {
  const required = (event.target as HTMLInputElement).checked
  apply(index, required ? { required: true, default: undefined } : { required: undefined })
}

function setDefault(event: Event, index: number): void {
  const value = (event.target as HTMLInputElement).value
  apply(index, value === '' ? { default: undefined } : { default: value, required: undefined })
}

function setDescription(event: Event, index: number): void {
  const value = (event.target as HTMLInputElement).value
  apply(index, { description: value === '' ? undefined : value })
}

async function addInput(): Promise<void> {
  const inputs = props.graph.inputs ?? []
  submit([...inputs.map(input => ({ ...input })), {
    name: slugifyNewId(inputs.map(input => input.name), 'input'),
  }])
  await nextTick()
  const names = root.value?.querySelectorAll<HTMLInputElement>('[data-testid="input-name"]')
  names?.item(names.length - 1).focus()
}

function removeInput(index: number): void {
  const current = props.graph.inputs?.[index]
  if (current === undefined) return
  const error = referenceMessage(current.name)
  if (error !== null) {
    referenceError.value = error
    return
  }
  submit((props.graph.inputs ?? []).filter((_, itemIndex) => itemIndex !== index))
}
</script>

<template>
  <section ref="root" data-testid="inputs-panel" aria-label="流程输入">
    <header>
      <h2>流程输入</h2>
      <button type="button" data-testid="input-add" :disabled="disabled" @click="addInput">添加输入</button>
    </header>
    <p>环境变量和整体验收命令目前只能在 YAML 模式里编辑。</p>
    <p v-if="nameError !== null" data-testid="input-name-error" class="field-error">{{ nameError }}</p>
    <p v-if="referenceError !== null" data-testid="input-reference-error" class="field-error">{{ referenceError }}</p>
    <div v-for="(input, index) in graph.inputs ?? []" :key="`${index}-${input.name}`" class="input-row">
      <label>
        名称
        <input data-testid="input-name" type="text" :value="input.name" :disabled="disabled" @change="setName($event, index)" />
      </label>
      <label>
        类型
        <AppSelect data-testid="input-type" :model-value="input.type ?? 'string'" :options="typeOptions"
          aria-label="输入类型" :disabled="disabled" @update:model-value="setType($event, index)" />
      </label>
      <label class="checkbox-field">
        <input data-testid="input-required" type="checkbox" :checked="input.required === true" :disabled="disabled"
          @change="setRequired($event, index)" />
        必填
      </label>
      <label>
        默认值
        <input data-testid="input-default" type="text" :value="input.default ?? ''" :disabled="disabled || input.type === 'list'"
          @change="setDefault($event, index)" />
      </label>
      <label>
        说明
        <input data-testid="input-description" type="text" :value="input.description ?? ''" :disabled="disabled"
          @change="setDescription($event, index)" />
      </label>
      <button type="button" data-testid="input-remove" :disabled="disabled" @click="removeInput(index)">删除</button>
    </div>
  </section>
</template>

<style scoped>
section { display: grid; gap: var(--cf-space-2); padding: var(--cf-space-3); border-top: 1px solid var(--cf-border); }
header, .input-row { display: flex; align-items: end; flex-wrap: wrap; gap: var(--cf-space-2); min-width: 0; }
h2, p { margin: 0; }
h2 { font-size: 14px; }
p { color: var(--cf-text-secondary); font-size: 12px; }
label { display: flex; flex-direction: column; gap: var(--cf-space-1); min-width: 0; color: var(--cf-text-secondary); font-size: 12px; }
input { min-width: 0; max-width: 100%; padding: 5px 7px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); }
.checkbox-field { flex-direction: row; align-items: center; padding-bottom: 6px; }
.field-error { color: var(--cf-danger); }
button { padding: 5px 10px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
button:disabled { opacity: .5; cursor: not-allowed; }
</style>
