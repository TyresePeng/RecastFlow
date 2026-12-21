import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { getHealth, getPipelineManifest, getTokenUsage, listPipelines, listProjects, listSessions, type PipelineSummary, type SessionSummary } from '../lib/api'
import type { SessionRun } from '@recastflow/core'
import { useToast } from '../composables/useToast'
import Sessions from './Sessions.vue'
import { chooseOption, openPicker, pickerOptions } from '../components/ui/pickerTestUtils'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  listSessions: vi.fn(),
  getHealth: vi.fn(),
  getTokenUsage: vi.fn(),
  listProjects: vi.fn(),
  listPipelines: vi.fn(),
  getPipelineManifest: vi.fn(),
}))

/** EventSource 桩：记录实例，测试手动触发 open/frame。 */
class MockEventSource {
  static instances: MockEventSource[] = []

  url: string
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  close(): void {
    this.closed = true
  }

  emitOpen(): void {
    this.onopen?.()
  }

  emitFrame(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
  }

  emitError(): void {
    this.onerror?.()
  }
}

const T2 = new Date(2026, 0, 15, 10, 30, 0).getTime()
const T1 = T2 - 60_000

const SUMMARIES: SessionSummary[] = [
  { id: 'run-2', pipeline: 'demo', cli: 'claude-code', startedAt: T2, nodeStates: { a: 'done', b: 'running' } },
  { id: 'run-1', pipeline: 'other', cli: null, startedAt: T1, nodeStates: { a: 'failed' } },
]

const RUN2: SessionRun = {
  id: 'run-2',
  pipeline: 'demo',
  cli: 'claude-code',
  startedAt: T2,
  nodeStates: { a: 'done', b: 'running' },
  events: [
    { ts: T2, event: 'session_start', pipeline: 'demo', cli: 'claude-code' },
    { ts: T2 + 1_000, event: 'node_start', node: 'a' },
    { ts: T2 + 2_000, event: 'node_done', node: 'a' },
    { ts: T2 + 3_000, event: 'node_start', node: 'b' },
  ],
}

/** hook 来源会话的 run：无 session_start（pipeline/cli 为空），事件只有节点启停。 */
const HOOK_RUN: SessionRun = {
  id: 'hook-1',
  pipeline: '',
  cli: null,
  startedAt: null,
  nodeStates: { implement: 'running' },
  events: [{ ts: T2, event: 'node_start', node: 'implement' }],
}

const HOOK_SUMMARY: SessionSummary = {
  id: 'hook-1', pipeline: '', cli: null, startedAt: null, nodeStates: { implement: 'running' },
}

/** 观察会话（Plan 6）：pipeline ''，tool 事件 + 两个 subagent 节点首现。 */
const OBSERVE_SUMMARY: SessionSummary = {
  id: 'obs-1', pipeline: '', cli: 'claude-code', startedAt: T2, nodeStates: { research: 'done', implement: 'running' },
}

/** >200 条的观察会话（session_start + node_start/done + 210 条 tool_start）：
 * 钉住「节点过滤 × 截断窗口」叠加时提示计数用过滤后数量。 */
const OBSERVE_BIG: SessionRun = {
  id: 'obs-big',
  pipeline: '',
  cli: 'opencode',
  startedAt: T2,
  nodeStates: { 'agent-a': 'done' },
  events: [
    { ts: T2, event: 'session_start', pipeline: '', cli: 'opencode' },
    { ts: T2 + 1, event: 'node_start', node: 'agent-a' },
    ...Array.from({ length: 210 }, (_, i) => ({
      ts: T2 + 2 + i, event: 'tool_start' as const, tool: 'Bash', command: `cmd-${i}`,
    })),
    { ts: T2 + 900, event: 'node_done', node: 'agent-a' },
  ],
}

const OBSERVE_BIG_SUMMARY: SessionSummary = {
  id: 'obs-big', pipeline: '', cli: 'opencode', startedAt: T2, nodeStates: { 'agent-a': 'done' },
}

const OBSERVE_RUN: SessionRun = {
  id: 'obs-1',
  pipeline: '',
  cli: 'claude-code',
  startedAt: T2,
  nodeStates: { research: 'done', implement: 'running' },
  events: [
    { ts: T2, event: 'session_start', pipeline: '', cli: 'claude-code' },
    { ts: T2 + 100, event: 'tool_start', tool: 'Read', path: 'src/a.ts' },
    { ts: T2 + 200, event: 'tool_done', tool: 'Read' },
    { ts: T2 + 300, event: 'tool_start', tool: 'Bash', command: 'pnpm test' },
    { ts: T2 + 400, event: 'node_start', node: 'research' },
    { ts: T2 + 500, event: 'node_start', node: 'implement' },
    { ts: T2 + 600, event: 'tool_start', tool: 'Write', path: 'src/b.ts' },
  ],
}

