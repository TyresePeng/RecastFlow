<script setup lang="ts">
/**
 * 概览页（/，工作台入口）：聚合全局 projects / pipelines / sessions，
 * 展示自动发现的项目、运行中/阻塞/失败、今日会话、流程数量、CLI 分布
 * 与最近会话；快捷入口直达各页。
 *
 * - 数据源全部复用既有全局 API，不新增聚合端点：listSessions（跨项目
 *   聚合，含 projectName）、listProjects、逐项目 listPipelines(projectId)
 *   客户端合并（本地回环服务，N 次请求开销可忽略；任一项目失败降级为
 *   该项目流程数未知，不拖垮整页）。
 * - 会话状态为列表级近似：failed/blocked 由节点状态直判，其余归 running
 *   ——精确五态（含 done/unknown）属于详情页 deriveSessionStatus 职责
 *   （需要全量 events），概览只做分组计数。
 * - 零数据引导：无项目或无任何会话时给出「直接打开 CLI 开始工作」的
 *   零配置引导，而非要求执行 observe（自动监控模式下无需预处理）。
 */
import { computed, onMounted, ref } from 'vue'
import SkillUsagePanel from '../components/SkillUsagePanel.vue'
import { ApiError, getHealth, listPipelines, listProjects, type PipelineSummary, type ProjectSummary } from '../lib/api'
import { listStatus } from '../lib/status'
import { useSessionsList } from '../composables/useSessionsList'
import { useClock } from '../composables/useClock'
import StatusBadge from '../components/ui/StatusBadge.vue'
import EmptyState from '../components/ui/EmptyState.vue'

// —— 会话：REST 首拉 + 全局流快照（与 Sessions 列表同源，新会话自动出现）——
const { sessions, live, error } = useSessionsList()
const now = useClock()
const loadError = ref<string | null>(null)

const projects = ref<ProjectSummary[]>([])
const pipelines = ref<PipelineSummary[]>([])
const globalScope = ref(false)
const pipelineLoadFailed = ref(false)
const projectCount = computed(() => new Set([...projects.value.map(p => p.id), ...sessions.value.flatMap(s => s.projectId === undefined ? [] : [s.projectId])]).size)

function describe(e: unknown): string {
  if (e instanceof ApiError) {
    return e.status === 0 ? '网络错误：无法连接 recastflow server' : `加载失败 (${e.status})：${e.message}`
  }
  return e instanceof Error ? e.message : '未知错误'
}

async function loadOverview(): Promise<void> {
  loadError.value = null
  try { globalScope.value = (await getHealth())?.scope === 'global' } catch { /* overview remains available */ }
  try {
    projects.value = await listProjects()
  } catch (e) {
    loadError.value = describe(e)
  }
  try {
    pipelines.value = globalScope.value
      ? (await Promise.all(projects.value.map(project => listPipelines({ projectId: project.id })))).flat()
      : await listPipelines()
    pipelineLoadFailed.value = false
  } catch {
    pipelineLoadFailed.value = true
  }
}
onMounted(loadOverview)
const overviewError = computed(() => loadError.value ?? (error.value === null ? null : describe(error.value)))

// —— 派生计数 ——
const mainSessions = computed(() => sessions.value.filter(s => s.parentId === undefined))
const running = computed(() => mainSessions.value.filter(s => listStatus(s) === 'running').length)
const blockedCount = computed(() => mainSessions.value.filter(s => listStatus(s) === 'blocked').length)
const failedCount = computed(() => mainSessions.value.filter(s => listStatus(s) === 'failed').length)

/** 今日会话数：startedAt ≥ 本地零点（未开始的 null 沉底不计）。 */
const todaySessions = computed(() => {
  const midnight = new Date(now.value)
  midnight.setHours(0, 0, 0, 0)
  const tomorrow = new Date(midnight)
  tomorrow.setDate(tomorrow.getDate() + 1)
  return mainSessions.value.filter(s => s.startedAt !== null && s.startedAt >= midnight.getTime() && s.startedAt < tomorrow.getTime()).length
})

/** CLI 分布：cli → 会话数（null 计入 未知）。 */
const cliDistribution = computed(() => {
  const map = new Map<string, number>()
  for (const s of mainSessions.value) {
    const key = s.cli ?? '未知'
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1])
})

const validPipelineCount = computed(() => pipelines.value.filter(p => p.valid).length)

/** 最近会话：startedAt 降序取前 8。 */
const recentSessions = computed(() =>
  [...mainSessions.value].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)).slice(0, 8),
)

function formatDateTime(ts: number | null): string {
  return ts === null ? '-' : new Date(ts).toLocaleString()
}

/** 零配置引导：无任何自动发现的项目或会话 → CLI 直开即监控。 */
const needsOnboarding = computed(() => sessions.value.length === 0)
</script>

