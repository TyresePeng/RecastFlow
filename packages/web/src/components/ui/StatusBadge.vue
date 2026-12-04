<script setup lang="ts">
/**
 * 状态徽章：五态（done/failed/running/blocked/unknown）→ 语义色 + 中文
 * 文案。所有列表/详情屏的会话与节点状态徽章统一走本组件，避免各屏
 * 自配一套状态色映射。
 */
import { computed } from 'vue'
import type { BadgeStatus } from '../../lib/status'

const props = defineProps<{
  status: BadgeStatus
  /** 覆盖默认文案（如节点 id 直展）；缺省用状态名。 */
  label?: string
}>()

const LABELS: Record<BadgeStatus, string> = {
  done: '完成',
  failed: '失败',
  running: '运行中',
  blocked: '阻塞',
  unknown: '未知',
}

const text = computed(() => props.label ?? LABELS[props.status])
</script>

<template>
  <span :data-status="status" data-testid="status-badge" class="badge">{{ text }}</span>
</template>

<style scoped>
.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--cf-radius-pill);
  font-size: var(--cf-font-size-xs);
  font-weight: 600;
  line-height: 18px;
  white-space: nowrap;
}
.badge[data-status='done'] {
  color: var(--cf-success);
  background: var(--cf-success-bg);
}
.badge[data-status='failed'] {
  color: var(--cf-failed);
  background: var(--cf-failed-bg);
}
.badge[data-status='running'] {
  color: var(--cf-running);
  background: var(--cf-running-bg);
}
.badge[data-status='blocked'] {
  color: var(--cf-blocked);
  background: var(--cf-blocked-bg);
}
.badge[data-status='unknown'] {
  color: var(--cf-text-tertiary);
  background: var(--cf-neutral-badge-bg);
}
</style>