/** >200 条事件的大 run（run-2）：session_start + 249 条 node_start（循环生成）。 */
const BIG_RUN2: SessionRun = {
  id: 'run-2',
  pipeline: 'demo',
  cli: 'claude-code',
  startedAt: T2,
  nodeStates: { a: 'done', b: 'running' },
  events: [
    { ts: T2, event: 'session_start', pipeline: 'demo', cli: 'claude-code' },
    ...Array.from({ length: 249 }, (_, i) => ({
      ts: T2 + 1_000 + i,
      event: 'node_start' as const,
      node: `n-${i}`,
    })),
  ],
}

/** run-1 的 250 条 fixture（session_start + 249 条 node_start，超出 200 上限）。 */
const BIG_RUN1: SessionRun = {
  id: 'run-1',
  pipeline: 'other',
  cli: null,
  startedAt: T1,
  nodeStates: { a: 'failed' },
  events: Array.from({ length: 250 }, (_, i) => ({
    ts: T1 + i,
    event: 'node_start' as const,
    node: `m-${i}`,
  })),
}

const PIPELINE_SUMMARIES: PipelineSummary[] = [
  { file: 'feature-dev.cf.yaml', name: 'feature-dev', valid: true, nodes: 2, targets: ['claude-code'] },
]

/** 路由占位组件（渲染函数形态——jsdom 下无运行时模板编译器）。 */
const Blank = defineComponent({ render: () => h('div') })

