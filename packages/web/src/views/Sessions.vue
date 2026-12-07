<script setup lang="ts">
/**
 * 运行视图（/sessions 与 /sessions/:id 深链）：会话列表 + SSE 实时详情。
 *
 * 数据流：GET /api/sessions 列表（server 已按 startedAt 降序，client 侧
 * 防御性再排一次）+ SSE 全局列表流（useSessionsList 订阅
 * /api/sessions/stream——连接即推全量快照，任何会话变更重推，新会话自动
 * 出现无需手动刷新；断流保留已拉数据并显示非实时徽标，EventSource 原生
 * 自动重连）→ 组合过滤（pipeline / CLI / 派生状态 / 时间窗 / 关键字，见
 * matchingSessions）→ 点开 session：router.push /sessions/:id——**选中
 * 会话以路由参数为唯一事实源**，详情可深链直达（/sessions/:id 与列表
 * 共用本组件，路由参数驱动 selectedId computed）；打开后
 * getPipeline(session.pipeline) → loadPipeline → yamlToGraph → VueFlow
 * 查看运行拓扑（可移动节点位置，节点复用 FlowNode，状态色来自
 * run.nodeStates[id] ?? 'pending'——pending 灰 / running 蓝脉冲 /
 * done 绿 / blocked 橙 / failed 红，spec §5.5）；SSE 经 useSessionStream
 * 订阅 /api/sessions/:id/stream，首帧即全量快照（含 events 时间线），
 * 后续帧驱动状态与时间线实时追加。时间线默认只渲染最近 200 条（客户端
 * 截断 + 「显示全部」），自动跟随开关在长会话下把视口钉在最新事件。
 *
 * 降级策略：pipeline 缺失（404）或 DSL 失效（loadPipeline 失败）时不出
 * DSL 画布，banner 说明原因，右侧事件时间线仍可用（数据来自 SSE 快照，不依
 * 赖 DSL）。**观察会话例外**（Plan 6 Task 6）：pipeline === ''（observe 模式
 * 或 hook 无归属）且推断不命中时，时间线-only 降级升级为「观察流画布 +
 * 时间线」并存——画布从事件流自动生长节点链（main 主对话 + node_start 首现
 * 序，observe.ts 纯函数），节点点击联动时间线过滤。列表/详情的错误经
 * describeError 归一展示。
 *
 * hook 来源会话的归属推断：hook 事件（v1）只含 {ts,event,node}，无
 * pipeline/cli——session.pipeline 为空时，等 SSE 首帧的 nodeStates 就绪，
 * 用「节点名 ⊆ 某 pipeline 的节点集」做唯一命中反推（0/多候选时交由
 * 观察流画布兜底）；命中后画布照常渲染并显示推断提示。归属归因本体是
 * v2 的 recastflow hook 命令（见插件源码注释）。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { CliId, NodeState, SessionEvent } from '@tyrese_guo_peng/recastflow-core'
import { CLI_IDS, addTokenUsage, captureToPipeline, emptyTokenTotals, ID_PATTERN, loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { NodeMouseEvent } from '@vue-flow/core'
import { ApiError, createPipeline, getPipeline, listPipelines, type SessionSummary } from '../lib/api'
import { listStatus } from '../lib/status'
import { yamlToGraph, type GraphData } from '../lib/graph'
import { collectTouchedFiles, currentActivity, eventLabel, eventMeta, eventTitle, observeToGraph, timelineRows, toolEventKind } from '../lib/observe'
import { useSessionStream } from '../composables/useSessionStream'
import { useSessionsList } from '../composables/useSessionsList'
import { useToast } from '../composables/useToast'
import { useClock } from '../composables/useClock'
import SessionGraph from '../components/SessionGraph.vue'
import TokenUsagePanel from '../components/TokenUsagePanel.vue'
import StatusBadge from '../components/ui/StatusBadge.vue'

// —— 列表（REST 首拉 + 全局流快照驱动，见 useSessionsList）——
const { sessions, live, error } = useSessionsList()
const now = useClock()
const router = useRouter()
const route = useRoute()
const { toast } = useToast()
const loadError = computed<string | null>(() =>
  error.value === null ? null : describeError(error.value, '加载会话失败'),
)

// —— 组合过滤：pipeline / CLI / 派生状态 / 时间窗 / 关键字 ——
const filterPipeline = ref('')
const filterCli = ref('')
const filterStatus = ref('')
const filterWindow = ref('')
const filterKeyword = ref('')

/** 时间窗档位 → 毫秒（'' = 全部）。 */
const WINDOW_MS: Record<string, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 }

/** 状态档位文案（listStatus 三态近似，精确五态属详情页派生职责）。 */
const STATUS_OPTIONS = [
  { value: 'running', label: '运行中' },
  { value: 'blocked', label: '阻塞' },
  { value: 'failed', label: '失败' },
  { value: 'done', label: '已完成' },
  { value: 'unknown', label: '未知' },
] as const

const filters = { pipeline: filterPipeline, cli: filterCli, status: filterStatus, window: filterWindow, q: filterKeyword }
const filterKeys = Object.keys(filters) as (keyof typeof filters)[]
const filterQuery = computed(() => Object.fromEntries(filterKeys.flatMap(key => filters[key].value !== '' ? [[key, filters[key].value]] : [])))
function readFilter(key: keyof typeof filters): string {
  const value = route.query[key]
  if (typeof value !== 'string') return ''
  if (key === 'cli' && value !== 'unknown' && !CLI_IDS.some(id => id === value)) return ''
  if (key === 'status' && !STATUS_OPTIONS.some(opt => opt.value === value)) return ''
  if (key === 'window' && value !== 'today' && !Object.hasOwn(WINDOW_MS, value)) return ''
  return value
}
watch(() => route.query, () => {
  for (const key of filterKeys) filters[key].value = readFilter(key)
}, { immediate: true })
watch(filterQuery, () => {
  if (!route.path.startsWith('/sessions') || filterKeys.every(key => filters[key].value === readFilter(key))) return
  const query = { ...route.query }
  for (const key of filterKeys) delete query[key]
  void router.replace({ path: route.path, query: { ...query, ...filterQuery.value } })
})
function clearFilters(): void {
  for (const key of filterKeys) filters[key].value = ''
}

/** 选中会话以路由参数为唯一事实源：列表点行 push /sessions/:id，详情可
 * 深链直达（/sessions/:id 与列表共用本组件）。 */
const selectedId = computed<string | null>(() =>
  typeof route.params.id === 'string' && route.params.id !== '' ? route.params.id : null,
)
const tokenTab = computed(() => selectedId.value === null && route.query.tab === 'tokens')

/** 未选会话时 composable 不建立连接；run 由 SSE 全量快照驱动。 */
const selectedProject = computed(() => typeof route.query.projectId === 'string' ? route.query.projectId : undefined)
const { run, connected, recentEvents } = useSessionStream(selectedId, undefined, selectedProject)