<template>
  <section class="overview cf-page">
    <header class="cf-page-head overview-hero">
      <svg class="hero-flow" aria-hidden="true" viewBox="0 0 440 156" fill="none">
        <path d="M0 78H98L156 29H262L325 78H440M98 78H190L247 126H347M262 29H408M190 78H325" />
        <circle cx="98" cy="78" r="5" /><circle cx="156" cy="29" r="4" />
        <circle cx="190" cy="78" r="5" /><circle cx="262" cy="29" r="6" />
        <circle cx="247" cy="126" r="4" /><circle cx="325" cy="78" r="7" /><circle cx="347" cy="126" r="4" />
      </svg>
      <div><p class="cf-eyebrow">工作台</p><h1>运行概览</h1><p>关注正在进行的工作，快速找到需要处理的会话。</p></div>
      <div class="cf-actions"><span data-testid="overview-live" class="stream">{{ live ? '● 实时更新' : '○ 非实时' }}</span><RouterLink v-if="globalScope" data-testid="overview-token-link" class="cf-button" to="/sessions?tab=tokens">查看 Token 消耗</RouterLink><RouterLink class="cf-button cf-button--primary" to="/pipelines">查看流水线</RouterLink></div>
    </header>
    <div v-if="overviewError !== null" data-testid="overview-load-error" class="error-bar cf-list-meta" role="alert"><span>{{ overviewError }}</span><a class="cf-button" href="/">重新加载</a></div>

    <EmptyState
      v-if="needsOnboarding && overviewError === null"
      title="还没有可观察的内容"
      hint="安装并绑定全局 CLI 后，直接在任意项目里打开 Claude Code / opencode 开始工作——会话会自动出现在这里，无需执行 observe。"
    >
      <RouterLink class="guide-link" to="/pipelines">先看看流水线</RouterLink>
    </EmptyState>

    <template v-else>
      <section class="cards" data-testid="overview-cards">
        <div class="card">
          <p class="card-num" data-testid="overview-projects">{{ projectCount }}</p>
          <p class="card-label">自动发现项目</p>
        </div>
        <RouterLink class="card metric" to="/sessions?status=running">
          <p class="card-num" data-testid="overview-running">{{ running }}</p>
          <p class="card-label">运行中</p>
        </RouterLink>
        <RouterLink class="card metric metric-blocked" to="/sessions?status=blocked">
          <p class="card-num" data-testid="overview-blocked">{{ blockedCount }}</p>
          <p class="card-label">阻塞</p>
        </RouterLink>
        <RouterLink class="card metric metric-failed" to="/sessions?status=failed">
          <p class="card-num" data-testid="overview-failed">{{ failedCount }}</p>
          <p class="card-label">失败</p>
        </RouterLink>
        <RouterLink class="card metric" to="/sessions?window=today">
          <p class="card-num" data-testid="overview-today">{{ todaySessions }}</p>
          <p class="card-label">今日新开主会话</p>
        </RouterLink>
        <div class="card">
          <p class="card-num" data-testid="overview-pipelines">{{ validPipelineCount }}</p>
          <p class="card-label">
            流程{{ pipelineLoadFailed ? '（部分项目加载失败）' : '' }}
          </p>
        </div>
      </section>
    </template>

    <SkillUsagePanel :projects="projects" />

    <div v-if="!needsOnboarding || overviewError !== null" class="overview-grid">
      <section class="panel recent">
        <div class="panel-head">
          <h2>最近会话</h2>
          <RouterLink class="more" to="/sessions">查看全部 →</RouterLink>
        </div>
        <p v-if="recentSessions.length === 0" class="hint">暂无会话——打开 CLI 开始工作后自动出现</p>
        <ul v-else data-testid="overview-recent">
          <li v-for="s in recentSessions" :key="`${s.projectId ?? ''}:${s.id}`" class="recent-row">
            <RouterLink class="recent-id" :to="{ path: `/sessions/${encodeURIComponent(s.id)}`, query: s.projectId === undefined ? {} : { projectId: s.projectId } }">{{ s.id }}</RouterLink>
            <span class="recent-pipeline">{{ s.pipeline !== '' ? s.pipeline : '（观察流）' }}</span>
            <span v-if="s.projectName !== undefined" class="recent-project">{{ s.projectName }}</span>
            <span class="recent-cli">{{ s.cli ?? '-' }}</span>
            <span class="recent-time">{{ formatDateTime(s.startedAt) }}</span>
            <StatusBadge :status="listStatus(s)" />
          </li>
        </ul>
      </section>
      <div class="overview-side">
        <section class="panel">
          <h2>CLI 分布</h2>
          <p v-if="cliDistribution.length === 0" class="hint">暂无会话</p>
          <ul v-else data-testid="overview-cli-dist">
            <li v-for="[cli, count] in cliDistribution" :key="cli">
              <span class="cli-name">{{ cli }}</span>
              <span class="cli-count">{{ count }}</span>
            </li>
          </ul>
        </section>
        <section class="panel">
          <h2>快捷入口</h2>
          <ul class="links">
            <li><RouterLink to="/pipelines">流程列表</RouterLink></li>
            <li><RouterLink to="/sessions">运行会话</RouterLink></li>
            <li><RouterLink to="/skills">技能库</RouterLink></li>
          </ul>
        </section>
      </div>
    </div>
  </section>
