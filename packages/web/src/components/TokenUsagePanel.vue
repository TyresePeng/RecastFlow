<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { TokenUsageReport } from '@recastflow/core'
import { getHealth, getTokenUsage, listProjects, type ProjectSummary } from '../lib/api'
import AppCombobox from './ui/AppCombobox.vue'
import AppSelect from './ui/AppSelect.vue'

const projects = ref<ProjectSummary[]>([])
const props = defineProps<{ project?: string; initialCli?: string }>()
const available = ref(false)
const checking = ref(true)
const connectionError = ref(false)
const range = ref('7')
const from = ref('')
const to = ref('')
const projectId = ref(props.project ?? '')
const cli = ref(props.initialCli === 'opencode' || props.initialCli === 'claude-code' ? props.initialCli : '')
watch(() => props.project, value => { projectId.value = value ?? '' })
watch(() => props.initialCli, value => { cli.value = value === 'opencode' || value === 'claude-code' ? value : '' })
const model = ref('')
const refresh = ref(0)
const report = ref<TokenUsageReport | null>(null)
const error = ref(false)
const models = ref<string[]>([])
const rangeOptions = [
  { value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }, { value: 'custom', label: '自定义日期' },
]
const cliOptions = [
  { value: '', label: '全部 CLI' }, { value: 'opencode', label: 'OpenCode' }, { value: 'claude-code', label: 'Claude Code' },
]
const projectOptions = computed(() => [
  { value: '', label: '全部项目' }, ...projects.value.map(project => ({ value: project.id, label: project.name ?? project.id })),
])
const modelOptions = computed(() => [
  { value: '', label: '全部模型' },
  ...(model.value && !models.value.includes(model.value) ? [{ value: model.value, label: model.value }] : []),
  ...models.value.map(value => ({ value, label: value })),
])
const selectedDate = ref('')
const hoveredDate = ref('')
const plot = ref<HTMLElement | null>(null)
const chartScroll = ref<HTMLElement | null>(null)
const revealExact = ref(false)
const rankPage = ref(1)
const rankPageSize = 5
const format = new Intl.NumberFormat('zh-CN')
const compactFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false })
const dayLength = 86_400_000
const seriesLabels = { total: '总 Token', input: '未缓存输入', output: '输出' } as const
const trendModes = [
  { id: 'total', label: '总量', series: ['total'] },
  { id: 'compare', label: '输入与输出', series: ['input', 'output'] },
  { id: 'output', label: '仅输出', series: ['output'] },
] as const
const trendMode = ref<(typeof trendModes)[number]['id']>('total')
const rankColumns = ['total', 'input', 'output'] as const

function compactCount(count: number): string {
  if (count < 1000) return format.format(count)
  // Promote values that would round to 1000 in the lower unit (999.95k → 1M).
  if (count >= 999_950_000) return `${compactFormat.format(count / 1e9)}B`
  if (count >= 999_950) return `${compactFormat.format(count / 1e6)}M`
  return `${compactFormat.format(count / 1000)}k`
}

function exactTokens(count: number): string {
  return `${format.format(count)} Token`
}

function displayCount(count: number): string {
  return revealExact.value ? format.format(count) : compactCount(count)
}

