<script setup lang="ts" generic="T extends string | number">
import { computed, ref } from 'vue'
import { SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectPortal, SelectRoot, SelectTrigger, SelectViewport } from 'reka-ui'
import './picker.css'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  options: readonly { value: T; label: string }[]
  disabled?: boolean
}>()
const model = defineModel<T>({ required: true })
const open = ref(false)
const trigger = ref<HTMLButtonElement>()
const selectedLabel = computed(() => props.options.find(option => option.value === model.value)?.label ?? String(model.value))

// Reka reserves the empty string. Prefix all strings so “全部” can keep its existing value.
function itemValue(value: T): string | number {
  return typeof value === 'string' ? `:${value}` : value
}

function select(value: string | number): void {
  const option = props.options.find(item => itemValue(item.value) === value)
  if (option) model.value = option.value
}

function leaveWithTab(): void {
  open.value = false
  trigger.value?.focus({ preventScroll: true })
}

function openOnClick(event: MouseEvent): void {
  // Reka opens on pointerdown/up. Label and assistive-technology clicks can skip those events.
  if (!event.defaultPrevented && !props.disabled && event.button === 0 && !event.ctrlKey) open.value = true
}

function ignoreSecondaryPointer(event: PointerEvent): void {
  if (event.button !== 0) event.stopImmediatePropagation()
}

function selectWithEnter(event: KeyboardEvent): void {
  // Prevent the native activation click from reopening the trigger as focus returns to it.
  event.preventDefault()
  const option = event.currentTarget as HTMLElement
  option.click()
}
</script>

<template>
  <span class="cf-picker">
    <SelectRoot v-model:open="open" :model-value="itemValue(model)" :disabled="disabled" @update:model-value="select">
      <SelectTrigger as-child>
        <button ref="trigger" type="button" class="cf-picker-trigger" :title="selectedLabel" v-bind="$attrs" @click="openOnClick">
          <span class="cf-picker-value">{{ selectedLabel }}</span>
          <span class="cf-picker-chevron" aria-hidden="true" />
        </button>
      </SelectTrigger>
      <SelectPortal>
        <SelectContent
          class="cf-picker-popup" :aria-label="$attrs['aria-label']?.toString()"
          position="popper" align="start" :side-offset="6" :collision-padding="8"
          :body-lock="false" :disable-outside-pointer-events="false" hide-when-detached
          @keydown.tab.capture.stop="leaveWithTab"
        >
          <SelectViewport class="cf-picker-options">
            <SelectItem v-for="option in options" :key="option.value" :value="itemValue(option.value)" :text-value="option.label"
              class="cf-picker-option" @pointerup.capture="ignoreSecondaryPointer" @keydown.enter.capture.stop="selectWithEnter">
              <SelectItemText>{{ option.label }}</SelectItemText>
              <SelectItemIndicator class="cf-picker-check" aria-hidden="true" />
            </SelectItem>
          </SelectViewport>
        </SelectContent>
      </SelectPortal>
    </SelectRoot>
  </span>
</template>
