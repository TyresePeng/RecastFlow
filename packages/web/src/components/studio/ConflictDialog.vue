<script setup lang="ts">
import { computed, ref } from 'vue'
import { ID_PATTERN } from '@tyrese_guo_peng/recastflow-core'
import { diffLines } from '../../lib/diff'
import type { SaveConflict } from './studioUtils'

const props = defineProps<{ conflict: SaveConflict; name: string; saving: boolean }>()
const emit = defineEmits<{ loadLatest: []; saveCopy: [name: string] }>()
const copyName = ref(`${props.name}-copy`)
const showDiff = ref(true)
const nameError = computed(() => ID_PATTERN.test(copyName.value) ? null : `副本名必须匹配 ${ID_PATTERN}`)
const changes = computed(() => diffLines(props.conflict.remoteYaml, props.conflict.localYaml))

function saveCopy(): void {
  if (nameError.value === null) emit('saveCopy', copyName.value)
}
</script>

<template>
  <div class="conflict-backdrop" data-testid="save-conflict" role="dialog" aria-modal="true" aria-labelledby="conflict-title">
    <section class="conflict-dialog">
      <h2 id="conflict-title">保存冲突：服务端已有更新</h2>
      <p>本地草稿未被覆盖，服务端文件也没有被本次保存修改。请比较后选择加载最新版本，或把当前草稿另存为副本。</p>
      <button type="button" data-testid="toggle-conflict-diff" @click="showDiff = !showDiff">{{ showDiff ? '收起比较' : '比较 YAML' }}</button>
      <div v-if="showDiff" class="conflict-compare">
        <pre data-testid="conflict-remote"><strong>服务端最新（revision {{ conflict.remoteRevision }}）</strong>{{ conflict.remoteYaml }}</pre>
        <pre data-testid="conflict-local"><strong>本地草稿（未落盘）</strong>{{ conflict.localYaml }}</pre>
      </div>
      <div v-if="showDiff" class="conflict-lines" aria-label="逐行比较">
        <div v-for="(line, index) in changes" :key="index" :class="line.type">{{ line.type === 'del' ? '-' : line.type === 'add' ? '+' : ' ' }} {{ line.text }}</div>
      </div>
      <div class="conflict-actions">
        <button type="button" data-testid="load-latest" :disabled="saving" @click="emit('loadLatest')">加载最新（保留本地草稿供恢复）</button>
        <label>另存副本 <input v-model="copyName" data-testid="copy-name" type="text" /></label>
        <button type="button" data-testid="save-copy" :disabled="saving || nameError !== null" @click="saveCopy">创建副本</button>
      </div>
      <p v-if="nameError !== null" class="conflict-error">{{ nameError }}</p>
    </section>
  </div>
</template>

<style scoped>
.conflict-backdrop { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 24px; background: rgb(0 0 0 / 45%); }
.conflict-dialog { width: min(1100px, 96vw); max-height: 90vh; overflow: auto; box-sizing: border-box; padding: 20px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); color: var(--cf-text); }
h2 { margin: 0; font-size: 18px; }
.conflict-compare { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
pre { max-height: 300px; overflow: auto; padding: 12px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); font: 12px/1.5 var(--cf-font-mono); white-space: pre-wrap; }
pre strong { display: block; margin-bottom: 8px; font-family: inherit; }
.conflict-lines { max-height: 180px; overflow: auto; margin: 10px 0; font: 12px/1.45 var(--cf-font-mono); }
.conflict-lines .del { color: var(--cf-danger); background: var(--cf-danger-bg); }
.conflict-lines .add { color: var(--cf-success); background: var(--cf-accent-bg); }
.conflict-lines .same { color: var(--cf-text-tertiary); }
.conflict-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.conflict-actions label { display: flex; align-items: center; gap: 6px; font-size: 13px; }
input { padding: 6px 8px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); }
button { padding: 6px 10px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); background: var(--cf-surface); color: var(--cf-text); cursor: pointer; }
.conflict-error { color: var(--cf-danger); }
</style>
