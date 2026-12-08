<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { getHealth, getSkillUsage, type SkillUsage, type ProjectSummary } from '../lib/api'
import AppCombobox from './ui/AppCombobox.vue'
import AppSelect from './ui/AppSelect.vue'

defineProps<{ projects: ProjectSummary[] }>()
const available = ref(false)
const days = ref('7')
const cli = ref('')
const projectId = ref('')
const selected = ref('')
const result = ref<SkillUsage | null>(null)
const failed = ref(false)
const refresh = ref(0)
const today = ref(Date.now())
const trendName = ref('')
const trendSkill = computed(() => result.value?.skills.find(skill => skill.name === trendName.value) ?? result.value?.skills[0])
const dayOptions = [{ value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }]
const cliOptions = [{ value: '', label: '全部 CLI' }, { value: 'claude-code', label: 'claude-code' }, { value: 'opencode', label: 'opencode' }]
const trendOptions = computed(() => result.value?.skills.map(({ name }) => ({ value: name, label: name })) ?? [])
const trend = computed(() => Array.from({ length: Number(days.value) }, (_, index) => {
  const day = new Date(today.value - (Number(days.value) - index - 1) * 86_400_000).toISOString().slice(0, 10)
  return { day, count: trendSkill.value?.daily[day] ?? 0 }
}))
const peak = computed(() => Math.max(1, ...trend.value.map(point => point.count)))
const maximum = computed(() => peak.value <= 1 ? 1 : Math.ceil(peak.value / 2) * 2)
const rankingPage = ref(1)
const rankingPageSize = 5
const rankingPageCount = computed(() => Math.ceil((result.value?.skills.length ?? 0) / rankingPageSize))
const rankOffset = computed(() => (rankingPage.value - 1) * rankingPageSize)
const ranked = computed(() => result.value?.skills.slice(rankOffset.value, rankOffset.value + rankingPageSize) ?? [])
const rankMaximum = computed(() => result.value?.skills[0]?.calls || 1)
const hoveredDay = ref<string | null>(null)
const chosenDay = ref<string | null>(null)
const chart = ref<HTMLElement | null>(null)
const activeDay = computed(() => trend.value.find(point => point.day === (hoveredDay.value ?? chosenDay.value)) ?? trend.value.at(-1))
const dateLabels = computed(() => trend.value.flatMap((point, index) => days.value === '7' || [0, 7, 14, 21, 29].includes(index)
  ? [{ ...point, offset: (index + 0.5) / trend.value.length * 100 }] : []))
const detail = computed(() => result.value?.skills.find(skill => skill.name === selected.value))

function navigateDays(event: KeyboardEvent, index: number): void {
  const last = trend.value.length - 1
  const next = event.key === 'ArrowLeft' ? Math.max(0, index - 1)
    : event.key === 'ArrowRight' ? Math.min(last, index + 1)
      : event.key === 'Home' ? 0 : event.key === 'End' ? last : null
  if (next === null) return
  event.preventDefault()
  hoveredDay.value = null
  chart.value?.querySelectorAll('button')[next]?.focus()
}

function changeRankingPage(page: number): void {
  rankingPage.value = page
  if (!ranked.value.some(skill => skill.name === selected.value)) selected.value = ''
}

function showSkill(name: string): void {
  if (name !== trendSkill.value?.name) {
    hoveredDay.value = null
    chosenDay.value = null
  }
  trendName.value = name
}

function selectRankedSkill(name: string): void {
  showSkill(name)
  selected.value = selected.value === name ? '' : name
}

let timer: ReturnType<typeof setInterval> | undefined
let disposed = false
onMounted(async () => {
  try { available.value = (await getHealth()).scope === 'global' && !disposed } catch { return }
  if (available.value) timer = setInterval(() => refresh.value++, 60_000)
})
onUnmounted(() => { disposed = true; clearInterval(timer) })
watch([available, days, cli, projectId, refresh], async ([enabled, range, host, project, revision], previous, onCleanup) => {
  if (!enabled) return
  today.value = Date.now()
  if (previous[4] === revision) {
    result.value = null
    hoveredDay.value = null
    chosenDay.value = null
    rankingPage.value = 1
    selected.value = ''
  }
  failed.value = false
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  try {
    const data = await getSkillUsage({ days: range, cli: host, projectId: project }, controller.signal)
    if (!controller.signal.aborted) {
      result.value = data
      changeRankingPage(Math.min(rankingPage.value, Math.max(1, rankingPageCount.value)))
    }
  } catch { if (!controller.signal.aborted) failed.value = true }
})
</script>