</template>

<style scoped>
.overview {
  padding: var(--cf-space-3) var(--cf-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
  box-sizing: border-box;
}
.page-head {
  display: flex;
  align-items: center;
  gap: var(--cf-space-3);
}
.page-head h1 {
  margin: 0;
  font-size: 20px;
}
.stream {
  font-size: var(--cf-font-size-xs);
  color: var(--cf-text-tertiary);
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius-pill);
  padding: 1px 8px;
}
.error-bar {
  background: var(--cf-danger-bg);
  border: 1px solid var(--cf-danger);
  color: var(--cf-danger);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: var(--cf-font-size-sm);
}
.guide-link {
  color: var(--cf-accent);
  font-size: var(--cf-font-size-sm);
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: var(--cf-space-2);
}
.card {
  background: var(--cf-surface);
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: var(--cf-space-3);
}
.card-num {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
}
.card-label {
  margin: var(--cf-space-1) 0 0;
  font-size: var(--cf-font-size-sm);
  color: var(--cf-text-tertiary);
}
.panel {
  background: var(--cf-surface);
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: var(--cf-space-3);
}
.panel h2 {
  margin: 0 0 var(--cf-space-2);
  font-size: var(--cf-font-size-md);
}
.panel-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.more {
  font-size: var(--cf-font-size-sm);
  color: var(--cf-accent);
  text-decoration: none;
}
.panel ul {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
.panel li {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: var(--cf-font-size-sm);
}
.links a {
  color: var(--cf-accent);
  text-decoration: none;
}
.links a:hover {
  text-decoration: underline;
}
.cli-name {
  min-width: 90px;
}
.cli-count {
  color: var(--cf-text-tertiary);
}
.recent-row {
  border-bottom: 1px solid var(--cf-border-soft);
  padding-bottom: var(--cf-space-2);
}
.recent-id {
  color: var(--cf-accent);
  text-decoration: none;
  font-family: var(--cf-font-mono);
  font-size: var(--cf-font-size-sm);
}
.recent-id:hover {
  text-decoration: underline;
}
.recent-pipeline {
  color: var(--cf-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.recent-project,
.recent-cli {
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-xs);
}
.recent-time {
  margin-left: auto;
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-xs);
  white-space: nowrap;
}
.hint {
  margin: 0;
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-sm);
}
</style>

<style scoped>
.overview.cf-page { padding: var(--cf-gutter); gap: 16px; }
.overview-hero { position: relative; isolation: isolate; overflow: hidden; min-height: 108px; align-items: center; padding: clamp(14px, 2vw, 24px); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: linear-gradient(110deg, var(--cf-surface) 40%, var(--cf-hero-tint)); }
.hero-flow { position: absolute; inset: 0 0 0 auto; height: 100%; width: min(55%, 520px); z-index: -1; pointer-events: none; color: var(--cf-accent); opacity: .25; stroke: currentColor; }
.hero-flow circle { fill: var(--cf-surface); stroke-width: 2px; }
.overview .stream { background: var(--cf-surface); padding: 5px 9px; }
.overview .cards { grid-template-columns: repeat(6, minmax(0, 1fr)); }
.overview .card { min-width: 0; padding: 16px; background: var(--cf-surface); box-shadow: var(--cf-shadow-sm); }
.card-num { font: 700 clamp(25px, 3vw, 36px)/1.1 var(--cf-font-mono); font-variant-numeric: tabular-nums; }
.metric { text-decoration: none; color: var(--cf-text); }
.metric:hover { border-color: var(--cf-accent); }
.metric[href*='running'] .card-num { color: var(--cf-running); }
.metric-blocked .card-num { color: var(--cf-blocked); }
.metric-failed .card-num { color: var(--cf-failed); }
.overview-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 28%); align-items: start; gap: 12px; }
.overview-side { display: grid; min-width: 0; gap: 12px; }
.overview .panel { min-width: 0; padding: 16px; }
.recent-row { flex-wrap: wrap; }
.recent-row:last-child { border-bottom: 0; padding-bottom: 0; }
.recent-id, .recent-project { overflow-wrap: anywhere; }
@media (max-width: 1040px) { .overview .cards { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 880px) { .overview-grid { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 480px) { .overview .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
