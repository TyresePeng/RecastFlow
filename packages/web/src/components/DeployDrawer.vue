<script setup lang="ts">
/**
 * Deploy 抽屉（画布页内）：targets 多选 → diff 预览（逐 target 计划 +
 * 逐文件行级着色）→ 逐 plan 确认勾选 → confirm 写盘 → 结果清单。
 *
 * 行为约定（Plan 4 Task 5）：
 * - targets 默认全选（来自画布图状态的 pipeline.targets）；选择变更即
 *   重置 diff/结果/确认勾选/错误态——旧结论绝不为新选择放行。
 * - 「Generate diff」→ diffPipeline(name, 选中 targets)；loader warnings
 *   黄条展示；422 判别载荷（invalid-dsl / invalid-targets /
 *   missing-templates）分型渲染；status 0 网络错误条。
 * - 「Confirm write」门禁：diff 存在 && 每个有变更的 plan 勾选确认
 *   （防误触；全 unchanged 的 plan 无需勾选）→ deployPipeline(confirm)。
 * - 结果：逐 target written 计数 + backup 目录；全 unchanged 提示；
 *   回滚指回 cli（recastflow rollback）。
 * - 行级 diff 用本地 diffLines（LCS，不引外部库）：same 灰 / del 红 /
 *   add 绿，create 文件全绿。
 */
import { computed, ref, watch } from 'vue'
import type { Target, ValidationIssue } from '@recastflow/core'
import {
  ApiError,
  deployPipeline,
  diffPipeline,
  type DeployBlockPayload,
  type DeployRunResult,
  type PlanDTO,
} from '../lib/api'
import { diffLines, type DiffLine } from '../lib/diff'

const props = defineProps<{
  /** 部署对象 pipeline 名（路由参数）。 */
  name: string
  commandName?: string
  projectId?: string
  /** 可选 targets（画布图状态——与盘上 pipeline.targets 一致）。 */
  targets: Target[]
}>()

const emit = defineEmits<{ close: [] }>()

// —— 选择态 ——
const selected = ref<Target[]>([...props.targets])

// —— diff / deploy 状态 ——
const diffing = ref(false)
const deploying = ref(false)
const plans = ref<PlanDTO[] | null>(null)
const warnings = ref<ValidationIssue[]>([])
/** 逐 plan 确认勾选（仅"有变更"的 plan 参与门禁）。 */
const confirms = ref<Record<string, boolean>>({})
const result = ref<DeployRunResult | null>(null)
const blockPayload = ref<DeployBlockPayload | null>(null)
const error = ref<string | null>(null)
const copyStatus = ref('')

async function copyCommand(): Promise<void> {
  try {
    await navigator.clipboard.writeText(`/pipeline-${props.commandName ?? props.name}`)
    copyStatus.value = '已复制'
  } catch { copyStatus.value = '请手动选择命令复制' }
}

/** 选择变更即重置全部下游状态（旧 diff/结果绝不跨选择复用）。 */
watch(
  selected,
  () => {
    plans.value = null
    warnings.value = []
    confirms.value = {}
    result.value = null
    blockPayload.value = null
    error.value = null
    copyStatus.value = ''
  },
  { deep: true },
)

/** ApiError → 展示态：422/400 判别载荷 → blockPayload；其余 → 错误条。
 * 判别 status 命中但载荷形状损坏（narrow 失败）→ 不静默，落到通用错误条。
 * action 传完整的失败短语（由调用方处理中英混排空格）；server 透传的
 * message 保留原文。 */
function handleError(e: unknown, action: string): void {
  if (e instanceof ApiError) {
    if (e.status === 0) {
      error.value = '网络错误：无法连接 recastflow server'
      return
    }
    const payload = e.payload
    if (typeof payload === 'object' && payload !== null) {
      const rec = payload as { status?: unknown }
      if (rec.status === 'invalid-dsl' || rec.status === 'invalid-targets' || rec.status === 'missing-templates') {
        const narrowed = narrowPayload(payload, rec.status)
        if (narrowed !== null) {
          blockPayload.value = narrowed
          return
        }
      }
    }
    error.value = `${action} (${e.status})：${e.message}`
    return
  }
  error.value = e instanceof Error ? e.message : '未知错误'
}