const dateError = computed(() => {
  if (range.value !== 'custom') return ''
  if (!from.value || !to.value) return '请选择开始和结束日期。'
  const span = Date.parse(to.value) - Date.parse(from.value)
  if (span < 0 || span >= 366 * dayLength) return '请选择最多 366 天的日期范围。'
  return ''
})
const filters = computed(() => ({
  projectId: projectId.value, cli: cli.value, model: model.value,
  ...(range.value === 'custom' ? { from: from.value, to: to.value } : { days: range.value }),
}))
const totals = computed(() => report.value?.totals)
function secondaryMetrics(t: TokenUsageReport['totals']) {
  return [
    { label: '缓存读取', count: t.cacheRead },
    { label: '缓存写入', count: t.cacheWrite },
    ...(t.reasoning === null ? [] : [{ label: '推理（已上报）', count: t.reasoning }]),
  ]
}
const days = computed(() => report.value?.daily ?? [])
const visibleSeries = computed(() => (trendModes.find(mode => mode.id === trendMode.value) ?? trendModes[0]).series)
const axis = computed(() => {
  const peak = Math.max(1, ...days.value.map(day => Math.max(...visibleSeries.value.map(key => day[key]))))
  const rawStep = Math.max(1, peak / 4)
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const factor = [1, 2, 5, 10].find(value => value * magnitude >= rawStep) ?? 10
  const step = factor * magnitude
  const sections = Math.ceil(peak / step)
  return { max: sections * step, ticks: Array.from({ length: sections + 1 }, (_, i) => (sections - i) * step) }
})
const chosenDay = computed(() => days.value.find(day => day.date === selectedDate.value)
  ?? days.value.filter(day => day.requests > 0).at(-1) ?? days.value.at(-1))
const activeDay = computed(() => days.value.find(day => day.date === hoveredDate.value) ?? chosenDay.value)
const dateLabels = computed(() => {
  const count = days.value.length
  const labels = Math.min(count, count > 7 ? 6 : 7)
  return Array.from({ length: labels }, (_, index) => {
    const day = labels === 1 ? 0 : Math.round(index * (count - 1) / (labels - 1))
    return { date: days.value[day]!.date, offset: (day + .5) / count * 100 }
  })
})
const rankPages = computed(() => Math.max(1, Math.ceil((report.value?.sessions.length ?? 0) / rankPageSize)))
const sessions = computed(() => report.value?.sessions.slice((rankPage.value - 1) * rankPageSize, rankPage.value * rankPageSize) ?? [])
const rankedModels = computed(() => (report.value?.modelTotals ?? []).slice(0, 8))

function selectDate(date: string): void {
  hoveredDate.value = ''
  selectedDate.value = date
}

function navigateDays(event: KeyboardEvent, index: number): void {
  const last = days.value.length - 1
  const next = event.key === 'ArrowLeft' ? Math.max(0, index - 1)
    : event.key === 'ArrowRight' ? Math.min(last, index + 1)
      : event.key === 'Home' ? 0 : event.key === 'End' ? last : null
  if (next === null) return
  event.preventDefault()
  selectDate(days.value[next]!.date)
  plot.value?.querySelectorAll('button')[next]?.focus()
}

watch(plot, (element) => {
  const scroller = chartScroll.value
  const point = element?.querySelector<HTMLElement>('button[tabindex="0"]')
  if (scroller && point && scroller.scrollWidth > scroller.clientWidth) {
    scroller.scrollLeft = point.offsetLeft + (point.offsetWidth - scroller.clientWidth) / 2
  }
}, { flush: 'post' })

let timer: ReturnType<typeof setInterval> | undefined
let disposed = false
async function connect(): Promise<void> {
  checking.value = true
  connectionError.value = false
  try {
    const health = await getHealth()
    if (disposed) return
    available.value = health.scope === 'global'
  } catch {
    if (!disposed) connectionError.value = true
  } finally {
    if (!disposed) checking.value = false
  }
  if (!available.value || disposed) return
  timer = setInterval(() => refresh.value++, 60_000)
  try {
    const list = await listProjects()
    if (!disposed) projects.value = list
  } catch { /* usage remains available for all projects */ }
}
onMounted(connect)
onUnmounted(() => { disposed = true; clearInterval(timer) })

watch([available, filters, refresh], async ([enabled, query], previous, onCleanup) => {
  if (!enabled) return
  if (query !== previous[1]) {
    report.value = null
    selectedDate.value = ''
    hoveredDate.value = ''
    rankPage.value = 1
  }
  error.value = false
  if (dateError.value) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  try {
    const data = await getTokenUsage(query, controller.signal)
    if (controller.signal.aborted) return
    report.value = data
    models.value = data.models
    rankPage.value = Math.min(rankPage.value, rankPages.value)
  } catch {
    if (!controller.signal.aborted) error.value = true
  }
})
</script>