// —— 详情只读画布 ——
const graph = ref<GraphData | null>(null)
const graphOpen = ref(false)
const canvasKey = computed(() => JSON.stringify([selectedProject.value, selectedId.value]))
/** 画布降级原因（有归属会话的 pipeline 缺失 / DSL 失效）：非 null 时该
 * 会话仅时间线可用。观察会话（pipeline === ''）不再走 banner——由
 * observedGraph 兜底为观察流画布。 */
const degraded = ref<string | null>(null)
/** hook 事件不带 pipeline 归属（v1 已知缺口），画布由节点名反推时的命中结果。 */
const inferredPipeline = ref<string | null>(null)
/** 本次选中会话是否已尝试过画布加载/推断（防 watcher 重复触发）。 */
let graphAttempted = false

/** 未知的错误 → 展示文本（ApiError status 0 = 断网）；action 传完整的失败
 * 短语（由调用方处理中英混排空格），server 透传的 message 保留原文。 */
function describeError(e: unknown, action: string): string {
  if (e instanceof ApiError) {
    return e.status === 0
      ? '网络错误：无法连接 recastflow server'
      : `${action} (${e.status})：${e.message}`
  }
  return e instanceof Error ? e.message : '未知错误'
}

/** startedAt 倒序（server 已降序，这里防御性重排；null 沉底）+ 组合过滤。 */
const matchingSessions = computed(() => {
  const keyword = filterKeyword.value.trim().toLowerCase()
  const windowMs = WINDOW_MS[filterWindow.value]
  const minTs = filterWindow.value === 'today' ? new Date(now.value).setHours(0, 0, 0, 0)
    : windowMs === undefined ? null : now.value - windowMs
  const tomorrow = new Date(now.value)
  tomorrow.setHours(24, 0, 0, 0)
  return sessions.value
    .filter(s => filterPipeline.value === '' || s.pipeline === filterPipeline.value)
    .filter(s => filterCli.value === '' || (s.cli ?? 'unknown') === filterCli.value)
    .filter(s => filterStatus.value === '' || listStatus(s) === filterStatus.value)
    .filter(s => minTs === null || (s.startedAt !== null && s.startedAt >= minTs))
    .filter(s => filterWindow.value !== 'today' || (s.startedAt !== null && s.startedAt < tomorrow.getTime()))
    .filter(s =>
      keyword === '' ||
      s.id.toLowerCase().includes(keyword) ||
      s.pipeline.toLowerCase().includes(keyword) ||
      (s.projectName?.toLowerCase().includes(keyword) ?? false),
    )
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
})

function sessionKey(s: SessionSummary, id = s.id): string {
  return JSON.stringify([s.projectId ?? '', id])
}

const sessionGroups = computed(() => {
  const byKey = new Map(sessions.value.map(s => [sessionKey(s), s]))
  const matching = new Set(matchingSessions.value.map(s => sessionKey(s)))
  const groups = new Map<string, { main: SessionSummary; children: SessionSummary[] }>()
  for (const s of matchingSessions.value) {
    let main = s
    const visited = new Set([sessionKey(s)])
    while (main.parentId !== undefined) {
      const key = sessionKey(main, main.parentId)
      const parent = byKey.get(key)
      if (parent === undefined) break
      if (visited.has(key)) { main = s; break }
      visited.add(key)
      main = parent
    }
    const key = sessionKey(main)
    if (filterWindow.value === 'today' && (main.parentId !== undefined || !matching.has(key))) continue
    const group = groups.get(key) ?? { main, children: [] }
    if (main !== s) group.children.push(s)
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => (b.main.startedAt ?? 0) - (a.main.startedAt ?? 0))
})
const expandedGroups = ref(new Set<string>())
function toggleChildren(s: SessionSummary): void {
  const key = sessionKey(s)
  if (!expandedGroups.value.delete(key)) expandedGroups.value.add(key)
}

const pageSizes = [10, 20, 50, 100]
const pageSize = ref(10)
const page = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil(sessionGroups.value.length / pageSize.value)))
const pagedSessions = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return sessionGroups.value.slice(start, start + pageSize.value)
})
watch([filterQuery, pageSize], () => { page.value = 1 })
watch(totalPages, count => { page.value = Math.min(page.value, count) })

/** pipeline 下拉选项：列表去重（保持首次出现顺序）。 */
const pipelineOptions = computed<string[]>(() => [...new Set(sessions.value.map(s => s.pipeline))])

/** 节点状态计数（列表摘要只报 done/running/failed，blocked > 0 时附加）。 */
function countStates(states: Record<string, NodeState>): Record<NodeState, number> {
  const counts: Record<NodeState, number> = { pending: 0, running: 0, done: 0, blocked: 0, failed: 0 }
  for (const s of Object.values(states)) counts[s]++
  return counts
}

/** 列表行摘要：x 完成 / y 运行中 / z 失败（+ 阻塞 仅在非零时显示）。 */
function summaryText(states: Record<string, NodeState>): string {
  const c = countStates(states)
  const base = `${c.done} 完成 / ${c.running} 运行中 / ${c.failed} 失败`
  return c.blocked > 0 ? `${base} / ${c.blocked} 阻塞` : base
}

/** 本地时间字符串（列表 startedAt）。 */
function formatDateTime(ts: number | null): string {
  return ts === null ? '-' : new Date(ts).toLocaleString()
}

/** 事件时间戳 → 本地 HH:mm:ss。 */
function formatTs(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 详情头部实时状态摘要（五态全列）。 */
const detailSummary = computed(() => {
  const r = run.value
  if (r === null) return null
  const c = countStates(r.nodeStates)
  return `${c.done} 完成 / ${c.running} 运行中 / ${c.blocked} 阻塞 / ${c.failed} 失败 / ${c.pending} 待跑`
})

// —— 详情工具：复制会话 ID / 导出 JSONL / 自动跟随 ——

/** 剪贴板兜底：clipboard API 不可用（非安全上下文/jsdom）时走临时
 * textarea + execCommand；全部失败 → toast 报错而非静默。 */
async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 落入 execCommand 兜底
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  const ok = document.execCommand('copy')
  area.remove()
  return ok
}

/** 复制会话 ID：成功 toast 确认（深链可直接粘贴分享）。 */
async function copySessionId(): Promise<void> {
  const id = selectedId.value
  if (id === null) return
  const ok = await copyText(id)
  if (ok) toast(`已复制会话 ID：${id}`, 'success')
  else toast('复制失败——请手动选择会话 ID', 'error')
}