/** 收窄校验通过的判别载荷（形状不符按普通错误处理）。 */
function narrowPayload(payload: object, status: 'invalid-dsl' | 'invalid-targets' | 'missing-templates'): DeployBlockPayload | null {
  const rec = payload as { error?: unknown; issues?: unknown }
  if (status !== 'missing-templates') {
    if (typeof rec.error !== 'string') return null
    return status === 'invalid-dsl' ? { status: 'invalid-dsl', error: rec.error } : { status: 'invalid-targets', error: rec.error }
  }
  if (!Array.isArray(rec.issues)) return null
  const issues: { node: string; template: string }[] = []
  for (const item of rec.issues) {
    if (typeof item !== 'object' || item === null) return null
    const r = item as { node?: unknown; template?: unknown }
    if (typeof r.node !== 'string' || typeof r.template !== 'string') return null
    issues.push({ node: r.node, template: r.template })
  }
  return { status: 'missing-templates', issues }
}

/** 请求竞态令牌：响应必须对应当前选择——令牌过期（被新请求接管）或
 * 选择在途变化（快照不等）→ 迟到响应整包丢弃，绝不覆盖当前状态。 */
let diffToken = 0

/** 响应是否仍然新鲜（令牌未过期且选择未变）。 */
function responseFresh(token: number, requested: Target[]): boolean {
  return token === diffToken && JSON.stringify(selected.value) === JSON.stringify(requested)
}

async function generateDiff(): Promise<void> {
  if (diffing.value || selected.value.length === 0) return
  const token = ++diffToken
  const requested = [...selected.value]
  diffing.value = true
  error.value = null
  blockPayload.value = null
  result.value = null
  try {
    const r = await (props.projectId ? diffPipeline(props.name, requested, { projectId: props.projectId }) : diffPipeline(props.name, requested))
    if (!responseFresh(token, requested)) return
    fingerprint.value = r.fingerprint
    plans.value = r.plans
    warnings.value = r.warnings
    confirms.value = {}
  } catch (e) {
    if (!responseFresh(token, requested)) return
    plans.value = null
    warnings.value = []
    handleError(e, 'diff 失败')
  } finally {
    if (token === diffToken) diffing.value = false
  }
}

/** plan 是否有变更（create/modify > 0）——决定确认勾选是否参与门禁。 */
function hasChanges(plan: PlanDTO): boolean {
  return plan.counts.create + plan.counts.modify > 0
}

/** 写盘门禁：diff 存在 + 每个有变更的 plan 已勾选确认 + 不在写盘中。 */
const fingerprint = ref('')
const writeEnabled = computed(() => {
  if (plans.value === null || !fingerprint.value || deploying.value) return false
  return plans.value.filter(hasChanges).every(p => confirms.value[p.target] === true)
})

async function deploy(): Promise<void> {
  if (!writeEnabled.value) return
  deploying.value = true
  error.value = null
  blockPayload.value = null
  try {
    result.value = await deployPipeline(props.name, { confirm: true, targets: [...selected.value], fingerprint: fingerprint.value, ...(props.projectId ? { projectId: props.projectId } : {}) })
    // 部署已落盘：旧 diff 不再成立——清空 plans/confirms，杜绝对陈旧 diff
    // 二次写盘；结果清单保留展示（重新 diff 才会重新出计划）。
    plans.value = null
    warnings.value = []
    confirms.value = {}
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      plans.value = null
      confirms.value = {}
      warnings.value = []
    }
    handleError(e, '部署失败')
  } finally {
    deploying.value = false
  }
}

/** 行渲染文本：del 加 '-'、add 加 '+' 前缀（same 两个空格对齐）。 */
function lineText(line: DiffLine): string {
  if (line.type === 'del') return `- ${line.text}`
  if (line.type === 'add') return `+ ${line.text}`
  return `  ${line.text}`
}

/**
 * 逐文件行级 diff 的 memo 缓存（per-file computed）：key = target +
 * '\u0000' + path——不同 target 可能产出同名相对路径，path 单独作 key
 * 会串值。以 plans 为源派生：plans 引用不变（勾选确认/请求态切换等任意
 * 重渲染）→ 整表缓存命中，LCS 不重跑；此前模板内直接调 diffLines，每次
 * 重渲染都对每文件重复全量计算。
 */
