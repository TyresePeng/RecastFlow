<script setup lang="ts">
/**
 * 画布自定义节点（Vue Flow slot #node-cf）：四类节点共用同一渲染组件。
 *
 * - 类型徽章色标 + id + 摘要行（按类型取最有辨识度的字段：agent 展示
 *   template/model/tools 数，skill 展示 template，gate 展示 mode，command
 *   展示命令文本）。
 * - 校验反馈由 Canvas 以 data 注入（invalid/error 级红框、warning/orphan
 *   级黄框、issues 列表挂 title 提示），本组件自身无状态、不回写。
 * - 左右 Handle（target←source）提供连线锚点；拖拽/选中行为由 Vue Flow
 *   外层 wrapper 承担。
 */
import { computed } from 'vue'
import { Handle, Position } from '@vue-flow/core'
import type { NodeState } from '@tyrese_guo_peng/recastflow-core'
import type { GraphNode } from '../lib/graph'

const props = defineProps<{
  /** Canvas 注入：图层节点 + 校验标记与消息（messages 已按节点过滤）。 */
  data: {
    node: GraphNode
    invalid: boolean
    warning: boolean
    issues: string[]
  }
  selected: boolean
  /** 运行视图注入（Canvas 不传）：节点运行状态 → 状态色 class。 */
  status?: NodeState
}>()

const node = computed(() => props.data.node)

/** 摘要行：按节点类型拼一行小字，空字符串时不渲染。 */
const summary = computed(() => {
  const n = props.data.node
  if (n.type === 'agent') {
    return [
      n.template,
      n.model !== undefined ? `model: ${n.model}` : null,
      n.tools !== undefined ? `tools: ${n.tools.length}` : null,
    ].filter(Boolean).join(' · ')
  }
  if (n.type === 'skill') return n.template ?? ''
  if (n.type === 'gate') return `mode: ${n.mode ?? '-'}`
  return n.command ?? ''
})

const stateClass = computed(() => ({
  'is-invalid': props.data.invalid,
  'is-warning': props.data.warning && !props.data.invalid,
  'is-selected': props.selected,
  ...(props.status === undefined ? {} : { [`status-${props.status}`]: true }),
}))

const issueTitle = computed(() => props.data.issues.join('\n'))
</script>

<template>
  <div
    class="cf-node"
    :class="[stateClass, { 'session-card': status !== undefined }]"
    data-testid="cf-node"
    :data-node-type="node.type"
    :title="data.issues.length > 0 ? issueTitle : undefined"
  >
    <Handle type="target" :position="Position.Left" />
    <div class="cf-node-head">
      <span class="cf-node-badge" :data-type="node.type">{{ node.type }}</span>
      <span class="cf-node-id" :title="status !== undefined ? node.id : undefined">{{ node.id }}</span>
      <span v-if="data.invalid" data-testid="cf-node-flag" class="cf-node-flag" aria-label="校验问题">!</span>
    </div>
    <div v-if="summary !== ''" class="cf-node-summary" :title="status !== undefined ? summary : undefined">{{ summary }}</div>
    <Handle type="source" :position="Position.Right" />
  </div>
</template>

<style scoped>
.cf-node {
  min-width: 140px;
  padding: var(--cf-space-2) var(--cf-space-3);
  border: 2px solid var(--cf-node-border);
  border-radius: var(--cf-radius);
  background: var(--cf-surface);
  font-size: 12px;
  color: var(--cf-text);
}
.cf-node.is-selected {
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 2px var(--cf-ring-accent);
}
.cf-node.is-invalid {
  border-color: var(--cf-failed);
  box-shadow: 0 0 0 2px var(--cf-ring-failed);
}
.cf-node.is-warning {
  border-color: var(--cf-blocked);
  box-shadow: 0 0 0 2px var(--cf-ring-blocked);
}
/* 运行视图状态色（spec §5.5）：pending 灰 / running 蓝脉冲 / done 绿 / blocked 橙 / failed 红 */
.cf-node.status-pending {
  border-color: var(--cf-neutral-soft);
}
.cf-node.status-running {
  border-color: var(--cf-running);
  box-shadow: 0 0 0 2px var(--cf-ring-running);
  animation: cf-pulse 2.8s ease-in-out 2;
}
@media (prefers-reduced-motion: reduce) {
  .cf-node.status-running { animation: none; }
}
.cf-node.status-done {
  border-color: var(--cf-success);
  box-shadow: 0 0 0 2px var(--cf-ring-success);
}
.cf-node.status-blocked {
  border-color: var(--cf-blocked);
  box-shadow: 0 0 0 2px var(--cf-ring-blocked-strong);
}
.cf-node.status-failed {
  border-color: var(--cf-failed);
  box-shadow: 0 0 0 3px var(--cf-ring-failed-strong);
}
@keyframes cf-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 2px var(--cf-ring-running);
  }
  50% {
    box-shadow: 0 0 8px 2px var(--cf-ring-running-strong);
  }
}
.cf-node-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.cf-node-badge {
  padding: 0 6px;
  border-radius: var(--cf-radius-pill);
  color: var(--cf-text-on-fill);
  font-size: 10px;
  line-height: 16px;
  text-transform: uppercase;
}
.cf-node-badge[data-type='agent'] {
  background: var(--cf-accent-fill);
}
.cf-node-badge[data-type='skill'] {
  /* 填充走 *-fill：原色 token 深色主题下被提亮，垫白字对比度不达标 */
  background: var(--cf-success-fill);
}
.cf-node-badge[data-type='gate'] {
  background: var(--cf-blocked-fill);
}
.cf-node-badge[data-type='command'] {
  background: var(--cf-neutral);
}
.cf-node-id {
  font-weight: 600;
}
.session-card { box-sizing: border-box; width: 224px; }
.session-card .cf-node-badge { flex: none; }
.session-card .cf-node-id { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cf-node-flag {
  margin-left: auto;
  width: 14px;
  height: 14px;
  border-radius: var(--cf-radius-pill);
  background: var(--cf-failed-fill);
  color: var(--cf-text-on-fill);
  font-size: 10px;
  line-height: 14px;
  text-align: center;
}
.cf-node-summary {
  margin-top: var(--cf-space-1);
  color: var(--cf-text-tertiary);
  font-size: 11px;
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