/** 导出当前会话事件为 JSONL（每行一条原始事件，隐私边界同界面展示）。 */
function exportJsonl(): void {
  const r = run.value
  if (r === null || r.events.length === 0) return
  const text = r.events.map(e => JSON.stringify(e)).join('\n') + '\n'
  const blob = new Blob([text], { type: 'application/x-ndjson' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `session-${r.id}.jsonl`
  a.click()
  URL.revokeObjectURL(url)
  toast(`已导出 ${r.events.length} 条事件`, 'success')
}

/**
 * 自动跟随：新事件到达时把时间线视口钉在最后一行。默认开启；用户手动
 * 上滚查看历史时可关闭（"显示全部"展开不受此影响）。
 */
const autoFollow = ref(true)
const timelineEl = ref<HTMLElement | null>(null)

watch(
  () => run.value?.events.length ?? 0,
  async (len, prev) => {
    if (!autoFollow.value || len <= prev) return
    await nextTick()
    const last = timelineEl.value?.querySelector<HTMLElement>('[data-testid="timeline-row"]:last-of-type')
    // jsdom 等环境未实现 scrollIntoView：能力探测，缺失时静默跳过
    if (last !== null && last !== undefined && typeof last.scrollIntoView === 'function') {
      last.scrollIntoView({ block: 'nearest' })
    }
  },
)

// —— 时间线展开（点击行切换原始 JSON）——
const expanded = ref<Set<number>>(new Set())

/** 观察流画布选中的节点（时间线过滤器）；null = 未过滤。 */
const selectedNode = ref<string | null>(null)

function toggleEvent(index: number): void {
  const next = new Set(expanded.value)
  if (!next.delete(index)) next.add(index)
  expanded.value = next
}

// —— 时间线截断（客户端伪虚拟化）：服务端快照全量下发，截断纯展示层——
// 超长会话（数千事件）的 DOM 行数是详情页的主要渲染开销，默认只渲染最近
// TIMELINE_LIMIT 条。「显示全部」是本视图的一次性展开状态：**不随 SSE
// 数据刷新重置**（展开后新事件仍全量追加渲染）；仅切换会话（openSession
// 重置）或整页刷新后回到默认 200——刷新后回到 200 是可接受行为。
const TIMELINE_LIMIT = 200
const showAllEvents = ref(false)

/**
 * 时间线的节点过滤（观察流画布节点点击联动）：node_* / gate_* 事件按
 * node 字段精确匹配；tool_start/tool_done 无 subagent 归属（hooks v2 的
 * tool 事件不区分来自主对话还是子代理会话，Plan 6 已知边界）→ 全部归属
 * 主对话 main；session_start 无节点归属，过滤态下隐藏。
 */
function matchesNodeFilter(e: SessionEvent): boolean {
  const node = selectedNode.value
  if (node === null) return true
  if ('node' in e) return e.node === node
  if (e.event === 'tool_start' || e.event === 'tool_done') return node === 'main'
  return false
}

/** 过滤后的行 = 事件 + 未过滤数组的绝对索引：索引随行携带，截断窗口取
 * 末尾（最新）LIMIT 条——绝对索引用作列表 key 与展开标记，窗口随 SSE
 * 追加滑动时已展开的原始 JSON 不错位；过滤切换时索引同样不重排。 */
const sessionRows = computed(() => timelineRows(run.value?.events ?? []))
const tokenFormat = new Intl.NumberFormat('zh-CN')
const sessionTokens = computed(() => {
  const totals = emptyTokenTotals()
  const seen = new Set<string>()
  for (const event of run.value?.events ?? []) {
    if (event.event !== 'token_usage' || seen.has(event.usageId)) continue
    seen.add(event.usageId)
    addTokenUsage(totals, event)
  }
  return totals
})
const projectRoot = computed(() => sessions.value.find(session => session.id === selectedId.value &&
  (selectedProject.value === undefined || session.projectId === selectedProject.value))?.projectRoot)
const filteredEvents = computed(() => sessionRows.value.filter(({ e }) => matchesNodeFilter(e)))

/** 截断态：未展开且（过滤后）事件总数超出上限——决定提示行渲染。 */
const timelineTruncated = computed(
  () => !showAllEvents.value && filteredEvents.value.length > TIMELINE_LIMIT,
)

const visibleEvents = computed(() => {
  const rows = filteredEvents.value
  const start =
    showAllEvents.value || rows.length <= TIMELINE_LIMIT ? 0 : rows.length - TIMELINE_LIMIT
  return rows.slice(start).map(row => {
    const result = row.finished ?? (row.e.event === 'tool_done' ? row.e : undefined)
    const end = row.finished?.events[0]?.ts
    const duration = end !== undefined && end >= row.e.ts ? end - row.e.ts : undefined
    const label = result?.status === 'failed' ? '失败'
      : result?.status === 'completed' ? '已完成'
      : row.finished ? '已结束'
      : row.e.event === 'session_end' && row.e.status !== 'failed' && run.value?.cli === 'opencode' ? '本轮结束'
      : eventLabel(row.e)
    const title = row.e.event === 'tool_start' ? row.e.description ?? result?.description ?? eventTitle(row.e) : eventTitle(row.e)
    const meta = eventMeta(row.e, projectRoot.value, Boolean(result?.description))
    return { ...row, title, label, duration, exitCode: result?.exitCode,
      meta }
  })
})

function formatCallDuration(ms: number): string {
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
}

/** 加载指定 pipeline 的 DSL 构建只读画布（响应带令牌判序，迟到旧响应整包丢弃）。 */
async function loadGraph(pipelineName: string, id: string): Promise<void> {
  try {
    const detail = await getPipeline(pipelineName)
    if (selectedId.value !== id) return
    const loaded = loadPipeline(detail.yaml)
    if (loaded.ok) {
      graph.value = yamlToGraph(loaded.pipeline)
    } else {
      degraded.value = loaded.error
    }
  } catch (e) {
    if (selectedId.value !== id) return
    degraded.value = describeError(e, '加载 pipeline 失败')
  }
}

/**
 * 节点名反推 pipeline：hook 事件只写 {ts,event,node}（归属归因是 v2 的
 * recastflow hook 命令），pipeline 为空时扫描全部合法 pipeline，找出
 * 节点 id 覆盖所有已观察节点名的候选——**唯一命中才采用**（0 个或多个
 * 候选都交由观察流画布兜底）。pipeline 列表按选中会话拉取并缓存。
 */
async function inferPipelineName(nodeNames: string[], id: string): Promise<string | null> {
  try {
    const summaries = await listPipelines()
    if (selectedId.value !== id) return null
    const candidates: string[] = []
    for (const s of summaries) {
      if (!s.valid) continue
      const detail = await getPipeline(s.file.replace(/\.cf\.yaml$/, ''))
      if (selectedId.value !== id) return null
      const loaded = loadPipeline(detail.yaml)
      if (loaded.ok && nodeNames.every(n => loaded.pipeline.nodes.some(nd => nd.id === n))) {
        candidates.push(s.name)
      }
    }
    return candidates.length === 1 ? candidates[0] : null
  } catch {
    return null
  }
}

/**
 * 打开详情 = push 详情路由（深链契约）：/sessions/:id 与列表共用本组件，
 * 路由参数驱动 selectedId；状态复位与画布加载由下方 watcher 链承接。
 */
function sessionLocation(s: SessionSummary) {
  const path = `/sessions/${encodeURIComponent(s.id)}`
  const query = { ...filterQuery.value, ...(s.projectId === undefined ? {} : { projectId: s.projectId }) }
  return Object.keys(query).length === 0 ? path : { path, query }
}
function openSession(s: SessionSummary): void {
  void router.push(sessionLocation(s))
}

/**
 * 详情打开/切换时的视图状态复位（原 openSession 内联逻辑搬入 watcher）：
 * 时间线展开/过滤、画布与降级、固化面板全部随路由参数重置；pipeline 归属
 * 明确时立即尝试加载画布。
 */
watch([selectedId, selectedProject], ([id]) => {
  expanded.value = new Set()
  // 时间线截断回到默认：展开状态是单会话视图状态，不跨会话延续
  showAllEvents.value = false
  selectedNode.value = null
  graph.value = null
  degraded.value = null
  inferredPipeline.value = null
  // 固化面板是单会话视图状态：切会话必须收起并清错误（草稿名建议随新会话重算）。
  // capturing 同属面板单飞门禁：confirm 在途切会话时由本 watcher 复位，
  // 迟到的 confirm 分支靠 confirmCapture 的会话令牌守卫整包丢弃
  captureOpen.value = false
  captureError.value = null
  captureWarnings.value = []
  capturing.value = false
  graphAttempted = false
  if (id !== null) tryOpenGraph(id)
})

/**
 * 尝试为选中会话加载 DSL 画布：列表里能找到 summary 且 pipeline 归属明确
 * → 直接加载；观察会话（pipeline === ''）不动 graphAttempted——留给 run
 * watcher 的 SSE 首帧节点名反推（反推失败由观察流画布兜底）。
 */
function tryOpenGraph(id: string): void {
  const summary = sessions.value.find(s => s.id === id)
  if (summary === undefined || summary.pipeline === '') return
  graphAttempted = true
  void loadGraph(summary.pipeline, id)
}

/**
 * 深链直达（/sessions/:id 先于列表数据挂载）：列表首次落地时补一次画布
 * 加载尝试——tryOpenGraph 在 summary 尚未就绪时会空手而归，这里在列表
 * 填充后再试（graphAttempted 门禁保证只补一次）。
 */
watch(sessions, (list) => {
  const id = selectedId.value
  if (id === null || graphAttempted) return
  if (!list.some(s => s.id === id)) return
  tryOpenGraph(id)
})

/** SSE 首帧到达且会话无归属 → 节点名反推一次（唯一命中才 DSL 画布）；
 * 反推失败不再置降级 banner——观察流画布兜底（observedGraph computed）。 */
watch(run, async (r) => {
  if (r === null || graphAttempted) return
  if (r.id !== selectedId.value) return
  const nodeNames = Object.keys(r.nodeStates)
  if (nodeNames.length === 0) return
  graphAttempted = true
  const inferred = await inferPipelineName(nodeNames, r.id)
  if (selectedId.value !== r.id) return
  if (inferred === null) return
  inferredPipeline.value = inferred
  await loadGraph(inferred, r.id)
})

// —— 观察流画布（pipeline === '' 且未命中推断 DSL 图时的兜底视图）——

/**
 * 观察会话（run.pipeline === ''，observe 模式或 hook 无归属）的兜底画布：
 * 从事件流自动生长节点链（main + node_start 首现序，observe.ts 纯函数）。
 * 推断命中 → graph 非 null → DSL 画布优先（观察流让位）；有归属会话
 * （pipeline !== ''）即使 DSL 降级也不渲染观察流——那是"该画的图挂了"，
 * 不是"无图可画"。
 */
const observedGraph = computed<GraphData | null>(() => {
  const r = run.value
  if (r === null || r.pipeline !== '' || graph.value !== null) return null
  return observeToGraph(r.events)
})

// 观察流命中时清除推断阶段的遗留 degraded：推断命中 → loadGraph 失败（如
// 两次读取间 pipeline 被删改）会留下死 banner 状态，而观察流兜底本身优于
// banner——优先级为「观察流 > 降级提示」，不让过期错误残留到 UI
watch(observedGraph, (g) => {
  if (g !== null) degraded.value = null
})

// —— 固化为流程（Plan 6 Task 7）：观察会话 → pipeline 草稿 → 画布 ——

/**
 * 固化入口只挂在观察流画布在场时（observedGraph 非 null = 无归属会话且未
 * 命中推断 DSL 图）：有归属/推断命中的会话本来就有 pipeline，不存在"固化"
 * 的对象；有归属但 DSL 降级的会话是"该画的图挂了"，不是"无图可画"，同样
 * 不提供入口。
 */
const captureOpen = ref(false)
const captureName = ref('')
const capturing = ref(false)
const captureError = ref<string | null>(null)
/**
 * captureToPipeline 的 warnings（sanitize/去重提示）：只取决于事件流、与
 * 最终名称无关，开面板时计算一次即可，确认阶段按最终名称重新生成 yaml。
 */
const captureWarnings = ref<string[]>([])

/**
 * 建议名：`observed-` + 会话 id 归一后的前 8 个合法字符。前缀保证小写字母
 * 开头（ID_PATTERN 要求），尾部经 lowercase → 非法字符映射 '-' → 折叠 →
 * 去首尾 '-' 后恒合法——sanitize 规则与 core capture 的节点 id 转换同一套
 * 纪律（session id 允许大写与 '_'，直接拼接会产出非法 DSL name）。
 */
function suggestedName(id: string): string {
  const base = id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 8)
  return `observed-${base}`
}

/** 名称即时校验提示：非空且不过 ID_PATTERN 才提示（空串交给 disabled 门禁）。 */
const captureNameHint = computed<string | null>(() => {
  const name = captureName.value.trim()
  if (name === '' || ID_PATTERN.test(name)) return null
  return `名称必须匹配 ${ID_PATTERN}（小写字母开头，仅小写字母 / 数字 / 连字符）`
})

function openCapture(): void {
  const r = run.value
  if (r === null) return
  captureOpen.value = true
  captureError.value = null
  captureWarnings.value = []
  captureName.value = suggestedName(r.id)
  try {
    captureWarnings.value = captureToPipeline(r.events, { name: captureName.value }).warnings
  } catch {
    // 生成失败不阻断面板（warnings 仅提示性质）；真正的失败在确认阶段
    // 暴露并进错误条——草稿生成器对合法事件流不会抛（core 自校验兜底）
  }
}

/**
 * 确认固化：captureToPipeline 前端直调 core（Plan 6 决策——不经 server，
 * 纯函数零往返）→ POST /api/pipelines 落草稿 → 跳画布编辑。409 → 友好
 * 文案就地展示（面板保持展开可改名重试）；其余错误 describeError 归一。
 * 成功/失败分支带会话令牌判序（同 loadGraph 的「迟到旧响应整包丢弃」
 * 纪律）：confirm 在途切会话，迟到成功不 router.push 拽走用户、迟到失败
 * 不写进新会话的面板。
 */
async function confirmCapture(): Promise<void> {
  const r = run.value
  if (r === null || capturing.value) return
  const name = captureName.value.trim()
  if (name === '' || !ID_PATTERN.test(name)) return
  capturing.value = true
  captureError.value = null
  // 会话令牌：confirm 开始时固化当前会话，await 后不一致即整包丢弃
  const sessionId = selectedId.value
  try {
    const { yaml } = captureToPipeline(r.events, { name })
    await createPipeline({ name, yaml })
    if (selectedId.value !== sessionId) return
    captureOpen.value = false
    await router.push(`/pipelines/${name}`)
  } catch (e) {
    if (selectedId.value !== sessionId) return
    captureError.value = e instanceof ApiError && e.status === 409
      ? '名称已存在——请换一个名称后重试'
      : describeError(e, '固化为流程失败')
  } finally {
    // capturing 归位同样以令牌为准：切会话场景已由 openSession 复位，
    // 迟到 finally 不得清掉新会话在途确认的单飞门禁
    if (selectedId.value === sessionId) capturing.value = false
  }
}

/** 观察流节点点击 → 时间线过滤切换（再点同一节点清除）。 */
function onObserveNodeClick(e: NodeMouseEvent): void {
  selectedNode.value = selectedNode.value === e.node.id ? null : e.node.id
}

// —— 面板摘要（随 SSE 帧实时刷新）——

/** 本次会话动过的文件（tool_start path 去重保首现序）；空 → 面板隐藏。 */
const touchedFiles = computed(() => collectTouchedFiles(run.value?.events ?? []))

/** 当前会话中最近一条仍在执行的工具调用。 */
const doing = computed(() => currentActivity(run.value?.events ?? [], sessionRows.value, projectRoot.value))

/** cli 徽标文本：null = 未知（未收到 session_start）。 */
function cliLabel(cli: CliId | null): string {
  return cli ?? '-'
}
</script>

<template>
  <section class="sessions cf-page" :class="{ 'has-detail': selectedId !== null }">
    <header class="cf-page-head"><div><p class="cf-eyebrow">运行观测</p><h1>运行会话</h1><p>查看实时活动、工具调用与流程节点。</p></div></header>
    <nav class="session-tabs" aria-label="运行会话视图">
      <RouterLink
        data-testid="session-tab-list" :to="{ path: '/sessions', query: filterQuery }"
        :class="{ active: !tokenTab }" :aria-current-value="tokenTab ? 'false' : 'page'"
      >会话列表</RouterLink>
      <RouterLink
        data-testid="session-tab-tokens" :to="{ path: '/sessions', query: { ...filterQuery, tab: 'tokens' } }"
        :class="{ active: tokenTab }" :aria-current-value="tokenTab ? 'page' : 'false'"
      >Token 消耗</RouterLink>
    </nav>
    <p v-if="!tokenTab && loadError !== null" data-testid="sessions-load-error" class="error-bar">{{ loadError }}</p>

    <TokenUsagePanel v-if="tokenTab" />
    <section v-else class="list">
      <div class="list-head">
        <label class="filter">
          流水线
          <select v-model="filterPipeline" data-testid="session-filter" aria-label="按 pipeline 过滤">
            <option value="">全部</option>
            <option v-for="p in pipelineOptions" :key="p" :value="p">{{ p }}</option>
          </select>
        </label>
        <label class="filter">
          CLI
          <select v-model="filterCli" data-testid="session-filter-cli" aria-label="按 CLI 过滤">
            <option value="">全部</option>
            <option v-for="cli in CLI_IDS" :key="cli" :value="cli">{{ cli }}</option>
            <option value="unknown">未知</option>
          </select>
        </label>
        <label class="filter">
          状态
          <select v-model="filterStatus" data-testid="session-filter-status" aria-label="按状态过滤">
            <option value="">全部</option>
            <option v-for="opt in STATUS_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>
        <label class="filter">
          时间
          <select v-model="filterWindow" data-testid="session-filter-window" aria-label="按时间窗过滤">
            <option value="">全部</option>
            <option value="today">今天</option>
            <option value="1h">最近 1 小时</option>
            <option value="24h">最近 24 小时</option>
            <option value="7d">最近 7 天</option>
          </select>
        </label>
        <label class="filter">
          关键字
          <input
            v-model="filterKeyword"
            data-testid="session-filter-keyword"
            type="search"
            placeholder="会话 ID / 流水线 / 项目"
            aria-label="按关键字过滤会话"
          />
        </label>
        <!-- 列表实时性徽标：断流时保留已拉取数据并明示"非实时"
             （EventSource 原生自动重连，恢复后自动切回"实时"） -->
        <span data-testid="sessions-live" class="stream">{{ live ? '实时' : '非实时' }}</span>
      </div>
      <div class="cf-list-meta"><span>{{ sessionGroups.length }} 条会话</span><button v-if="Object.keys(filterQuery).length" class="cf-button" type="button" @click="clearFilters">清除筛选</button></div>
      <ul>
        <li v-for="{ main: s, children } in pagedSessions" :key="sessionKey(s)">
        <div
          data-testid="session-row"
          class="session-row"
          :class="{ 'is-selected': s.id === selectedId && (selectedProject === undefined || s.projectId === selectedProject) }"
          role="button"
          tabindex="0"
          @click="openSession(s)"
          @keydown.enter="openSession(s)"
          @keydown.space.prevent="openSession(s)"
        >
          <span class="pipeline">{{ s.pipeline || s.projectName || '观察会话' }}</span>
          <span class="id" :title="s.id">{{ s.id }}</span>
          <StatusBadge :status="listStatus(s)" />
          <span data-testid="cli-badge" class="cli-badge">{{ cliLabel(s.cli) }}</span>
          <span class="started">{{ formatDateTime(s.startedAt) }}</span>
          <span data-testid="state-summary" class="summary">{{ summaryText(s.nodeStates) }}</span>
        </div>
        <div v-if="children.length" class="session-children">
          <button type="button" data-testid="session-children-toggle" class="cf-button"
            :aria-expanded="expandedGroups.has(sessionKey(s))" @click="toggleChildren(s)">
            {{ expandedGroups.has(sessionKey(s)) ? '收起' : '展开' }} {{ children.length }} 个子会话
          </button>
          <ul v-if="expandedGroups.has(sessionKey(s))">
            <li v-for="child in children" :key="sessionKey(child)">
              <RouterLink :to="sessionLocation(child)" class="session-row child-session" data-testid="session-row">
                <span>子会话</span><span class="id" :title="child.id">{{ child.id }}</span>
                <StatusBadge :status="listStatus(child)" /><span class="started">{{ formatDateTime(child.startedAt) }}</span>
              </RouterLink>
            </li>
          </ul>
        </div>
        </li>
      </ul>
      <nav v-if="sessionGroups.length" class="session-pagination" aria-label="会话列表分页">
        <label>每页 <select v-model.number="pageSize" aria-label="每页会话数">
          <option v-for="size in pageSizes" :key="size" :value="size">{{ size }} 条</option>
        </select></label>
        <div class="cf-actions">
          <button type="button" class="cf-button" :disabled="page === 1" @click="page--">上一页</button>
          <span aria-live="polite">第 {{ page }} / {{ totalPages }} 页</span>
          <button type="button" class="cf-button" data-testid="session-page-next" :disabled="page === totalPages" @click="page++">下一页</button>
        </div>
      </nav>
    </section>

    <section v-if="selectedId !== null" class="detail">
      <header class="detail-head">
        <RouterLink data-testid="session-list-back" class="cf-back" :to="{ path: '/sessions', query: filterQuery }">← 返回会话列表</RouterLink>
        <h2>{{ selectedId }}</h2>
        <span
          v-if="detailSummary !== null"
          data-testid="session-summary"
          class="summary"
        >{{ detailSummary }}</span>
        <span data-testid="stream-state" class="stream">{{ connected ? '实时' : '连接中…' }}</span>
        <!-- 会话工具：复制 ID（深链分享）+ 导出 JSONL（原始事件带走） -->
        <button
          data-testid="copy-session-id"
          type="button"
          class="tool-btn"
          title="复制会话 ID"
          @click="copySessionId"
        >复制 ID</button>
        <button
          data-testid="export-jsonl"
          type="button"
          class="tool-btn"
          title="导出事件为 JSONL"
          @click="exportJsonl"
        >导出 JSONL</button>
        <!-- 固化为流程：仅观察流画布在场时提供（无归属会话且未命中推断）。
             有归属/推断命中的会话已有 pipeline，无需固化。 -->
        <button
          v-if="observedGraph !== null"
          data-testid="capture-button"
          type="button"
          class="capture-btn"
          @click="openCapture"
        >固化为流程</button>
      </header>

      <p v-if="run !== null" class="hint session-tokens" data-testid="session-token-usage">
        <template v-if="sessionTokens.requests">
          <strong>{{ tokenFormat.format(sessionTokens.total) }} Token</strong>
          · {{ tokenFormat.format(sessionTokens.requests) }} 次模型请求
          · 未缓存输入 {{ tokenFormat.format(sessionTokens.input) }}
          · 输出 {{ tokenFormat.format(sessionTokens.output) }}
          · 缓存读取 {{ tokenFormat.format(sessionTokens.cacheRead) }}
          · 缓存写入 {{ tokenFormat.format(sessionTokens.cacheWrite) }}
          <template v-if="sessionTokens.reasoning !== null"> · 推理 {{ tokenFormat.format(sessionTokens.reasoning) }}</template>
        </template>
        <template v-else>暂无用量数据</template>
      </p>

      <!-- 固化内联面板（非 window.prompt）：建议名 + sanitize 警告 + 确认。
           observedGraph 防护：SSE 快照突变（会话中途获得归属）时面板不悬空。 -->
      <div v-if="captureOpen && observedGraph !== null" data-testid="capture-panel" class="capture-panel">
        <p class="hint">根据观察记录创建可编辑草稿。请核对节点与连线后再部署。</p>
        <label class="capture-name-row">
          pipeline 名称
          <input v-model="captureName" data-testid="capture-name" type="text" aria-label="pipeline 名称" />
        </label>
        <p v-if="captureNameHint !== null" data-testid="capture-name-hint" class="hint">{{ captureNameHint }}</p>
        <!-- captureToPipeline 的 sanitize/去重警告：节点 id 与观察名分歧时提示 -->
        <ul v-if="captureWarnings.length > 0" data-testid="capture-warnings" class="warn-list">
          <li v-for="w in captureWarnings" :key="w">{{ w }}</li>
        </ul>
        <p v-if="captureError !== null" data-testid="capture-error" class="error-bar">{{ captureError }}</p>
        <div class="capture-actions">
          <button
            data-testid="capture-confirm"
            type="button"
            :disabled="capturing || captureName.trim() === '' || captureNameHint !== null"
            @click="confirmCapture"
          >{{ capturing ? '创建中…' : '确认创建草稿' }}</button>
          <button data-testid="capture-cancel" type="button" @click="captureOpen = false">取消</button>
        </div>
      </div>

      <div class="detail-body">
        <details class="graph-panel" @toggle="graphOpen = ($event.target as HTMLDetailsElement).open">
        <summary>查看流程图</summary>
        <div v-if="graph !== null" class="canvas-wrap" data-testid="session-canvas">
          <p v-if="inferredPipeline !== null" data-testid="inferred-hint" class="hint">
            画布按节点名反推 → {{ inferredPipeline }}
          </p>
          <SessionGraph :key="canvasKey" :graph="graph" :states="run?.nodeStates ?? {}" :open="graphOpen" />
        </div>
        <!-- 观察流画布：与推断 DSL 画布互斥（推断命中显示 DSL 图，否则观察流） -->
        <div v-else-if="observedGraph !== null" class="canvas-wrap" data-testid="observe-canvas">
          <p class="canvas-title">观察到的流程</p>
          <SessionGraph :key="canvasKey" :graph="observedGraph" :states="run?.nodeStates ?? {}" :open="graphOpen" @node-click="onObserveNodeClick" />
        </div>
        <div v-else class="degraded-wrap">
          <p v-if="degraded !== null" data-testid="session-degraded" class="warn-bar">
            pipeline 视图不可用——仅显示时间线（{{ degraded }}）
          </p>
          <p v-else data-testid="session-loading" class="hint">画布加载中…</p>
        </div>
        </details>

        <aside class="side">
          <!-- 最近仍在执行的工具调用，随 SSE 帧实时刷新。 -->
          <section data-testid="now-doing" class="doing">
            <h3>正在做什么</h3>
            <p v-if="doing !== null" class="doing-line">
              <span class="doing-tool">{{ doing.title }}</span>
              <span v-if="doing.detail !== ''" class="doing-detail">{{ doing.detail }}</span>
            </p>
            <p v-else class="hint">空闲——暂无进行中的工具调用</p>
          </section>
          <!-- 「本次会话动了哪些文件」：tool_start path 去重，空会话隐藏 -->
          <details v-if="touchedFiles.length > 0" data-testid="files-panel" class="files">
            <summary>涉及文件 · {{ touchedFiles.length }}</summary>
            <ul>
              <li v-for="f in touchedFiles" :key="f" class="file-path" :title="f">{{ f }}</li>
            </ul>
          </details>
          <aside ref="timelineEl" class="timeline" data-testid="session-timeline">
            <div class="timeline-head">
              <h3>事件</h3>
              <!-- 自动跟随：新事件到达时视口钉在最新一行（长会话排障常用） -->
              <button
                data-testid="auto-follow"
                type="button"
                class="follow-btn"
                :class="{ active: autoFollow }"
                :aria-pressed="autoFollow"
                title="新事件到达时自动滚动到最新"
                @click="autoFollow = !autoFollow"
              >自动跟随</button>
            </div>
            <!-- 节点过滤联动提示：观察流画布点选节点后时间线只显示该节点的事件 -->
            <p v-if="selectedNode !== null" data-testid="timeline-filter" class="filter-chip">
              按节点 {{ selectedNode }} 过滤
              <button data-testid="timeline-filter-clear" type="button" @click="selectedNode = null">
                清除
              </button>
            </p>
            <p v-if="(run?.events.length ?? 0) === 0" class="hint">暂无事件</p>
            <template v-else>
              <!-- 截断提示（含实际条数）+「显示全部」：点击渲染全量，仅本视图状态 -->
              <p v-if="timelineTruncated" data-testid="timeline-truncated" class="hint truncated">
                共 {{ filteredEvents.length }} 条事件，仅显示最近 {{ TIMELINE_LIMIT }} 条
                <button data-testid="timeline-show-all" type="button" @click="showAllEvents = true">
                  显示全部
                </button>
              </p>
              <ul>
                <li
                  v-for="row in visibleEvents"
                  :key="row.i"
                  data-testid="timeline-row"
                  class="timeline-row"
                   :class="{ 'is-live-event': recentEvents.some(({ start, end }) => (row.i >= start && row.i < end) || (row.finished && row.finished.i >= start && row.finished.i < end)) }"
                   role="button"
                   tabindex="0"
                   :aria-expanded="expanded.has(row.i)"
                   @click="toggleEvent(row.i)"
                   @keydown.enter.prevent="toggleEvent(row.i)"
                   @keydown.space.prevent="toggleEvent(row.i)"
                >
                  <div class="timeline-line">
                    <span data-testid="timeline-ts" class="ts">{{ formatTs(row.e.ts) }}</span>
                    <span
                      data-testid="event-badge"
                      class="event-badge"
                       :data-kind="row.e.event"
                       :data-tool-kind="toolEventKind(row.e) ?? undefined"
                       :data-outcome="row.label === '失败' ? 'failed' : row.label === '已完成' ? 'completed' : undefined"
                     >{{ row.label }}</span>
                     <span v-if="row.title !== null" data-testid="timeline-node" class="event-title">{{ row.title }}</span>
                     <span v-if="row.duration !== undefined" class="event-duration">{{ formatCallDuration(row.duration) }}</span>
                     <span aria-hidden="true" class="event-toggle">{{ expanded.has(row.i) ? '▾' : '▸' }}</span>
                   </div>
                   <span v-if="row.meta !== null" data-testid="timeline-meta" class="meta">{{ row.meta }}</span>
                   <span v-if="row.exitCode !== undefined" class="meta">退出码 {{ row.exitCode }}</span>
                   <div v-if="expanded.has(row.i)" class="event-details">
                     <template v-if="row.e.event === 'tool_start' && row.e.command">
                       <span>命令{{ row.e.command.length >= 200 ? '片段' : '' }}</span>
                       <pre class="event-json">{{ row.e.command }}</pre>
                     </template>
                     <template v-if="row.e.event === 'tool_start' && row.e.path">
                       <span>文件路径</span>
                       <pre class="event-json">{{ row.e.path }}</pre>
                     </template>
                     <span>原始事件</span>
                     <pre data-testid="event-json" class="event-json">{{ JSON.stringify(row.e, null, 2) }}</pre>
                     <template v-if="row.finished">
                       <span>结束事件</span>
                       <pre v-for="(result, index) in row.finished.events" :key="index" data-testid="event-result-json" class="event-json">{{ JSON.stringify(result, null, 2) }}</pre>
                     </template>
                   </div>
                </li>
              </ul>
            </template>
          </aside>
        </aside>
      </div>
    </section>
  </section>
</template>

<style scoped>
/* height 100%（非 100vh）：本视图现渲染于 App 壳的 .app-main（flex 剩余
 * 高度）内，100vh 会叠加导航栏高度产生恒定滚动条 */
.sessions {
  padding: var(--cf-space-3) var(--cf-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
  height: 100%;
  box-sizing: border-box;
}
.sessions h1 {
  margin: 0;
  font-size: 20px;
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
.warn-bar {
  background: var(--cf-blocked-bg);
  border: 1px solid var(--cf-blocked);
  color: var(--cf-blocked);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: 13px;
}
.list {
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
}
.list-head {
  display: flex;
  align-items: center;
  gap: var(--cf-space-3);
}
.list-head .stream {
  margin-left: auto;
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.filter {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: 13px;
  color: var(--cf-text-secondary);
}
.filter select,
.filter input {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  font-family: inherit;
}
.filter input {
  width: 160px;
}
.list ul {
  list-style: none;
  margin: var(--cf-space-2) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-1);
}
.session-row {
  display: flex;
  align-items: center;
  gap: var(--cf-space-3);
  padding: 6px 10px;
  border: 1px solid var(--cf-border-soft);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  cursor: pointer;
  background: var(--cf-surface);
}
.session-row:hover {
  border-color: var(--cf-border-hover);
}
.session-row.is-selected {
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 2px var(--cf-ring-accent-soft);
}
.session-row .id {
  font-weight: 600;
}
.session-row .pipeline {
  color: var(--cf-text-secondary);
}
.cli-badge {
  padding: 1px 8px;
  border-radius: var(--cf-radius-pill);
  background: var(--cf-neutral);
  color: var(--cf-text-on-fill);
  font-size: 11px;
  text-transform: uppercase;
}
.session-row .started {
  color: var(--cf-text-tertiary);
  font-size: 12px;
}
.summary {
  margin-left: auto;
  color: var(--cf-text-tertiary);
  font-size: 12px;
  white-space: nowrap;
}
.detail {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.detail-head {
  display: flex;
  align-items: center;
  gap: var(--cf-space-3);
}
.detail-head h2 {
  margin: 0;
  font-size: 16px;
}
.capture-btn {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-accent);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.capture-btn:hover {
  background: var(--cf-accent);
  color: var(--cf-text-on-fill);
}
/* 详情工具按钮：复制 ID / 导出 JSONL——次级视觉，与固化按钮区分 */
.tool-btn {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text-secondary);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.tool-btn:hover {
  border-color: var(--cf-border-hover);
  color: var(--cf-text);
}
.timeline-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--cf-space-2);
}
.follow-btn {
  padding: 2px 8px;
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-pill);
  background: transparent;
  color: var(--cf-text-tertiary);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.follow-btn.active {
  border-color: var(--cf-accent);
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
}
/* 固化面板：头部下方的内联小面板（列内展开，不遮画布） */
.capture-panel {
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
.capture-name-row {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: 13px;
  color: var(--cf-text-secondary);
}
.capture-name-row input {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  font-family: var(--cf-font-mono);
  background: var(--cf-surface);
  color: var(--cf-text);
  width: 280px;
}
.warn-list {
  list-style: none;
  margin: 0;
  padding: var(--cf-space-2) var(--cf-space-3);
  background: var(--cf-blocked-bg);
  border: 1px solid var(--cf-blocked);
  color: var(--cf-blocked);
  border-radius: var(--cf-radius-sm);
  font-size: 13px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.capture-actions {
  display: flex;
  gap: var(--cf-space-2);
}
.capture-actions button {
  padding: var(--cf-space-1) var(--cf-space-3);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  font-size: 13px;
  cursor: pointer;
}
.stream {
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.detail-body {
  flex: 1;
  display: flex;
  gap: var(--cf-space-3);
  margin-top: 10px;
  min-height: 0;
}
.canvas-wrap {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  overflow: hidden;
}
/* 观察流画布小标题：与 inferred-hint 同级的弱化说明 */
.canvas-title {
  margin: 0;
  padding: 10px 12px 0;
  font-size: 12px;
  color: var(--cf-text-tertiary);
}
.degraded-wrap {
  flex: 1;
}
/* 侧栏：正在做什么 + 文件面板 + 时间线三段纵排（宽度由 .side 统一承担） */
.side {
  width: 340px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
  min-height: 0;
}
.doing,
.files {
  flex-shrink: 0;
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
}
.doing h3,
.files h3 {
  margin: 0 0 var(--cf-space-2);
  font-size: 13px;
  text-transform: uppercase;
  color: var(--cf-text-tertiary);
}
.doing-line {
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: var(--cf-space-2);
  min-width: 0;
  font-size: 13px;
}
.doing-tool {
  font-weight: 600;
  flex-shrink: 0;
}
.doing-detail {
  font-family: var(--cf-font-mono);
  font-size: 12px;
  color: var(--cf-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.files ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.file-path {
  font-family: var(--cf-font-mono);
  font-size: 12px;
  color: var(--cf-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.timeline {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  padding: 10px 12px;
}
.timeline h3 {
  margin: 0 0 var(--cf-space-2);
  font-size: 13px;
  text-transform: uppercase;
  color: var(--cf-text-tertiary);
}
.filter-chip {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  margin: 0 0 var(--cf-space-2);
  font-size: 12px;
  color: var(--cf-accent);
}
.filter-chip button {
  padding: 2px 10px;
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  font-size: 12px;
  cursor: pointer;
}
.truncated {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  margin: 0 0 var(--cf-space-2);
}
.truncated button {
  padding: 2px 10px;
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  font-size: 12px;
  cursor: pointer;
}
.timeline ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-1);
}
.timeline-row {
  cursor: pointer;
}
.timeline-line {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: 12px;
  padding: 4px 6px;
  border-radius: var(--cf-radius-sm);
}
.timeline-row:hover .timeline-line {
  background: var(--cf-surface-muted);
}
.ts {
  font-family: var(--cf-font-mono);
  color: var(--cf-text-secondary);
}
.event-badge {
  flex-shrink: 0;
  padding: 0 6px;
  border-radius: var(--cf-radius-pill);
  font-size: 10px;
  line-height: 16px;
  background: var(--cf-neutral-badge-bg);
  color: var(--cf-text-secondary);
}
.event-badge[data-kind='session_start'] {
  background: var(--cf-running-bg);
  color: var(--cf-running);
}
.event-badge[data-kind='node_start'] {
  background: var(--cf-running-bg);
  color: var(--cf-running);
}
.event-badge[data-kind='node_done'] {
  background: var(--cf-success-strong-bg);
  color: var(--cf-success-strong);
}
.event-badge[data-kind='node_failed'] {
  background: var(--cf-failed-strong-bg);
  color: var(--cf-failed);
}
.event-badge[data-kind='gate_wait'] {
  background: var(--cf-blocked-bg);
  color: var(--cf-blocked);
}
.event-badge[data-kind='gate_pass'] {
  background: var(--cf-success-strong-bg);
  color: var(--cf-success-strong);
}
/* 工具事件徽标：默认中性（基样式），file/shell 类叠加专属配色——规则置于
   data-kind 系列之后，同特异性下后写胜出；'other' 类无专属规则走基样式 */
.event-badge[data-tool-kind='file'] {
  background: var(--cf-tool-file-bg);
  color: var(--cf-tool-file);
}
.event-badge[data-tool-kind='shell'] {
  background: var(--cf-tool-shell-bg);
  color: var(--cf-tool-shell);
}
.event-badge[data-outcome='failed'] {
  background: var(--cf-failed-strong-bg);
  color: var(--cf-failed-strong);
}
.event-badge[data-outcome='completed'] {
  background: var(--cf-success-strong-bg);
  color: var(--cf-success-strong);
}
/* 工具摘要行显示目标或简短命令，超宽省略。 */
.meta {
  display: block;
  margin: 2px 0 0;
  padding: 0 6px;
  font-family: var(--cf-font-mono);
  font-size: 11px;
  color: var(--cf-text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.event-title {
  min-width: 0;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.event-toggle {
  margin-inline-start: auto;
  color: var(--cf-text-secondary);
}
.event-duration {
  flex-shrink: 0;
  color: var(--cf-text-secondary);
}
.event-details {
  padding: var(--cf-space-1) 6px var(--cf-space-2);
  color: var(--cf-text-secondary);
  font-size: 11px;
}
.event-json {
  margin: var(--cf-space-1) 0 0;
  padding: var(--cf-space-2);
  background: var(--cf-surface-muted);
  border: 1px solid var(--cf-border-soft);
  border-radius: var(--cf-radius-sm);
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.hint {
  color: var(--cf-text-tertiary);
  font-size: 13px;
}
</style>

<style scoped>
.sessions.cf-page { padding: var(--cf-gutter); gap: 16px; height: auto; }
.timeline-row.is-live-event { animation: cf-live-arrival 1s ease-out; }
@keyframes cf-live-arrival {
  from { background-color: var(--cf-accent-bg); }
  to { background-color: transparent; }
}
@media (prefers-reduced-motion: reduce) {
  .timeline-row.is-live-event { animation: none; box-shadow: inset 2px 0 var(--cf-accent); }
}
.sessions .cf-page-head h1 { font-size: clamp(24px, 3vw, 34px); }
.session-tabs { display: flex; flex-wrap: wrap; gap: 4px 10px; border-bottom: 1px solid var(--cf-border); }
.session-tabs a { padding: 8px 12px; border-bottom: 2px solid transparent; color: var(--cf-text-secondary); font-size: 13px; text-decoration: none; }
.session-tabs a:hover, .session-tabs a.active { color: var(--cf-accent); }
.session-tabs a.active { border-bottom-color: var(--cf-accent); font-weight: 650; }
.list, .detail, .doing, .files, .timeline, .graph-panel { background: var(--cf-surface); }
.session-pagination { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--cf-border-soft); color: var(--cf-text-secondary); font-size: 13px; }
.session-pagination select { margin-inline-start: 4px; min-height: 36px; border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); padding: 4px 8px; background: var(--cf-surface); color: var(--cf-text); font: inherit; }
.list-head, .session-row, .detail-head { flex-wrap: wrap; }
.session-row .id { overflow-wrap: anywhere; color: var(--cf-text-tertiary); font-family: var(--cf-font-mono); font-size: 12px; font-weight: 400; }
.session-row .pipeline { font-weight: 650; }
.session-children { padding: 3px 0 8px 18px; }
.session-children > button { min-height: 28px; padding: 2px 8px; font-size: 12px; }
.child-session { color: var(--cf-text-secondary); text-decoration: none; }
.detail { min-height: 440px; }
.detail-body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr); align-items: start; }
.graph-panel { grid-column: 2; grid-row: 1; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); min-width: 0; }
.graph-panel summary, .files summary { padding: 10px 12px; cursor: pointer; font-size: 13px; font-weight: 650; }
.canvas-wrap { height: 390px; display: flex; flex-direction: column; }
.side { grid-column: 1; grid-row: 1; width: auto; min-width: 0; }
.timeline { max-height: 480px; }
.detail-head h2 { overflow-wrap: anywhere; }
.session-tokens { margin: 0 0 12px; font-variant-numeric: tabular-nums; }
@media (max-width: 850px) {
  .sessions.has-detail > .list { display: none; }
  .detail-body { display: flex; flex-direction: column; }
  .side { order: -1; }
  .side, .graph-panel { width: 100%; box-sizing: border-box; }
}
</style>