<template>
  <section v-if="available" class="usage" aria-label="技能使用统计">
    <header class="usage-head"><div><h2>技能使用</h2><p>查看 CLI 技能调用趋势和相关会话。</p></div><div class="filters">
      <AppSelect v-model="days" :options="dayOptions" aria-label="技能统计时间" />
      <AppCombobox v-model="projectId" label="技能统计项目" search-placeholder="搜索项目…"
        :options="[{ value: '', label: '全部项目' }, ...projects.map(project => ({ value: project.id, label: project.name ?? project.id }))]" />
      <AppSelect v-model="cli" :options="cliOptions" aria-label="技能统计 CLI" />
    </div></header>
    <p v-if="failed" class="state" role="status">暂时无法加载统计。 <button class="cf-button" type="button" @click="refresh++">重试</button></p>
    <p v-else-if="result === null" class="state" role="status">正在加载…</p>
    <p v-else-if="result.skills.length === 0" class="state">当前范围暂无技能调用记录。使用 CLI 调用技能后，这里会显示趋势和排行。</p>
    <template v-else>
      <div class="usage-grid">
        <div class="trend">
          <div class="trend-head">
            <div class="trend-skill">
              <h3>单技能趋势 <span class="timezone">UTC</span></h3>
              <AppCombobox label="趋势图技能" search-placeholder="搜索技能…" :options="trendOptions"
                :model-value="trendSkill?.name ?? ''" @update:model-value="showSkill" />
              <p class="totals"><strong>{{ trendSkill?.calls }}</strong> 次调用（所选时段）</p>
            </div>
            <div v-if="activeDay" class="day-readout">
              <span>{{ activeDay.day }}</span>
              <strong data-testid="skill-day-value">{{ activeDay.count }} 次调用</strong>
            </div>
          </div>
          <div class="chart" role="group" aria-label="每日调用次数（UTC），可使用方向键查看日期">
            <div class="y-axis" aria-hidden="true"><span>{{ maximum }}</span><span v-if="maximum > 1">{{ maximum / 2 }}</span><span>0</span></div>
            <div ref="chart" class="trend-plot" :class="{ 'with-midline': maximum > 1 }" @pointerleave="hoveredDay = null">
              <button v-for="({ day, count }, index) in trend" :key="day" type="button" class="day"
                :class="{ 'is-active': activeDay?.day === day, 'is-zero': count === 0 }"
                :tabindex="(chosenDay ?? trend.at(-1)?.day) === day ? 0 : -1"
                :aria-label="`${day}（UTC）：${count} 次调用`"
                @pointerenter="hoveredDay = day" @focus="chosenDay = day" @click="chosenDay = day" @keydown="navigateDays($event, index)">
                <span aria-hidden="true" :style="{ blockSize: count === 0 ? '2px' : `max(2px, ${count / maximum * 100}%)` }"></span>
              </button>
            </div>
            <div class="x-axis" aria-hidden="true"><span v-for="point in dateLabels" :key="point.day" :style="{ left: `clamp(13px, ${point.offset}%, calc(100% - 13px))` }">{{ point.day.slice(5).replace('-', '/') }}</span></div>
          </div>
        </div>
        <div class="ranking">
          <div class="ranking-head"><h3>技能排行</h3><span>按调用次数 · 共 {{ result.skills.length }} 项</span></div>
          <ol class="rank" :start="rankOffset + 1">
            <li v-for="(skill, index) in ranked" :key="skill.name">
              <button type="button" class="rank-entry" :class="{ 'is-chart-skill': trendSkill?.name === skill.name }" :aria-expanded="selected === skill.name" @click="selectRankedSkill(skill.name)">
                <span class="rank-index" aria-hidden="true">{{ rankOffset + index + 1 }}</span>
                <span class="rank-text"><strong>{{ skill.name }}</strong><small>{{ skill.sessions.length }} 个会话<span v-if="skill.confirmedLoads > 0"> · {{ skill.confirmedLoads }} 次确认加载</span></small></span>
                <span class="rank-value">{{ skill.calls }} 次</span>
                <span class="rank-meter" aria-hidden="true"><span :style="{ width: `${skill.calls / rankMaximum * 100}%` }"></span></span>
              </button>
            </li>
          </ol>
          <nav v-if="rankingPageCount > 1" class="rank-pagination" aria-label="技能排行分页">
            <button class="cf-button" type="button" :disabled="rankingPage === 1" @click="changeRankingPage(rankingPage - 1)">上一页</button>
            <span aria-live="polite">第 {{ rankingPage }} / {{ rankingPageCount }} 页</span>
            <button class="cf-button" type="button" :disabled="rankingPage === rankingPageCount" @click="changeRankingPage(rankingPage + 1)">下一页</button>
          </nav>
        </div>
      </div>
      <div v-if="detail" class="details">
        <h3>{{ detail.name }} · 相关会话</h3>
        <ul><li v-for="session in detail.sessions" :key="JSON.stringify([session.projectId, session.id])">
          <RouterLink :to="{ path: `/sessions/${encodeURIComponent(session.id)}`, query: { projectId: session.projectId } }">{{ session.projectName }} · {{ session.id }}</RouterLink> · {{ session.calls }} 次
        </li></ul>
      </div>
    </template>
    <details class="method"><summary>统计口径</summary><p>仅统计 CLI 明确上报名称的技能调用，按 UTC 日期汇总。Claude Code 和 OpenCode 的成功信号须与同一会话中的技能调用匹配，才计为确认加载。未确认不代表失败。早期未采集名称的记录和推荐注入不计入。</p></details>
  </section>