beforeEach(() => {
  MockEventSource.instances = []
  vi.stubGlobal('EventSource', MockEventSource)
  vi.mocked(listSessions).mockReset().mockResolvedValue(SUMMARIES)
  vi.mocked(listPipelines).mockReset()
  vi.mocked(getPipelineManifest).mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountSessions() {
  return mountSessionsAt('/sessions')
}

/** 深链挂载：先 push 详情路由再挂载组件（模拟浏览器直达 /sessions/:id）。 */
async function mountSessionsAt(path: string): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/pipelines/:name', component: Blank },
      { path: '/sessions', component: Sessions },
      { path: '/sessions/:id', component: Sessions },
    ],
  })
  await router.push(path)
  const wrapper = mount(Sessions, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

/** 打开指定 session 详情并喂入首帧（等待画布加载链完成）。 */
async function openSession(wrapper: Awaited<ReturnType<typeof mountSessions>>, id: string, frame: SessionRun): Promise<void> {
  const row = wrapper.findAll('[data-testid="session-row"]').find(el => el.text().includes(id))
  await row?.trigger('click')
  await flushPromises()
  const es = MockEventSource.instances.at(-1)
  es?.emitOpen()
  es?.emitFrame(frame)
  await flushPromises()
}

describe('Sessions', () => {
  it('opens the Token tab from the list and keeps project identity on ranked sessions', async () => {
    vi.mocked(getHealth).mockResolvedValue({ ok: true, pid: 1, version: 'test', scope: 'global' })
    vi.mocked(listProjects).mockResolvedValue([{ id: 'main', path: '/main', name: 'Main', valid: true }])
    vi.mocked(getTokenUsage).mockResolvedValue({
      totals: { input: 562324, output: 4933, cacheRead: 999950, cacheWrite: 0, reasoning: null, total: 1280400, requests: 2 },
      daily: [
        { date: '2026-11-12', input: 562324, output: 4133, cacheRead: 998750, cacheWrite: 0, reasoning: null, total: 1278400, requests: 1 },
        { date: '2026-11-13', input: 0, output: 800, cacheRead: 1200, cacheWrite: 0, reasoning: null, total: 2000, requests: 1 },
        { date: '2026-11-14', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, total: 0, requests: 0 },
      ], models: ['provider/model'],
      sessions: [
        { id: 'shared', projectId: 'main', projectName: 'Main', cli: 'opencode', input: 562324, output: 4133, total: 1278400, requests: 1 },
        { id: 'shared', projectId: 'beta', projectName: 'Beta', cli: 'claude-code', input: 0, output: 800, total: 2000, requests: 1 },
        ...Array.from({ length: 4 }, (_, index) => ({ id: `rank-${index + 3}`, projectId: 'main', projectName: 'Main', cli: 'opencode', input: 0, output: 800, total: 2000, requests: 1 })),
      ],
    })
    const wrapper = await mountSessionsAt('/sessions?status=running')
    try {
      expect(wrapper.find('[data-testid="session-row"]').exists()).toBe(true)
      expect(getTokenUsage).not.toHaveBeenCalled()
      await wrapper.get('[data-testid="session-tab-tokens"]').trigger('click')
      await flushPromises()
      const panel = wrapper.get('[aria-label="Token 消耗"]')
      expect(wrapper.find('[data-testid="session-row"]').exists()).toBe(false)
      expect(panel.text()).toContain('1.3M')
      expect(panel.get('[title="1,280,400 Token"]').text()).toBe('1.3M')
      expect(panel.get('[title="999,950 Token"]').text()).toBe('1M')
      const rank = panel.get('[aria-label="会话用量排行"]')
      expect(rank.get('thead').text()).toContain('未缓存输入')
      expect(rank.findAll('tbody tr')[0]?.findAll('td').map(cell => cell.text())).toEqual(['1.3M', '562.3k', '4.1k'])
      expect(rank.findAll('tbody tr')[1]?.findAll('td').map(cell => cell.text())).toEqual(['2k', '0', '800'])
      expect(rank.findAll('tbody tr')).toHaveLength(5)
      expect(rank.findAll('a').slice(0, 2).map(a => a.attributes('href'))).toEqual(['/sessions/shared?projectId=main', '/sessions/shared?projectId=beta'])
      await rank.get('nav button:last-child').trigger('click')
      expect(rank.findAll('tbody tr')).toHaveLength(1)
      expect(rank.get('tbody tr').text()).toContain('rank-6')
      expect(rank.get('tbody tr th').text()).toMatch(/^6/)
      await rank.get('nav button:first-child').trigger('click')
      const trend = panel.get('[aria-label="每日 Token 趋势"]')
      const points = trend.findAll('button[data-date]')
      expect(points.map(point => point.attributes('tabindex'))).toEqual(['-1', '0', '-1'])
      await trend.get('button[aria-label="切换为输入与输出"]').trigger('click')
      await points[0]!.trigger('click')
      const dailyReadout = trend.get('[aria-live="polite"]')
      const dailyValues = () => dailyReadout.findAll('dd').map(value => value.text())
      expect(dailyValues()).toEqual(['1.3M', '562.3k', '4.1k', '998.8k', '0'])
      expect(dailyReadout.get('[title="998,750 Token"]').text()).toBe('998.8k')
      const exactToggle = panel.get('button.exact-toggle')
      await exactToggle.trigger('click')
      expect(dailyValues()).toEqual(['1,278,400', '562,324', '4,133', '998,750', '0'])
      expect(panel.get('[title="1,280,400 Token"]').text()).toBe('1,280,400')
      expect(rank.findAll('tbody tr')[0]?.get('td[title="4,133 Token"]').text()).toBe('4,133')
      await exactToggle.trigger('click')
      expect(dailyReadout.get('[title="4,133 Token"]').text()).toBe('4.1k')
      expect(points[0]!.findAll('[data-series]').map(bar => bar.attributes('data-series'))).toEqual(['input', 'output'])
      await trend.get('button[aria-label="切换为仅输出"]').trigger('click')
      expect(points[0]!.findAll('[data-series]').map(bar => bar.attributes('data-series'))).toEqual(['output'])
      await points[0]!.trigger('keydown', { key: 'End' })
      expect(trend.get('[aria-live="polite"]').text()).toContain('暂无记录')
      expect(points.map(point => point.attributes('tabindex'))).toEqual(['-1', '-1', '0'])
      await chooseOption(panel.get('[aria-label="Token 统计时间"]'), '自定义日期')
      await panel.get('[aria-label="Token 开始日期"]').setValue('2026-11-12')
      await panel.get('[aria-label="Token 结束日期"]').setValue('2026-11-12')
      await chooseOption(panel.get('[aria-label="Token 统计模型"]'), 'provider/model')
      await chooseOption(panel.get('[aria-label="Token 统计项目"]'), 'Main')
      expect(vi.mocked(getTokenUsage).mock.lastCall?.[0]).toMatchObject({ from: '2026-11-12', to: '2026-11-12', model: 'provider/model', projectId: 'main' })
      await wrapper.get('[data-testid="session-tab-list"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[aria-label="Token 消耗"]').exists()).toBe(false)
      expect(wrapper.get('[data-testid="session-filter-status"]').text()).toBe('运行中')
    } finally { wrapper.unmount() }
  })

  it('paginates filtered sessions and resets to page one on search', async () => {
    vi.mocked(listSessions).mockResolvedValue(Array.from({ length: 42 }, (_, i) => ({
      ...SUMMARIES[0]!, id: `page-session-${i}`, startedAt: T2 + i,
    })))
    const wrapper = await mountSessionsAt('/sessions')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(10)
    await chooseOption(wrapper.get('[aria-label="每页会话数"]'), '20 条')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(20)
    await chooseOption(wrapper.get('[aria-label="每页会话数"]'), '10 条')
    await wrapper.get('[data-testid="session-page-next"]').trigger('click')
    expect(wrapper.findAll('[data-testid="session-row"]')[0]?.text()).toContain('page-session-31')
    await wrapper.get('[data-testid="session-filter-keyword"]').setValue('page-session-41')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(1)
    expect(wrapper.get('[data-testid="session-row"]').text()).toContain('page-session-41')
    wrapper.unmount()
  })

  it('groups known child sessions by project and keeps missing parents accessible', async () => {
    const root = { ...SUMMARIES[0]!, projectId: 'alpha' }
    const child = { ...root, id: 'background-child', parentId: root.id }
    const orphan = { ...child, projectId: 'beta' }
    vi.mocked(listSessions).mockResolvedValue([root, child, orphan])
    const wrapper = await mountSessions()
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(2)
    await wrapper.get('[data-testid="session-children-toggle"]').trigger('click')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(3)
    const link = wrapper.get('a[href="/sessions/background-child?projectId=alpha"]')
    expect(link.text()).toContain('background-child')
    await wrapper.get('[data-testid="session-filter-keyword"]').setValue('background-child')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(3)
  })

  it('renders the list sorted by startedAt desc with cli badge and state summary', async () => {
    const wrapper = await mountSessions()
    const rows = wrapper.findAll('[data-testid="session-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.text()).toContain('run-2')
    expect(rows[0]?.text()).toContain(new Date(T2).toLocaleString())
    expect(rows[0]?.find('[data-testid="cli-badge"]').text()).toBe('claude-code')
    expect(rows[0]?.find('[data-testid="state-summary"]').text()).toContain('1 完成')
    expect(rows[0]?.find('[data-testid="state-summary"]').text()).toContain('1 运行中')
    expect(rows[0]?.find('[data-testid="state-summary"]').text()).toContain('0 失败')
    expect(rows[1]?.text()).toContain('run-1')
    expect(rows[1]?.find('[data-testid="cli-badge"]').text()).toBe('-')
    expect(rows[1]?.find('[data-testid="state-summary"]').text()).toContain('1 失败')
  })

  it('filters the list by pipeline via the dropdown', async () => {
    const wrapper = await mountSessions()
    const select = wrapper.find('[data-testid="session-filter"]')
    await openPicker(select)
    expect(pickerOptions(select).map(option => option.textContent?.trim())).toEqual(['全部', 'demo', 'other'])
    await chooseOption(select, 'other')
    const rows = wrapper.findAll('[data-testid="session-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('run-1')
  })

  it('opens only the global list stream until a session is selected', async () => {
    const wrapper = await mountSessions()
    // 列表页挂载即订阅全局列表流（实时化），但详情流仍等选中会话才开
    expect(MockEventSource.instances).toHaveLength(1)
    expect(MockEventSource.instances[0]?.url).toBe('/api/sessions/stream')
    await openSession(wrapper, 'run-2', RUN2)
    expect(MockEventSource.instances).toHaveLength(2)
    expect(MockEventSource.instances[1]?.url).toBe('/api/sessions/run-2/stream?delta=1')
  })

  it('refreshes the list from the global stream without refetching', async () => {
    const wrapper = await mountSessions()
    expect(vi.mocked(listSessions)).toHaveBeenCalledTimes(1)
    const es = MockEventSource.instances[0]
    es?.emitOpen()
    es?.emitFrame([
      ...SUMMARIES,
      { id: 'run-3', pipeline: 'demo', cli: 'opencode', startedAt: T2 + 1_000, nodeStates: {} },
    ])
    await flushPromises()
    const rows = wrapper.findAll('[data-testid="session-row"]')
    expect(rows).toHaveLength(3)
    expect(rows[0]?.text()).toContain('run-3') // 推送帧按 startedAt 前置新会话
    // 列表实时化：新会话出现不依赖重新 fetch
    expect(vi.mocked(listSessions)).toHaveBeenCalledTimes(1)
  })

  it('shows the list live badge and keeps rows when the stream errors', async () => {
    const wrapper = await mountSessions()
    const badge = wrapper.find('[data-testid="sessions-live"]')
    // 连接未开：非实时
    expect(badge.text()).toBe('非实时')
    const es = MockEventSource.instances[0]
    es?.emitOpen()
    await flushPromises()
    expect(wrapper.find('[data-testid="sessions-live"]').text()).toBe('实时')
    es?.emitError()
    await flushPromises()
    // 断流：标记非实时，但已拉到的列表保留（EventSource 原生自动重连）
    expect(wrapper.find('[data-testid="sessions-live"]').text()).toBe('非实时')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(2)
  })

  it('labels historical attribution and shows the recorded agents without requesting a pipeline graph', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    expect(vi.mocked(getPipelineManifest)).not.toHaveBeenCalled()
    expect(vi.mocked(listPipelines)).not.toHaveBeenCalled()
    expect(MockEventSource.instances[1]?.url).toBe('/api/sessions/run-2/stream?delta=1') // [0] 是列表流
    const facts = wrapper.get('[data-testid="session-relationships"]')
    expect(facts.text()).toContain('历史记录声明的流水线：demo')
    expect(facts.findAll('button').map(button => button.text())).toEqual(['a', 'b'])
    expect(wrapper.find('[data-testid="cf-node"]').exists()).toBe(false)
    const summary = wrapper.find('[data-testid="session-summary"]')
    expect(summary.text()).toContain('1 完成')
    expect(summary.text()).toContain('1 运行中')
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
  })

  it('updates recorded status counts and timeline from live SSE frames', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    const es = MockEventSource.instances[1] // [0] 是挂载即建的全局列表流
    es?.emitFrame({ ...RUN2, nodeStates: { a: 'running', b: 'blocked' }, events: [...RUN2.events, { ts: T2 + 4_000, event: 'gate_wait', node: 'b' }] })
    await flushPromises()
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(5)
    const summary = wrapper.find('[data-testid="session-summary"]')
    expect(summary.text()).toContain('1 阻塞')
    expect(summary.text()).toContain('0 完成')
  })

  it('renders the event timeline and toggles the raw JSON on row click', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    const rows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(rows).toHaveLength(4)
    expect(rows[0]?.find('[data-testid="timeline-ts"]').text()).toMatch(/^\d{2}:\d{2}:\d{2}$/)
    expect(rows[0]?.text()).toContain('会话开始')
    expect(rows[1]?.find('[data-testid="timeline-node"]').text()).toBe('a')
    expect(rows[1]?.find('[data-testid="event-badge"]').text()).toBe('节点开始')
    // 未展开时无原始 JSON
    expect(wrapper.find('[data-testid="event-json"]').exists()).toBe(false)
    await rows[1]?.trigger('click')
    const json = wrapper.findAll('[data-testid="event-json"]')
    expect(json).toHaveLength(1)
    expect(json[0]?.text()).toContain('node_start')
    await rows[1]?.trigger('click')
    expect(wrapper.find('[data-testid="event-json"]').exists()).toBe(false)
  })

  it('keeps attribution unknown when an agent label matches a pipeline node', async () => {
    vi.mocked(listSessions).mockResolvedValue([HOOK_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue(PIPELINE_SUMMARIES)
    const wrapper = await mountSessions()
    await openSession(wrapper, 'hook-1', HOOK_RUN)
    expect(vi.mocked(getPipelineManifest)).not.toHaveBeenCalled()
    expect(vi.mocked(listPipelines)).not.toHaveBeenCalled()
    const facts = wrapper.get('[data-testid="session-relationships"]')
    expect(facts.findAll('button').map(button => button.text())).toEqual(['implement'])
    expect(facts.text()).not.toContain('feature-dev')
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(false)
  })

  it('filters by a recorded agent label without assigning unowned tools to a synthetic agent', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    const agents = wrapper.get('[data-testid="session-relationships"]').findAll('button')
    expect(agents.map(agent => agent.text())).toEqual(['research', 'implement'])
    await agents[0]!.trigger('click')
    const rows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('research')
    expect(wrapper.find('[data-testid="timeline-filter"]').text()).toContain('research')
    await wrapper.find('[data-testid="timeline-filter-clear"]').trigger('click')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(7)
  })

  // 「节点过滤 × 截断窗口」叠加：截断提示与窗口都作用于过滤后集合——
  // 提示计数必须是过滤后的实际条数，而非全量条数
  it('applies truncation to the filtered set with filtered counts in the notice', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_BIG_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-big', OBSERVE_BIG)
    // 无过滤：213 条 → 提示显示全量计数
    const notice = wrapper.find('[data-testid="timeline-truncated"]')
    expect(notice.text()).toContain('共 213 条事件')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(200)
    await wrapper.get('[data-testid="session-relationships"] button').trigger('click')
    expect(wrapper.find('[data-testid="timeline-truncated"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(2)
  })

  // 「节点过滤 × 展开 JSON」叠加：展开状态以绝对索引为键——过滤切换不得
  // 让已展开的原始 JSON 漂移到别的事件行上
  it('keeps expanded event JSON pinned to its event across node filtering', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    // 展开绝对索引 1（Read tool_start）
    const rows = () => wrapper.findAll('[data-testid="timeline-row"]')
    await rows()[1]!.trigger('click')
    expect(rows()[1]!.find('[data-testid="event-json"]').text()).toContain('src/a.ts')
    const research = wrapper.get('[data-testid="session-relationships"] button')
    // 过滤到 research（绝对索引 4）→ Read 行被隐藏，research 行未展开
    await research.trigger('click')
    const filtered = rows()
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.find('[data-testid="event-json"]').exists()).toBe(false)
    await research.trigger('click')
    expect(rows()[1]!.find('[data-testid="event-json"]').text()).toContain('src/a.ts')
  })

  it('renders tool badges with kind styling and meta summary lines', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    const rows = wrapper.findAll('[data-testid="timeline-row"]')
    // tool_start Read（file 类）：徽标带 data-tool-kind，摘要行显示 path
    const readStart = rows[1]!
    expect(readStart.find('[data-testid="event-badge"]').attributes('data-kind')).toBe('tool_start')
    expect(readStart.find('[data-testid="event-badge"]').attributes('data-tool-kind')).toBe('file')
    expect(readStart.find('[data-testid="timeline-meta"]').text()).toContain('src/a.ts')
    // 工具事件主行显示动作名称。
    expect(readStart.find('[data-testid="timeline-node"]').text()).toBe('读取文件')
    // tool_done：显示结束与动作，无参数摘要。
    const readDone = rows[2]!
    expect(readDone.find('[data-testid="event-badge"]').attributes('data-tool-kind')).toBe('file')
    expect(readDone.find('[data-testid="timeline-meta"]').exists()).toBe(false)
    // Bash → shell 类，摘要行显示 command
    const bash = rows[3]!
    expect(bash.find('[data-testid="event-badge"]').attributes('data-tool-kind')).toBe('shell')
    expect(bash.find('[data-testid="timeline-meta"]').text()).toContain('pnpm test')
    // 非 tool 事件不受影响
    expect(rows[0]!.find('[data-testid="event-badge"]').attributes('data-tool-kind')).toBeUndefined()
    expect(rows[4]!.find('[data-testid="timeline-meta"]').exists()).toBe(false)
  })

  it('shows shell purpose or a legacy preview with the recorded command in details', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    const command = `node -e "${'x'.repeat(191)}`
    await openSession(wrapper, 'obs-1', {
      ...OBSERVE_RUN,
      events: [
        ...OBSERVE_RUN.events,
        { ts: T2 + 700, event: 'tool_start', tool: 'bash', command, description: '检查目录来源' },
        { ts: T2 + 800, event: 'tool_start', tool: 'bash', command },
      ],
    })
    const rows = wrapper.findAll('[data-testid="timeline-row"]')
    const described = rows.at(-2)!
    const legacy = rows.at(-1)!
    expect(described.text()).toContain('检查目录来源')
    expect(described.text()).not.toContain('node -e')
    expect(legacy.text()).toContain('执行命令')
    expect(legacy.text()).toContain('node -e')
    expect(legacy.text()).not.toContain(command)
    expect(wrapper.get('[data-testid="now-doing"]').text()).toContain('执行命令')
    await legacy.trigger('keydown', { key: ' ' })
    expect(JSON.parse(legacy.get('[data-testid="event-json"]').text()).command).toBe(command)
  })

  it('keeps parallel tool results on their own row and leaves unpaired legacy records visible', async () => {
    vi.mocked(listSessions).mockResolvedValue([{ ...OBSERVE_SUMMARY, projectRoot: 'D:\\code\\RecastFlow' }])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', {
      ...OBSERVE_RUN, cli: 'opencode', events: [
        { ts: T2, event: 'session_start', cli: 'opencode', pipeline: '' },
        { ts: T2 + 1, event: 'tool_start', tool: 'read', callId: 'read-a', path: 'D:\\code\\RecastFlow\\src\\a.ts' },
        { ts: T2 + 2, event: 'tool_start', tool: 'read', callId: 'read-b', path: 'D:\\code\\RecastFlow\\src\\b.ts' },
        { ts: T2 + 3, event: 'tool_done', tool: 'read', callId: 'read-b' },
        { ts: T2 + 4, event: 'tool_done', tool: 'read', callId: 'read-a', status: 'failed' },
        { ts: T2 + 5, event: 'tool_done', tool: 'read' },
        { ts: T2 + 6, event: 'tool_start', tool: 'bash', callId: 'shell', command: 'pnpm test' },
        { ts: T2 + 1210, event: 'tool_done', tool: 'bash', callId: 'shell', status: 'failed', exitCode: 1 },
        { ts: T2 + 1211, event: 'session_end', status: 'done' },
      ],
    })
    const rows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(rows).toHaveLength(6)
    expect(rows[1]!.text()).toContain('失败')
    expect(rows[1]!.text()).toContain('src/a.ts')
    expect(rows[1]!.text()).not.toContain('RecastFlow')
    expect(rows[2]!.text()).toContain('已结束')
    expect(rows[2]!.text()).toContain('src/b.ts')
    expect(rows[3]!.text()).toContain('结束')
    expect(rows[4]!.text()).toContain('退出码 1')
    expect(rows[4]!.text()).toContain('1.2 秒')
    expect(rows[5]!.text()).toContain('本轮结束')
    await rows[1]!.trigger('click')
    expect(rows[1]!.get('[data-testid="event-json"]').text()).toContain('read-a')
    expect(rows[1]!.get('[data-testid="event-result-json"]').text()).toContain('failed')
  })

  it('collects touched files from tool_start paths, refreshed by SSE frames', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    const panel = wrapper.find('[data-testid="files-panel"]')
    expect(panel.exists()).toBe(true)
    expect(panel.get('summary').text()).toBe('涉及文件 · 2')
    // 去重保首现序：Read src/a.ts 先于 Write src/b.ts
    expect(panel.findAll('li').map(li => li.text())).toEqual(['src/a.ts', 'src/b.ts'])
    // SSE 帧追加新路径 → 面板实时刷新
    MockEventSource.instances.at(-1)?.emitFrame({
      ...OBSERVE_RUN,
      events: [...OBSERVE_RUN.events, { ts: T2 + 700, event: 'tool_start', tool: 'Edit', path: 'src/c.ts' }],
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="files-panel"]').findAll('li').map(li => li.text())).toEqual([
      'src/a.ts', 'src/b.ts', 'src/c.ts',
    ])
  })

  it('hides the files panel when the session touched no files', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="files-panel"]').exists()).toBe(false)
  })

  it('shows the current activity summary and the idle state, refreshed by SSE frames', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    // 最新事件是 tool_start Write → 进行中
    const doing = wrapper.find('[data-testid="now-doing"]')
    expect(doing.text()).toContain('正在做什么')
    expect(doing.text()).toContain('写入文件')
    expect(doing.text()).toContain('src/b.ts')
    // SSE 帧：Write 结束 → 空闲态
    const es = MockEventSource.instances.at(-1)
    es?.emitFrame({
      ...OBSERVE_RUN,
      events: [...OBSERVE_RUN.events, { ts: T2 + 700, event: 'tool_done', tool: 'Write' }],
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="now-doing"]').text()).toContain('空闲')
    // 再追加 tool_start Bash → 实时切回进行中
    es?.emitFrame({
      ...OBSERVE_RUN,
      events: [
        ...OBSERVE_RUN.events,
        { ts: T2 + 700, event: 'tool_done', tool: 'Write' },
        { ts: T2 + 800, event: 'tool_start', tool: 'Bash', command: 'pnpm lint' },
      ],
    })
    await flushPromises()
    const doing2 = wrapper.find('[data-testid="now-doing"]').text()
    expect(doing2).toContain('执行命令')
    expect(doing2).toContain('pnpm lint')
  })

  it('truncates the timeline to the most recent 200 events with a show-all toggle', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', {
      ...BIG_RUN2,
      events: [...BIG_RUN2.events, {
        ts: T2 + 99_000, event: 'token_usage', usageId: 'step-1', model: 'provider/model',
        tokens: { input: 10, output: 5, cacheRead: 20, cacheWrite: 0 },
      }],
    })
    expect(wrapper.get('[data-testid="session-token-usage"]').text()).toContain('35 Token')
    // 默认只渲染最近 200 条（客户端截断，数据源仍全量）
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(200)
    // 窗口对齐最新：末行是最后一条事件
    expect(wrapper.findAll('[data-testid="timeline-row"]')[199]?.text()).toContain('n-248')
    const notice = wrapper.find('[data-testid="timeline-truncated"]')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('共 250 条事件')
    expect(notice.text()).toContain('最近 200 条')
    // 「显示全部」→ 全量渲染，提示消失
    await wrapper.find('[data-testid="timeline-show-all"]').trigger('click')
    const all = wrapper.findAll('[data-testid="timeline-row"]')
    expect(all).toHaveLength(250)
    expect(all[0]?.text()).toContain('会话开始')
    expect(wrapper.find('[data-testid="timeline-truncated"]').exists()).toBe(false)
  })

  it('keeps the show-all expansion across SSE data refreshes', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', BIG_RUN2)
    await wrapper.find('[data-testid="timeline-show-all"]').trigger('click')
    // SSE 帧追加事件（数据刷新）不得重置展开状态——展开后新事件仍全量追加
    MockEventSource.instances[1]?.emitFrame({
      ...BIG_RUN2,
      events: [...BIG_RUN2.events, { ts: T2 + 99_000, event: 'node_done', node: 'b' }],
    })
    await flushPromises()
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(251)
    expect(wrapper.find('[data-testid="timeline-truncated"]').exists()).toBe(false)
  })

  it('shows no truncation notice when events fit within the limit', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(4)
    expect(wrapper.find('[data-testid="timeline-truncated"]').exists()).toBe(false)
  })

  it('returns to the truncated default when another session is opened', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', BIG_RUN2)
    await wrapper.find('[data-testid="timeline-show-all"]').trigger('click')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(250)
    // 展开是单会话的视图状态：切到另一个 >200 条会话回到默认截断
    await openSession(wrapper, 'run-1', BIG_RUN1)
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(200)
    expect(wrapper.find('[data-testid="timeline-truncated"]').exists()).toBe(true)
  })

})