<template>
  <section class="token-usage" aria-label="Token 消耗">
    <header class="token-head">
      <div><h2>Token 消耗</h2><p>按模型请求统计已记录的用量。</p></div>
      <div v-if="available" class="token-filters">
        <AppSelect v-model="range" :options="rangeOptions" aria-label="Token 统计时间" />
        <AppCombobox v-model="projectId" :options="projectOptions" label="Token 统计项目" search-placeholder="搜索项目…" />
        <AppSelect v-model="cli" :options="cliOptions" aria-label="Token 统计 CLI" />
        <AppCombobox v-model="model" :options="modelOptions" label="Token 统计模型" search-placeholder="搜索模型…" />
      </div>
    </header>
    <div v-if="range === 'custom'" class="token-filters">
      <label>开始日期 <input v-model="from" type="date" aria-label="Token 开始日期"></label>
      <label>结束日期 <input v-model="to" type="date" aria-label="Token 结束日期"></label>
      <span class="muted">UTC，含首尾日期</span>
    </div>
    <p v-if="checking" class="token-state" role="status">正在连接…</p>
    <p v-else-if="connectionError" class="token-state" role="status">暂时无法连接工作台。 <button class="cf-button" type="button" @click="connect">重试</button></p>
    <p v-else-if="!available" class="token-state">Token 统计在全局工作台中可用。使用 <code>recastflow ui --global</code> 打开。</p>
    <p v-else-if="dateError" class="token-state" role="status">{{ dateError }}</p>
    <p v-else-if="error" class="token-state" role="status">暂时无法加载 Token 统计。 <button class="cf-button" type="button" @click="refresh++">重试</button></p>
    <p v-else-if="report === null" class="token-state" role="status">正在加载…</p>
    <p v-else-if="!totals?.requests" class="token-state">此范围暂无已采集的用量。可以切换时间或筛选；也可先查看 <RouterLink to="/sessions">会话</RouterLink> 确认接入情况。</p>
    <template v-else>
      <section class="usage-summary" aria-label="用量概览">
        <div class="summary-heading">
          <h3>用量概览 <span class="muted">Token</span></h3>
          <button class="cf-button exact-toggle" type="button" :aria-pressed="revealExact" @click="revealExact = !revealExact">显示精确值</button>
        </div>
        <dl class="token-metrics">
          <div v-for="key in rankColumns" :key="key" :data-series="key">
            <dt>{{ seriesLabels[key] }}</dt>
            <dd :title="exactTokens(report.totals[key])">{{ displayCount(report.totals[key]) }}</dd>
          </div>
        </dl>
        <dl class="usage-extra">
          <div v-for="metric in secondaryMetrics(report.totals)" :key="metric.label">
            <dt>{{ metric.label }}</dt><dd :title="exactTokens(metric.count)">{{ displayCount(metric.count) }}</dd>
          </div>
          <div><dt>模型请求</dt><dd>{{ format.format(report.totals.requests) }} 次</dd></div>
        </dl>
      </section>
      <section class="token-box" aria-label="每日 Token 趋势">
        <header>
          <div><h3>每日趋势 <span class="muted">UTC</span></h3><p class="muted">{{ trendMode === 'compare' ? '同一刻度对比未缓存输入与输出' : trendMode === 'output' ? '独立刻度，方便查看输出波动' : '按已记录的总 Token 展示' }}</p></div>
          <div class="trend-modes" role="group" aria-label="趋势视图">
            <button v-for="mode in trendModes" :key="mode.id" type="button" :aria-label="`切换为${mode.label}`"
              :aria-pressed="trendMode === mode.id" @click="trendMode = mode.id">{{ mode.label }}</button>
          </div>
        </header>
        <ul class="chart-legend" aria-label="图例">
          <li v-for="key in visibleSeries" :key="key"><span :data-series="key" aria-hidden="true"></span>{{ seriesLabels[key] }}</li>
        </ul>
        <div v-if="days.length" class="chart" role="group" aria-label="每日用量，使用左右方向键切换日期">
          <div class="y-axis" aria-hidden="true">
            <span v-for="tick in axis.ticks" :key="tick">{{ compactCount(tick) }}</span>
          </div>
          <div ref="chartScroll" class="chart-scroll">
            <div class="chart-body" :style="{ minWidth: `${days.length * (days.length <= 7 ? 34 : days.length <= 31 ? 18 : 13)}px` }">
              <div ref="plot" class="token-chart" :style="{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }" @pointerleave="hoveredDate = ''">
                <div class="gridlines" aria-hidden="true"><span v-for="tick in axis.ticks" :key="tick"></span></div>
                <button v-for="(day, index) in days" :key="day.date" type="button" class="chart-day"
                  :class="{ 'is-active': day.date === activeDay?.date, 'is-empty': !day.requests }" :data-date="day.date"
                  :tabindex="day.date === chosenDay?.date ? 0 : -1" :aria-pressed="day.date === chosenDay?.date"
                  :aria-label="`${day.date}，${day.requests ? visibleSeries.map(key => `${seriesLabels[key]} ${exactTokens(day[key])}`).join('，') : '暂无记录'}`"
                  @focus="selectDate(day.date)" @click="selectDate(day.date)" @pointerenter="hoveredDate = day.date" @keydown="navigateDays($event, index)">
                  <span v-for="key in visibleSeries" :key="key" :data-series="key" aria-hidden="true"
                    :style="{ height: `${100 * day[key] / axis.max}%` }" />
                </button>
              </div>
              <div class="chart-dates" aria-hidden="true">
                <span v-for="point in dateLabels" :key="point.date" :style="{ left: `clamp(16px, ${point.offset}%, calc(100% - 16px))` }">{{ point.date.slice(5).replace('-', '/') }}</span>
              </div>
            </div>
          </div>
        </div>
        <div v-if="activeDay" class="readout" aria-live="polite">
          <div class="readout-heading"><time :datetime="activeDay.date">{{ activeDay.date }}</time><span>{{ activeDay.requests ? `${format.format(activeDay.requests)} 次模型请求` : '暂无记录' }}</span></div>
          <dl v-if="activeDay.requests">
            <div v-for="key in rankColumns" :key="key" :data-series="key">
              <dt>{{ seriesLabels[key] }}</dt><dd :title="exactTokens(activeDay[key])">{{ displayCount(activeDay[key]) }}</dd>
            </div>
            <div v-for="metric in secondaryMetrics(activeDay)" :key="metric.label">
              <dt>{{ metric.label }}</dt><dd :title="exactTokens(metric.count)">{{ displayCount(metric.count) }}</dd>
            </div>
          </dl>
        </div>
      </section>
      <section v-if="rankedModels.length" class="token-box" aria-label="已使用模型">
        <header><h3>已使用模型</h3><span class="muted">按已记录的 Token 排序 · 最多 8 个</span></header>
        <div class="rank-scroll"><table class="rank-table">
          <thead><tr><th scope="col">模型</th><th scope="col">请求</th><th scope="col">总 Token</th></tr></thead>
          <tbody><tr v-for="row in rankedModels" :key="row.model ?? undefined">
            <td><button v-if="row.model" type="button" class="cf-button" :aria-pressed="model === row.model" @click="model = model === row.model ? '' : row.model">{{ row.model }}</button><span v-else>模型未采集</span></td>
            <td>{{ format.format(row.requests) }}</td><td :title="exactTokens(row.total)">{{ displayCount(row.total) }}</td>
          </tr></tbody>
        </table></div>
      </section>
      <section class="token-box" aria-label="会话用量排行">
        <header><h3>会话用量排行</h3><span class="muted">按总 Token 排序 · 前 {{ report.sessions.length }} 个</span></header>
        <div class="rank-scroll" tabindex="0" role="region" aria-label="会话用量排行表格">
          <table class="token-rank">
            <thead><tr><th scope="col">会话</th><th v-for="key in rankColumns" :key="key" scope="col" :data-series="key">{{ seriesLabels[key] }}</th></tr></thead>
            <tbody>
              <tr v-for="(session, index) in sessions" :key="`${session.projectId}:${session.id}`">
                <th scope="row">
                  <div class="rank-identity">
                    <span class="rank-number">{{ (rankPage - 1) * rankPageSize + index + 1 }}</span>
                    <RouterLink :to="{ path: `/sessions/${encodeURIComponent(session.id)}`, query: { projectId: session.projectId, ...(projectId ? { project: projectId } : {}) } }">
                      <strong :title="session.projectName">{{ session.projectName }}</strong><span class="muted" :title="session.id">{{ session.id }} · {{ session.cli ?? '未知 CLI' }}</span>
                    </RouterLink>
                  </div>
                </th>
                <td v-for="key in rankColumns" :key="key" :data-series="key" :title="exactTokens(session[key])">{{ displayCount(session[key]) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <nav v-if="rankPages > 1" class="token-pager" aria-label="Token 会话排行分页">
          <button class="cf-button" type="button" :disabled="rankPage === 1" @click="rankPage--">上一页</button>
          <span aria-live="polite">{{ rankPage }} / {{ rankPages }}</span>
          <button class="cf-button" type="button" :disabled="rankPage === rankPages" @click="rankPage++">下一页</button>
        </nav>
      </section>
    </template>
    <details v-if="available" class="token-method">
      <summary>统计口径与采集</summary>
      <p>按用量发生的 UTC 日期统计。总量优先采用 CLI 上报的总数，未缓存输入与输出之和可能小于总量。只统计采集启用后收到的用量。OpenCode 通过全局插件上报，Claude Code 需要配置本地 OpenTelemetry。</p>
    </details>
  </section>
</template>

<style scoped>
[data-series='total'] { --series-ink: var(--cf-accent); --series-bg: var(--cf-accent-bg); }
[data-series='input'] { --series-ink: var(--cf-tool-file); --series-bg: var(--cf-tool-file-bg); }
[data-series='output'] { --series-ink: var(--cf-tool-shell); --series-bg: var(--cf-tool-shell-bg); }
.token-usage { display: grid; min-width: 0; gap: 18px; padding: clamp(12px, 2vw, 24px); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); }
.token-head, .token-box header, .summary-heading, .readout-heading, .token-pager { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
.token-usage h2, .token-usage h3, .token-head p, .token-box header p { margin: 0; }
.token-usage h2 { font-size: 19px; }
.token-usage h3 { font-size: 15px; }
.token-head p, .muted, .token-state, .token-method { color: var(--cf-text-secondary); font-size: 12px; }
.token-head p, .token-box header p { margin-top: 4px; }
.token-state { margin: 0; }
.token-filters { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.token-filters label { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; font-size: 12px; }
.token-filters { --cf-picker-max-width: 212px; }
.token-filters input { min-height: 36px; box-sizing: border-box; max-width: min(100%, 212px); padding: 4px 7px; background: var(--cf-surface); color: var(--cf-text); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); font: inherit; font-size: 13px; }
.exact-toggle { min-height: 32px; padding: 4px 9px; font-size: 12px; }
.exact-toggle[aria-pressed='true'] { color: var(--cf-accent); border-color: var(--cf-accent); background: var(--cf-accent-bg); }
.token-metrics { margin: 10px 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.token-metrics > div, .token-box { min-width: 0; padding: clamp(9px, 1.5vw, 18px); border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); }
.token-metrics > div { border-block-start: 3px solid var(--series-ink); background: var(--series-bg); }
.token-metrics dt, .usage-extra dt, .readout dt { color: var(--cf-text-secondary); font-size: 12px; }
.token-metrics dd { margin: 4px 0 0; color: var(--series-ink); font-size: clamp(19px, 3vw, 34px); font-weight: 700; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.usage-extra { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 124px), 1fr)); gap: 8px 16px; margin: 0; padding: 10px 12px; border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.usage-extra dd, .readout dd { margin: 3px 0 0; font-size: 14px; font-weight: 650; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.trend-modes { display: inline-flex; flex-wrap: wrap; gap: 3px; padding: 3px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.trend-modes button { min-height: 32px; padding: 4px 8px; border: 1px solid transparent; border-radius: var(--cf-radius-sm); background: transparent; color: var(--cf-text-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.trend-modes button[aria-pressed='true'] { border-color: var(--cf-border-strong); background: var(--cf-surface); color: var(--cf-accent); font-weight: 700; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 12px 0 0; padding: 0; list-style: none; color: var(--cf-text-secondary); font-size: 12px; }
.chart-legend li { display: flex; align-items: center; gap: 5px; }
.chart-legend span { width: 8px; height: 8px; border-radius: 2px; background: var(--series-ink); }
.chart { --plot-height: clamp(126px, 18vw, 188px); display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: start; gap: 9px; margin-top: 12px; }
.y-axis { display: flex; justify-content: space-between; align-items: end; flex-direction: column; height: var(--plot-height); margin: 0; padding-top: 5px; box-sizing: content-box; line-height: 10px; }
.y-axis, .chart-dates { font-size: 10px; color: var(--cf-text-secondary); font-variant-numeric: tabular-nums; }
.chart-scroll { min-width: 0; overflow-x: auto; padding-top: 10px; }
.token-chart { position: relative; display: grid; height: var(--plot-height); isolation: isolate; }
.gridlines { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: space-between; pointer-events: none; }
.gridlines span { height: 1px; background: var(--cf-border-soft); }
.chart-day { position: relative; display: flex; align-items: end; justify-content: center; gap: min(3px, 6%); min-width: 0; padding: 0; border: 0; background: transparent; cursor: pointer; }
.chart-day.is-active { background: var(--cf-accent-bg); box-shadow: inset 0 -2px var(--cf-accent); }
.chart-day:focus-visible { outline-offset: -2px; }
.chart-day span { width: min(35%, 28px); border-radius: 3px 3px 0 0; background: var(--series-ink); opacity: .82; }
.chart-day span:only-child { width: min(60%, 48px); }
.chart-day.is-active span { opacity: 1; }
.chart-day.is-empty::after { position: absolute; left: calc(50% - 2px); bottom: 3px; width: 4px; height: 2px; border-radius: 1px; background: var(--cf-border-strong); content: ''; }
.chart-dates { position: relative; height: 24px; }
.chart-dates span { position: absolute; top: 5px; transform: translateX(-50%); white-space: nowrap; }
.readout { min-height: 96px; margin-top: 10px; padding: 10px 12px; border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.readout-heading { font-size: 12px; color: var(--cf-text-secondary); }
.readout-heading time { color: var(--cf-text); font-weight: 700; }
.readout dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 98px), 1fr)); gap: 6px 12px; margin: 8px 0 0; }
.readout dd, .token-rank [data-series] { color: var(--series-ink, var(--cf-text)); }
.rank-scroll { margin-top: 10px; overflow-x: auto; }
.token-rank { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
.token-rank th, .token-rank td { padding: 8px 6px; border-bottom: 1px solid var(--cf-border-soft); text-align: end; white-space: nowrap; }
.token-rank th:first-child { text-align: start; }
.token-rank thead { background: var(--cf-surface-muted); }
.token-rank thead th { font-size: 11px; }
.token-rank td { font-weight: 650; }
.rank-identity { display: flex; align-items: center; gap: 6px; }
.rank-number { min-width: 18px; text-align: center; font-size: 11px; color: var(--cf-text-secondary); }
.token-rank a { display: grid; min-width: 0; gap: 2px; color: var(--cf-accent); font-weight: normal; }
.token-rank a > * { max-width: min(41vw, 300px); overflow: hidden; text-overflow: ellipsis; }
.token-pager { margin-top: 10px; }
.token-method summary { cursor: pointer; }
.token-method p { margin-bottom: 0; }
@media (max-width: 520px) {
  .token-usage { gap: 12px; }
  .token-rank a > * { max-width: clamp(72px, 23vw, 120px); }
  .token-rank th, .token-rank td { padding-inline: 4px; }
}
</style>