const diffCache = computed<Map<string, DiffLine[]>>(() => {
  const cache = new Map<string, DiffLine[]>()
  for (const plan of plans.value ?? []) {
    for (const d of plan.diffs) {
      cache.set(`${plan.target}\u0000${d.path}`, diffLines(d.before, d.after))
    }
  }
  return cache
})

/** 模板取值入口：miss 理论不可达（diffCache 与模板同源于 plans），兜底
 * 空数组保渲染健壮。 */
function diffFor(target: string, path: string): DiffLine[] {
  return diffCache.value.get(`${target}\u0000${path}`) ?? []
}
</script>

<template>
  <aside class="drawer" data-testid="deploy-drawer">
    <header class="drawer-head">
      <h2>部署预览</h2>
      <button class="cf-button" data-testid="deploy-close" type="button" aria-label="关闭部署面板" @click="emit('close')">关闭</button>
    </header>

    <section class="targets">
      <!-- 标题即 DSL 字段名 targets，保留英文 -->
      <h3>部署目标</h3>
      <label v-for="t in props.targets" :key="t" class="target-row">
        <input
          v-model="selected"
          data-testid="deploy-target"
          type="checkbox"
          :value="t"
          :disabled="diffing"
        />
        <span>{{ t }}</span>
      </label>
    </section>

    <button
      data-testid="deploy-diff"
      class="cf-button"
      type="button"
      :disabled="diffing || selected.length === 0"
      @click="generateDiff"
    >
      {{ diffing ? 'diff 生成中…' : '生成 diff' }}
    </button>

    <p v-if="error !== null" data-testid="deploy-error" class="error-bar">{{ error }}</p>
    <div v-if="blockPayload !== null" data-testid="deploy-payload" class="error-bar">
      <template v-if="blockPayload.status === 'invalid-dsl'">
        <p>DSL 无效——修正后重试</p>
        <pre>{{ blockPayload.error }}</pre>
      </template>
      <template v-else-if="blockPayload.status === 'invalid-targets'">
        <p>targets 无效</p>
        <pre>{{ blockPayload.error }}</pre>
      </template>
      <template v-else>
        <p>缺少模板——请先创建后再部署</p>
        <ul>
          <li v-for="i in blockPayload.issues" :key="`${i.node}-${i.template}`">
            {{ i.node }} → {{ i.template }}
          </li>
        </ul>
      </template>
    </div>

    <div v-if="warnings.length > 0" data-testid="deploy-warnings" class="warn-bar">
      <p v-for="(w, i) in warnings" :key="i">{{ w.message }}</p>
    </div>

    <section
      v-for="plan in plans ?? []"
      :key="plan.target"
      class="plan"
      data-testid="deploy-plan"
      :data-target="plan.target"
    >
      <div class="plan-head">
        <h3>{{ plan.target }}</h3>
        <span data-testid="deploy-plan-counts" class="counts">
          {{ plan.counts.create }} 新建 / {{ plan.counts.modify }} 更新 / {{ plan.counts.unchanged }} 无变更
        </span>
      </div>
      <label v-if="hasChanges(plan)" class="confirm-row">
        <input v-model="confirms[plan.target]" data-testid="deploy-confirm" type="checkbox" />
        <span>确认写入 {{ plan.target }}</span>
      </label>
      <div
        v-for="d in plan.diffs"
        :key="d.path"
        class="file"
        data-testid="deploy-file"
        :data-status="d.status"
      >
        <div class="file-head">
          <span class="path">{{ d.path }}</span>
          <span class="badge" :data-action="d.status">{{ d.status }}</span>
        </div>
        <pre class="diff"><div
          v-for="(line, i) in diffFor(plan.target, d.path)"
          :key="i"
          class="diff-line"
          :class="`is-${line.type}`"
          data-testid="deploy-line"
          :data-kind="line.type"
        >{{ lineText(line) }}</div></pre>
      </div>
    </section>

    <button
      data-testid="deploy-confirm-write"
      class="cf-button cf-button--primary"
      type="button"
      :disabled="!writeEnabled"
      @click="deploy"
    >
      {{ deploying ? '写入中…' : '确认写入' }}
    </button>

    <div v-if="result !== null" class="result">
      <p v-if="result.results.length" class="rollback-hint">在已部署的 CLI 中输入 <code>/pipeline-{{ commandName ?? name }}</code> 启动。流程由 CLI 按指令执行。
        <button type="button" class="cf-button" @click="copyCommand">复制启动命令</button> <span role="status">{{ copyStatus }}</span>
      </p>
      <p v-if="result.unchanged === true" data-testid="deploy-unchanged" class="ok-bar">
        所有文件均无变更——未写入任何内容
      </p>
      <ul v-else>
        <li v-for="r in result.results" :key="r.target" data-testid="deploy-result">
          {{ r.target }}：已写入 {{ r.written }} 个文件
          <span v-if="r.backupDir !== null" class="backup">备份：{{ r.backupDir }}</span>
        </li>
      </ul>
      <p data-testid="deploy-rollback" class="rollback-hint">回滚请执行 cli 命令：recastflow rollback</p>
    </div>
  </aside>
