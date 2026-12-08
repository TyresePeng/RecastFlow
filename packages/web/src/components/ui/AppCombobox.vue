<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ComboboxAnchor, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxItemIndicator,
  ComboboxPortal, ComboboxRoot, ComboboxTrigger, ComboboxViewport,
} from 'reka-ui'
import './picker.css'

defineOptions({ inheritAttrs: false })

type Option = { value: string; label: string; detail?: string }

const props = defineProps<{
  options: readonly Option[]
  label: string
  searchPlaceholder?: string
  placeholder?: string
  editable?: boolean
  disabled?: boolean
}>()
const model = defineModel<string>({ required: true })
const emit = defineEmits<{ 'update:open': [open: boolean] }>()
const open = ref(false)
const trigger = ref<HTMLButtonElement>()
const draft = ref('')
const navigatingSuggestions = ref(false)
watch(model, value => { draft.value = value }, { immediate: true })

const selected = computed(() => props.options.find(option => option.value === model.value))
const selectedLabel = computed(() => selected.value?.label ?? (model.value || props.placeholder || '请选择'))
const emptySearch = () => ''

function setOpen(value: boolean): void {
  open.value = value
  if (!value) navigatingSuggestions.value = false
  emit('update:open', value)
}

function select(option: Option | null): void {
  if (!option) return
  draft.value = option.value
  model.value = option.value
}

function commitDraft(): void {
  model.value = draft.value
}

function editWithKeyboard(event: KeyboardEvent): void {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || event.isComposing || event.keyCode === 229) return
  if (event.key === 'Home' || event.key === 'End') event.stopPropagation()
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') navigatingSuggestions.value = true
  if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey) return
  if (navigatingSuggestions.value && input.hasAttribute('aria-activedescendant')) return
  event.stopPropagation()
  event.preventDefault()
  commitDraft()
  if (open.value) setOpen(false)
}

function focusTrigger(): void {
  trigger.value?.focus({ preventScroll: true })
}

function openWithArrow(): void {
  if (!open.value) trigger.value?.click()
}

function leaveWithTab(): void {
  // Use the trigger's toggle so Reka clears its internal filter before the next opening.
  trigger.value?.click()
  focusTrigger()
}

defineExpose({ focusTrigger })
</script>

<template>
  <ComboboxRoot
    as="span" class="cf-picker" :open="open" :model-value="selected ?? null" :disabled="disabled"
    by="value" :reset-search-term-on-blur="!editable" :reset-search-term-on-select="!editable"
    :open-on-click="editable" @update:open="setOpen" @update:model-value="select"
  >
    <ComboboxAnchor v-if="editable" as="span" class="cf-picker-field" :data-state="open ? 'open' : 'closed'"
      @keydown.capture="editWithKeyboard">
      <ComboboxInput
        v-model="draft" :aria-label="label" :placeholder="placeholder" v-bind="$attrs"
        class="cf-picker-input" @input="navigatingSuggestions = false" @change="commitDraft"
      />
      <ComboboxTrigger class="cf-picker-input-toggle" :aria-label="`展开${label}建议`">
        <span class="cf-picker-chevron" aria-hidden="true" />
      </ComboboxTrigger>
    </ComboboxAnchor>
    <ComboboxAnchor v-else as-child>
      <ComboboxTrigger as-child>
        <button
          ref="trigger" type="button" role="combobox" tabindex="0" class="cf-picker-trigger"
          :aria-label="label" :title="selectedLabel" v-bind="$attrs"
          @keydown.down.up.prevent="openWithArrow"
        >
          <span class="cf-picker-value">{{ selectedLabel }}</span>
          <span class="cf-picker-chevron" aria-hidden="true" />
        </button>
      </ComboboxTrigger>
    </ComboboxAnchor>
    <ComboboxPortal>
      <ComboboxContent
        class="cf-picker-popup" :aria-label="label" position="popper" align="start" :side-offset="6" :collision-padding="8"
        hide-when-detached
      >
        <div v-if="!editable" class="cf-picker-search" role="presentation">
          <span class="cf-picker-search-icon" aria-hidden="true" />
          <ComboboxInput
            :aria-label="`搜索${label}`" :placeholder="searchPlaceholder ?? '搜索选项…'"
            :display-value="emptySearch" @keydown.tab.capture.stop="leaveWithTab"
          />
        </div>
        <ComboboxViewport class="cf-picker-options">
          <ComboboxEmpty class="cf-picker-empty" role="status">{{ editable ? '没有匹配的建议，可直接输入名称' : '没有匹配的选项' }}</ComboboxEmpty>
          <ComboboxItem
            v-for="option in options" :key="JSON.stringify([option.value, option.label, option.detail])"
            :value="option" :text-value="option.detail ? `${option.label} ${option.detail}` : option.label"
            class="cf-picker-option" @mousedown.prevent
          >
            <span>
              {{ option.label }}
              <small v-if="option.detail" class="cf-picker-option-detail">{{ option.detail }}</small>
            </span>
            <ComboboxItemIndicator class="cf-picker-check" aria-hidden="true" />
          </ComboboxItem>
        </ComboboxViewport>
      </ComboboxContent>
    </ComboboxPortal>
  </ComboboxRoot>
</template>