describe('Sessions: deep link + combo filters + session tools', () => {
  it('applies URL filters and keeps them when opening a session', async () => {
    const wrapper = await mountSessionsAt('/sessions?q=run-1&cli=invalid')
    expect(wrapper.findAll('[data-testid="session-row"]')).toHaveLength(1)
    await wrapper.get('[data-testid="session-row"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="session-list-back"]').attributes('href')).toBe('/sessions?q=run-1')
    wrapper.unmount()
  })
  it('opens the detail directly from a /sessions/:id deep link', async () => {
    const wrapper = await mountSessionsAt('/sessions/run-2')
    expect(wrapper.find('.detail').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-filter"]').exists()).toBe(true)
    expect(MockEventSource.instances.some(es => es.url === '/api/sessions/run-2/stream?delta=1')).toBe(true)
  })

  it('keeps explicit relationship links scoped when opening a unique session without projectId', async () => {
    const anchor = { ...OBSERVE_SUMMARY, projectId: 'alpha', parentId: 'original' }
    const child = { ...SUMMARIES[0]!, id: 'child', parentId: anchor.id }
    vi.mocked(listSessions).mockResolvedValue([anchor, { ...child, projectId: 'alpha' }, { ...child, id: 'foreign', projectId: 'beta' }])
    const wrapper = await mountSessionsAt('/sessions/obs-1')
    // 深链挂载时详情流先于列表流建立——按 url 定位，而非实例序
    const es = MockEventSource.instances.find(inst => inst.url.includes('/sessions/obs-1/stream'))
    es?.emitOpen()
    es?.emitFrame({ ...OBSERVE_RUN, parentId: 'original' })
    await flushPromises()
    const facts = wrapper.get('[data-testid="session-relationships"]')
    expect(facts.findAll('a').map(link => link.attributes('href'))).toEqual([
      '/sessions/original?projectId=alpha', '/sessions/child?projectId=alpha',
    ])
  })

  it('filters the list by CLI, status, time window and keyword', async () => {
    const wrapper = await mountSessions()
    const rows = () => wrapper.findAll('[data-testid="session-row"]')
    expect(rows()).toHaveLength(2)

    // CLI 过滤：run-2 是 claude-code，run-1 cli 为 null
    await chooseOption(wrapper.get('[data-testid="session-filter-cli"]'), 'claude-code')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.text()).toContain('run-2')
    await chooseOption(wrapper.get('[data-testid="session-filter-cli"]'), '全部')

    // 状态过滤：run-1 节点 failed
    await chooseOption(wrapper.get('[data-testid="session-filter-status"]'), '失败')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.text()).toContain('run-1')
    await chooseOption(wrapper.get('[data-testid="session-filter-status"]'), '全部')

    // 时间窗：两个 fixture 都在「最近 1 小时」外（T1/T2 为固定历史时刻）
    await chooseOption(wrapper.get('[data-testid="session-filter-window"]'), '最近 1 小时')
    expect(rows()).toHaveLength(0)
    await chooseOption(wrapper.get('[data-testid="session-filter-window"]'), '全部')

    // 关键字：命中 pipeline 名（demo）与 id（run-1）
    await wrapper.find('[data-testid="session-filter-keyword"]').setValue('demo')
    expect(rows()).toHaveLength(1)
    await wrapper.find('[data-testid="session-filter-keyword"]').setValue('run-1')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.text()).toContain('run-1')
    await wrapper.find('[data-testid="session-filter-keyword"]').setValue('zzz-none')
    expect(rows()).toHaveLength(0)
  })

  it('copies the session id to the clipboard with a toast confirmation', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    try {
      const wrapper = await mountSessions()
      await openSession(wrapper, 'run-2', RUN2)
      await wrapper.find('[data-testid="copy-session-id"]').trigger('click')
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith('run-2')
      // AppToast teleport 到 body（本测试不挂 App 壳）——断言 toast 单例状态
      const { toasts } = useToast()
      expect(toasts.value.some(t => t.kind === 'success' && t.message.includes('run-2'))).toBe(true)
    } finally {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard
    }
  })

  it('exports the session events as a JSONL download', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      const wrapper = await mountSessions()
      await openSession(wrapper, 'run-2', RUN2)
      await wrapper.find('[data-testid="export-jsonl"]').trigger('click')
      await flushPromises()
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock')
      expect(clickSpy).toHaveBeenCalledTimes(1)
      // 提示导出条数（toast 单例状态；渲染层由 App 壳的 AppToast 承担）
      const { toasts } = useToast()
      expect(toasts.value.some(t => t.message.includes('4'))).toBe(true)
    } finally {
      clickSpy.mockRestore()
      delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
      delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })

  it('toggles auto-follow for the timeline viewport', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    const follow = wrapper.find('[data-testid="auto-follow"]')
    expect(follow.attributes('aria-pressed')).toBe('true')
    await follow.trigger('click')
    expect(wrapper.find('[data-testid="auto-follow"]').attributes('aria-pressed')).toBe('false')
    await wrapper.find('[data-testid="auto-follow"]').trigger('click')
    expect(wrapper.find('[data-testid="auto-follow"]').attributes('aria-pressed')).toBe('true')
  })
})