</template>

<style scoped>
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(540px, 100vw);
  overflow-y: auto;
  background: var(--cf-surface);
  border-left: 1px solid var(--cf-border);
  box-shadow: -8px 0 24px var(--cf-shadow-drawer);
  padding: var(--cf-space-4);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
  box-sizing: border-box;
}
.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.drawer-head h2 {
  margin: 0;
  font-size: 16px;
}
.targets {
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
}
.targets h3,
.plan h3 {
  margin: 0 0 6px;
  font-size: 13px;
}
.target-row {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: 13px;
  padding: 2px 0;
}
.plan {
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
}
.plan-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.counts {
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.confirm-row {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: 13px;
  color: var(--cf-blocked);
  margin: 6px 0;
}
.file {
  border: 1px solid var(--cf-border-soft);
  border-radius: var(--cf-radius-sm);
  margin-top: var(--cf-space-2);
  overflow: hidden;
}
.file-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--cf-space-2);
  padding: 6px 10px;
  background: var(--cf-surface-muted);
}
.path {
  font-family: var(--cf-font-mono);
  font-size: 12px;
}
.badge {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: var(--cf-radius-pill);
  color: var(--cf-text-on-fill);
  text-transform: uppercase;
}
.badge[data-action='create'] {
  /* 填充走 *-fill：原色 token 深色主题下被提亮，垫白字对比度不达标 */
  background: var(--cf-success-fill);
}
.badge[data-action='modify'] {
  background: var(--cf-blocked-fill);
}
.badge[data-action='unchanged'] {
  background: var(--cf-neutral-soft);
}
.diff {
  margin: 0;
  padding: 6px 0;
  font-family: var(--cf-font-mono);
  font-size: 12px;
  line-height: 18px;
  overflow-x: auto;
}
.diff-line {
  padding: 0 10px;
  white-space: pre;
}
.diff-line.is-same {
  color: var(--cf-neutral-soft);
  background: var(--cf-surface-muted);
}
.diff-line.is-del {
  color: var(--cf-failed-strong);
  background: var(--cf-failed-strong-bg);
  text-decoration: line-through;
}
.diff-line.is-add {
  color: var(--cf-success-strong);
  background: var(--cf-success-strong-bg);
}
.error-bar {
  background: var(--cf-danger-bg);
  border: 1px solid var(--cf-danger);
  color: var(--cf-danger);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: 13px;
}
.error-bar pre {
  white-space: pre-wrap;
  margin: var(--cf-space-1) 0 0;
  font-size: 12px;
}
.warn-bar {
  background: var(--cf-blocked-bg);
  border: 1px solid var(--cf-blocked);
  color: var(--cf-blocked);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: 13px;
}
.warn-bar p {
  margin: 0;
}
.ok-bar {
  background: var(--cf-success-bg);
  border: 1px solid var(--cf-success);
  color: var(--cf-success);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
}
.result ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-1);
  font-size: 13px;
}
.backup {
  color: var(--cf-text-tertiary);
  font-size: 12px;
  margin-left: var(--cf-space-2);
}
.rollback-hint {
  margin: var(--cf-space-2) 0 0;
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
</style>
