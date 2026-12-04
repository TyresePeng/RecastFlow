<script setup lang="ts">
import { computed } from 'vue'
import type { ValidateResult } from '../../lib/api'
import type { StudioIssue, YamlErrorLocation } from './studioUtils'

const props = defineProps<{
  localError: string | null
  errorLocation: YamlErrorLocation | null
  serverResult: ValidateResult | null
  validateError: string | null
  clientIssues: StudioIssue[]
  pending: boolean
}>()
const emit = defineEmits<{ locate: [] }>()

const dslError = computed(() => props.serverResult !== null && !props.serverResult.ok ? props.serverResult.error : null)
const warnings = computed(() => props.serverResult?.ok ? props.serverResult.warnings : [])
</script>

<template>
  <section class="validation-panel" data-testid="validation-panel" aria-label="流程校验">
    <p v-if="pending" class="validation-pending" data-testid="validation-pending">正在解析并等待最新服务端校验…</p>
    <div v-if="localError !== null" class="error-bar" data-testid="yaml-error">
      <span>{{ localError }}</span>
      <button
        v-if="errorLocation !== null"
        type="button"
        data-testid="locate-yaml-error"
        @click="emit('locate')"
      >定位到第 {{ errorLocation.line }} 行，第 {{ errorLocation.column }} 列</button>
    </div>
    <p v-if="dslError !== null && dslError !== localError" data-testid="dsl-error" class="error-bar">{{ dslError }}</p>
    <p v-else-if="dslError !== null" data-testid="dsl-error" class="error-bar">{{ dslError }}</p>
    <p v-if="validateError !== null" data-testid="validate-error" class="error-bar">{{ validateError }}</p>

    <details v-if="clientIssues.length > 0 || warnings.length > 0" class="issue-details" open>
      <summary>校验明细（{{ clientIssues.length + warnings.length }}）</summary>
      <ul>
        <li v-for="(issue, index) in clientIssues" :key="`client-${index}`" :class="issue.level">
          <strong v-if="issue.node">{{ issue.node }} · </strong>{{ issue.message }}
        </li>
        <li v-for="(warning, index) in warnings" :key="`server-${index}`" class="warning">
          <strong v-if="warning.node">{{ warning.node }} · </strong>{{ warning.message }}
        </li>
      </ul>
    </details>
  </section>
</template>

<style scoped>
.validation-panel { display: flex; flex-direction: column; gap: var(--cf-space-2); }
.validation-panel:empty { display: none; }
.error-bar { background: var(--cf-danger-bg); border: 1px solid var(--cf-danger); color: var(--cf-danger); padding: var(--cf-space-2) var(--cf-space-3); border-radius: var(--cf-radius-sm); margin: 0; font-size: 13px; white-space: pre-wrap; }
.error-bar button { display: block; margin-top: 6px; padding: 3px 8px; border: 1px solid currentColor; border-radius: var(--cf-radius-sm); background: transparent; color: inherit; cursor: pointer; white-space: normal; }
.validation-pending { margin: 0; color: var(--cf-text-tertiary); font-size: 12px; }
.issue-details { border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); padding: 6px 10px; font-size: 12px; }
.issue-details summary { cursor: pointer; color: var(--cf-text-secondary); }
.issue-details ul { margin: 6px 0 0; padding-left: 20px; }
.issue-details .error { color: var(--cf-danger); }
.issue-details .warning { color: var(--cf-blocked); }
</style>