</template>

<style scoped>
.usage { min-width: 0; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: clamp(14px, 2vw, 22px); background: var(--cf-surface); }
.usage-head, .filters, .trend-head, .ranking-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
h2, h3, p { margin: 0; }
h2 { font-size: 18px; }
h3 { font-size: 14px; }
p, .details, .method { color: var(--cf-text-secondary); font-size: 13px; overflow-wrap: anywhere; }
.usage-head p { margin-top: 4px; }
.filters, .trend-skill { --cf-picker-max-width: 210px; }
.usage-grid { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 18px; margin-top: 18px; }
.trend, .ranking, .details, .state { min-width: 0; padding: 14px; border: 1px solid var(--cf-border-soft); border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.state, .details { margin-top: 16px; }
.timezone, .ranking-head > span { color: var(--cf-text-secondary); font-size: 11px; font-weight: normal; }
.timezone { margin-inline-start: 4px; }
.trend-skill { min-width: 0; }
.trend-skill .cf-picker { margin-top: 6px; }
.totals { margin-top: 1px; }
.totals strong { color: var(--cf-text); font-size: 25px; font-variant-numeric: tabular-nums; }
.day-readout { display: grid; gap: 2px; min-inline-size: 108px; padding: 7px 10px; text-align: end; font-size: 12px; font-variant-numeric: tabular-nums; border-radius: var(--cf-radius-sm); background: var(--cf-accent-bg); }
.day-readout span { color: var(--cf-text-secondary); }
.day-readout strong { color: var(--cf-accent); }
.chart { display: grid; grid-template-columns: minmax(20px, auto) minmax(0, 1fr); column-gap: 8px; margin-top: 14px; }
.y-axis { display: flex; flex-direction: column; justify-content: space-between; align-items: end; font-variant-numeric: tabular-nums; }
.y-axis, .x-axis { font-size: 10px; color: var(--cf-text-secondary); }
.trend-plot { display: flex; height: 140px; border-block: 1px solid var(--cf-border-strong); }
.trend-plot.with-midline { background: linear-gradient(var(--cf-border-soft), var(--cf-border-soft)) center / 100% 1px no-repeat; }
.day { display: flex; flex: 1; min-width: 0; align-items: end; justify-content: center; padding: 0; border: 0; background: transparent; color: var(--cf-accent); cursor: pointer; }
.day span { display: block; width: min(68%, 34px); border-radius: 4px 4px 0 0; background: currentColor; opacity: .63; }
.day.is-zero span { opacity: .38; }
.day.is-active { background: var(--cf-accent-bg); }
.day.is-active span { opacity: 1; }
.day:focus-visible { outline-offset: -2px; z-index: 1; }
.x-axis { grid-column: 2; position: relative; height: 14px; margin-top: 5px; }
.x-axis span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
.rank { display: grid; gap: 2px; list-style: none; margin: 7px 0 0; padding: 0; }
.rank-entry { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start; gap: 4px 8px; width: 100%; padding: 6px; border: 0; border-radius: var(--cf-radius-sm); background: transparent; color: var(--cf-text); font: inherit; font-size: 13px; text-align: start; cursor: pointer; }
.rank-entry:hover, .rank-entry.is-chart-skill { background: var(--cf-accent-bg); }
.rank-index, .rank-text small { color: var(--cf-text-secondary); }
.rank-text { min-width: 0; overflow-wrap: anywhere; }
.rank-text small { display: block; }
.rank-value { font-variant-numeric: tabular-nums; white-space: nowrap; }
.rank-meter { grid-column: 2 / -1; height: 3px; background: var(--cf-border-strong); border-radius: 4px; }
.rank-meter span { display: block; height: 100%; border-radius: inherit; background: var(--cf-accent); }
.rank-pagination { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; color: var(--cf-text-secondary); font-size: 12px; }
.rank-pagination .cf-button { min-height: 30px; }
.details ul { margin-block-end: 0; }
.method { margin-top: 12px; }
.method summary { cursor: pointer; width: fit-content; }
.method p { margin-top: 6px; }
a { color: var(--cf-accent); }
@media (max-width: 760px) { .usage-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; } }
</style>
