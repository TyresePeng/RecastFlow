/**
 * Sessions 运行视图组件测试：api client 全 mock（保留真实 ApiError）、
 * EventSource 以 stubGlobal 注入 mock 类（composable 缺省参数读
 * window.EventSource）、memory history + push spy（固化跳画布断言）。
 * 覆盖列表渲染/过滤、详情只读画布节点数、nodeStates → 状态 class 映射、
 * SSE 帧驱动状态变化、事件时间线渲染与展开、pipeline 缺失/DSL 失效降级
 * banner、观察流画布与节点过滤联动、固化为流程（按钮可见性/面板交互/
 * 载荷/跳转/409 错误条 + confirm 在途切会话不跳转的迟到守卫）。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { ApiError, createPipeline, getHealth, getPipeline, getTokenUsage, listPipelines, listProjects, listSessions, type PipelineDetail, type PipelineSummary, type SessionSummary } from '../lib/api'
import { captureToPipeline } from '@recastflow/core'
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
  getPipeline: vi.fn(),
  createPipeline: vi.fn(),
}))

// Vue Flow 在 jsdom 下依赖 ResizeObserver（jsdom 未实现）——桩掉尺寸观测
window.ResizeObserver = window.ResizeObserver ?? class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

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

const DEMO_YAML = [
  'apiVersion: caesarflow/v1',
  'name: demo',
  'targets: [claude-code]',
  'nodes:',
  '  - id: a',
  '    type: agent',
  '    template: spec-writer',
  '  - id: b',
  '    type: command',
  '    command: echo hi',
  'edges:',
  '  - [a, b]',
].join('\n')

const OTHER_YAML = [
  'apiVersion: caesarflow/v1',
  'name: other',
  'targets: [claude-code]',
  'nodes:',
  '  - id: only',
  '    type: gate',
  '    mode: human',
].join('\n')

const DETAILS: Record<string, PipelineDetail> = {
  demo: { yaml: DEMO_YAML, name: 'demo' },
  other: { yaml: OTHER_YAML, name: 'other' },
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

/** 节点名含空格的观察会话（固化警告展示用）：capture 会 sanitize 并告警。 */
const OBSERVE_SANITIZE_SUMMARY: SessionSummary = {
  id: 'obs-san', pipeline: '', cli: 'claude-code', startedAt: T2, nodeStates: {},
}

const OBSERVE_SANITIZE_RUN: SessionRun = {
  id: 'obs-san',
  pipeline: '',
  cli: 'claude-code',
  startedAt: T2,
  nodeStates: {},
  events: [
    { ts: T2, event: 'session_start', pipeline: '', cli: 'claude-code' },
    { ts: T2 + 100, event: 'node_start', node: 'Review Code' },
  ],
}

/** 大写/下划线混合的会话 id（合法 [A-Za-z0-9_-]）：建议名 sanitize 钉死用。 */
const OBSERVE_UPPER_SUMMARY: SessionSummary = {
  id: 'OBS1_ABCXYZ9', pipeline: '', cli: 'opencode', startedAt: T1, nodeStates: {},
}

const OBSERVE_UPPER_RUN: SessionRun = {
  id: 'OBS1_ABCXYZ9',
  pipeline: '',
  cli: 'opencode',
  startedAt: T1,
  nodeStates: {},
  events: [
    { ts: T1, event: 'session_start', pipeline: '', cli: 'opencode' },
  ],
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

/** feature-dev 同构 yaml（节点含 implement）——推断命中目标。 */
const FEATURE_YAML = [
  'apiVersion: caesarflow/v1',
  'name: feature-dev',
  'targets: [claude-code]',
  'nodes:',
  '  - id: implement',
  '    type: agent',
  '    template: task-implementer',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  'edges:',
  '  - [implement, review]',
].join('\n')

/** 同样含 implement 节点的第二个 pipeline——制造多候选歧义。 */
const FEATURE2_YAML = FEATURE_YAML.replace('name: feature-dev', 'name: feature-dev-2')

const FEATURE_DETAILS: Record<string, PipelineDetail> = {
  'feature-dev': { yaml: FEATURE_YAML, name: 'feature-dev' },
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
  vi.mocked(getPipeline).mockReset().mockImplementation(async (name: string) => DETAILS[name] as PipelineDetail)
  vi.mocked(createPipeline).mockReset().mockResolvedValue({ file: 'pipelines/draft.cf.yaml', name: 'draft' })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** mountSessions 建立的 router push spy（模块级持有，供跳转断言）。类型从
 * Router['push'] 推导——与 spyOn 产物逐字一致（裸 MockInstance 默认签名
 * 的参数逆变与 push 的具体参数类型不兼容）。 */
let pushSpy: MockInstance<Router['push']> | undefined

async function mountSessions() {
  // Sessions 的详情选中以路由参数为唯一事实源（/sessions/:id 深链契约）——
  // memory history + call-through push spy：点行真导航到详情路由（组件复用，
  // 路由参数驱动 selectedId），同时保留 push 调用断言能力
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/pipelines/:name', component: Blank },
      { path: '/sessions', component: Sessions },
      { path: '/sessions/:id', component: Sessions },
    ],
  })
  pushSpy = vi.spyOn(router, 'push')
  const wrapper = mount(Sessions, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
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
  pushSpy = vi.spyOn(router, 'push')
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

  it('opens a read-only canvas with status classes mapped from nodeStates', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    expect(vi.mocked(getPipeline)).toHaveBeenCalledWith('demo')
    expect(MockEventSource.instances[1]?.url).toBe('/api/sessions/run-2/stream?delta=1') // [0] 是列表流
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    expect(nodes).toHaveLength(2)
    expect(nodes[0]?.classes()).toContain('status-done')
    expect(nodes[1]?.classes()).toContain('status-running')
    const summary = wrapper.find('[data-testid="session-summary"]')
    expect(summary.text()).toContain('1 完成')
    expect(summary.text()).toContain('1 运行中')
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
  })

  it('applies live SSE frames to node classes and the header summary', async () => {
    const wrapper = await mountSessions()
    await openSession(wrapper, 'run-2', RUN2)
    const es = MockEventSource.instances[1] // [0] 是挂载即建的全局列表流
    es?.emitFrame({ ...RUN2, nodeStates: { a: 'running', b: 'blocked' }, events: [...RUN2.events, { ts: T2 + 4_000, event: 'gate_wait', node: 'b' }] })
    await flushPromises()
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    expect(nodes[0]?.classes()).toContain('status-running')
    expect(nodes[1]?.classes()).toContain('status-blocked')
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

  it('degrades to timeline-only with a banner when the pipeline is missing', async () => {
    const wrapper = await mountSessions()
    vi.mocked(getPipeline).mockRejectedValue(new ApiError(404, 'pipeline not found'))
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-degraded"]').text()).toContain('pipeline not found')
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(0)
    // 时间线仍可用（数据来自 SSE 帧）
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(4)
  })

  it('degrades when the pipeline yaml fails to load (broken DSL)', async () => {
    const wrapper = await mountSessions()
    vi.mocked(getPipeline).mockResolvedValue({ yaml: 'foo: [unclosed', name: 'demo' })
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(0)
  })

  it('uses the other pipeline DSL when a different session is opened', async () => {
    const wrapper = await mountSessions()
    const row = wrapper.findAll('[data-testid="session-row"]').find(el => el.text().includes('run-1'))
    await row?.trigger('click')
    await flushPromises()
    expect(vi.mocked(getPipeline)).toHaveBeenCalledWith('other')
    MockEventSource.instances[1]?.emitOpen() // [0] 是挂载即建的全局列表流
    MockEventSource.instances[1]?.emitFrame({
      id: 'run-1', pipeline: 'other', cli: null, startedAt: T1, nodeStates: { only: 'failed' }, events: [],
    })
    await flushPromises()
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="cf-node"]')[0]?.classes()).toContain('status-failed')
  })

  it('infers the pipeline from node names when the session has no attribution (hook source)', async () => {
    vi.mocked(listSessions).mockResolvedValue([HOOK_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue(PIPELINE_SUMMARIES)
    vi.mocked(getPipeline).mockReset().mockImplementation(async (name: string) =>
      DETAILS[name] ?? FEATURE_DETAILS[name] as PipelineDetail)
    const wrapper = await mountSessions()
    await openSession(wrapper, 'hook-1', HOOK_RUN)
    // 反推命中 feature-dev → 画布渲染（而非降级时间线）
    expect(vi.mocked(getPipeline)).toHaveBeenCalledWith('feature-dev')
    expect(wrapper.find('[data-testid="session-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="inferred-hint"]').text()).toContain('feature-dev')
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    expect(nodes).toHaveLength(2)
    expect(nodes[0]?.classes()).toContain('status-running')
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
  })

  it('falls back to the observe canvas when node names match multiple pipelines (ambiguous)', async () => {
    vi.mocked(listSessions).mockResolvedValue([HOOK_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([
      ...PIPELINE_SUMMARIES,
      { file: 'feature-dev-2.cf.yaml', name: 'feature-dev-2', valid: true, nodes: 2, targets: ['claude-code'] },
    ])
    vi.mocked(getPipeline).mockReset().mockImplementation(async (name: string) =>
      DETAILS[name] ?? FEATURE_DETAILS[name] ?? ({ yaml: FEATURE2_YAML, name } as PipelineDetail))
    const wrapper = await mountSessions()
    await openSession(wrapper, 'hook-1', HOOK_RUN)
    // 两个候选都含 implement 节点 → 唯一命中失败 → 观察流画布兜底（时间线-only 升级）
    expect(wrapper.find('[data-testid="session-canvas"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="observe-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
    // 时间线仍可用
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(1)
  })

  it('renders the observe canvas for observer sessions with status classes', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([]) // 无 pipeline 可反推 → 观察流画布
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    const wrap = wrapper.find('[data-testid="observe-canvas"]')
    expect(wrap.exists()).toBe(true)
    expect(wrap.text()).toContain('观察到的流程')
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    expect(nodes).toHaveLength(3) // main + research + implement（首现链）
    // main 无节点状态 → pending 灰；其余来自 nodeStates
    expect(nodes[0]?.classes()).toContain('status-pending')
    expect(nodes[1]?.classes()).toContain('status-done')
    expect(nodes[2]?.classes()).toContain('status-running')
    // DSL 画布不渲染（互斥）
    expect(wrapper.find('[data-testid="session-canvas"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="inferred-hint"]').exists()).toBe(false)
  })

  it('filters the timeline by the clicked observe node', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    // 点击 agent 节点 research → 时间线只剩该节点的事件
    await nodes[1]!.trigger('click')
    let rows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('research')
    expect(wrapper.find('[data-testid="timeline-filter"]').text()).toContain('research')
    // 点击 main → tool 事件可见（hooks v2 的 tool 事件无 subagent 归属，全归 main）
    await nodes[0]!.trigger('click')
    rows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(rows).toHaveLength(4) // Read/Bash/Write 的 tool_start + Read 的 tool_done
    expect(rows[0]?.find('[data-testid="event-badge"]').text()).toBe('开始')
    expect(wrapper.find('[data-testid="timeline-filter"]').text()).toContain('main')
    // 再次点击 main → 清除过滤，全量时间线恢复
    await nodes[0]!.trigger('click')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(7)
    expect(wrapper.find('[data-testid="timeline-filter"]').exists()).toBe(false)
    // 过滤条上的清除按钮同样生效
    await nodes[1]!.trigger('click')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(1)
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
    let notice = wrapper.find('[data-testid="timeline-truncated"]')
    expect(notice.text()).toContain('共 213 条事件')
    expect(wrapper.findAll('[data-testid="timeline-row"]')).toHaveLength(200)
    // 过滤到 main（210 条 tool 事件）：提示计数切换为过滤后数量，窗口取
    // 过滤集合的末尾 200 条（末行是最后一条 tool 事件）
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    await nodes[0]!.trigger('click')
    notice = wrapper.find('[data-testid="timeline-truncated"]')
    expect(notice.text()).toContain('共 210 条事件')
    const filteredRows = wrapper.findAll('[data-testid="timeline-row"]')
    expect(filteredRows).toHaveLength(200)
    expect(filteredRows[199]?.text()).toContain('cmd-209')
    // 过滤到 agent-a（仅 node_start/node_done 两条）：远低于上限，提示消失
    await nodes[1]!.trigger('click')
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
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    // 过滤到 research（绝对索引 4）→ Read 行被隐藏，research 行未展开
    await nodes[1]!.trigger('click')
    const filtered = rows()
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.find('[data-testid="event-json"]').exists()).toBe(false)
    // 过滤到 main（tool 事件集合）→ Read 行（绝对索引 1）重新可见且展开
    // 内容不错位（仍在 Read 事件上，未漂移到 Bash 等别的行）
    await nodes[0]!.trigger('click')
    const mainRows = rows()
    expect(mainRows).toHaveLength(4)
    expect(mainRows[0]!.find('[data-testid="event-json"]').exists()).toBe(true)
    expect(mainRows[0]!.find('[data-testid="event-json"]').text()).toContain('src/a.ts')
    for (let i = 1; i < mainRows.length; i++) {
      expect(mainRows[i]!.find('[data-testid="event-json"]').exists()).toBe(false)
    }
    // 清除过滤 → 展开状态跨过滤切换保留
    await nodes[0]!.trigger('click')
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

  it('ignores a stale pipeline load when the user switches sessions mid-flight', async () => {
    const wrapper = await mountSessions()
    let resolveDemo: (v: PipelineDetail) => void = () => {}
    vi.mocked(getPipeline).mockReset().mockImplementation((name: string) => {
      if (name === 'demo') return new Promise<PipelineDetail>((resolve) => { resolveDemo = resolve })
      return Promise.resolve(DETAILS.other as PipelineDetail)
    })
    // 打开 run-2（demo 的加载挂起）→ 立即切到 run-1（other 立即返回）
    const row2 = wrapper.findAll('[data-testid="session-row"]').find(el => el.text().includes('run-2'))
    await row2?.trigger('click')
    const row1 = wrapper.findAll('[data-testid="session-row"]').find(el => el.text().includes('run-1'))
    await row1?.trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
    // 迟到的 demo 响应不得覆盖当前会话的画布
    resolveDemo(DETAILS.demo as PipelineDetail)
    await flushPromises()
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(false)
  })

  // ———— 固化为流程（Plan 6 Task 7）：观察会话 → pipeline 草稿 → 画布 ————

  it('shows the capture button only for observe sessions and resets the panel on session switch', async () => {
    // 初始列表需同时含两类会话（列表来自挂载时的首拉，中途改 mock 不生效）
    vi.mocked(listSessions).mockResolvedValue([...SUMMARIES, OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([]) // obs-1 反推无候选 → 观察流画布
    const wrapper = await mountSessions()
    // 有归属会话（DSL 画布）：无按钮
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(false)
    // 观察会话（观察流画布）：按钮在场
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(true)
    // 展开面板后切回有归属会话：面板随会话切换重置（不跨会话残留）
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    expect(wrapper.find('[data-testid="capture-panel"]').exists()).toBe(true)
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="capture-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(false)
  })

  it('hides the capture button for degraded and inferred DSL canvases of unattributed sessions', async () => {
    // 反推命中（hook-1 唯一候选）→ DSL 画布 → 无按钮（有 pipeline 就不需要固化）
    vi.mocked(listSessions).mockResolvedValue([...SUMMARIES, HOOK_SUMMARY])
    const wrapper = await mountSessions()
    vi.mocked(listPipelines).mockResolvedValue(PIPELINE_SUMMARIES)
    vi.mocked(getPipeline).mockReset().mockImplementation(async (name: string) =>
      DETAILS[name] ?? FEATURE_DETAILS[name] as PipelineDetail)
    await openSession(wrapper, 'hook-1', HOOK_RUN)
    expect(wrapper.find('[data-testid="session-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(false)
    // 有归属但 DSL 降级（pipeline 404 → 时间线-only）：同样无按钮——
    // 固化入口只属于"图从观察生长"的观察流画布
    vi.mocked(getPipeline).mockRejectedValue(new ApiError(404, 'pipeline not found'))
    await openSession(wrapper, 'run-2', RUN2)
    expect(wrapper.find('[data-testid="session-degraded"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(false)
  })

  it('opens the capture panel with a sanitized suggested name and shows sanitize warnings', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SANITIZE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-san', OBSERVE_SANITIZE_RUN)
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    const panel = wrapper.find('[data-testid="capture-panel"]')
    expect(panel.exists()).toBe(true)
    // 建议名：observed- + 会话 id（obs-san 已合规，≤ 8 字符原样保留）
    expect((wrapper.find('[data-testid="capture-name"]').element as HTMLInputElement).value).toBe('observed-obs-san')
    // sanitize 警告随面板展示（节点名 "Review Code" → review-code）
    const warnings = wrapper.find('[data-testid="capture-warnings"]')
    expect(warnings.exists()).toBe(true)
    expect(warnings.text()).toContain('node "Review Code" sanitized to "review-code"')
    // 非法名称 → 即时提示 + 确认禁用（不发请求）
    await wrapper.find('[data-testid="capture-name"]').setValue('Bad Name!')
    expect(wrapper.find('[data-testid="capture-name-hint"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="capture-confirm"]').attributes('disabled')).toBeDefined()
    expect(vi.mocked(createPipeline)).not.toHaveBeenCalled()
  })

  it('suggests a lowercased sanitized 8-char name for hook-style session ids', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_UPPER_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'OBS1_ABCXYZ9', OBSERVE_UPPER_RUN)
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    // OBS1_ABCXYZ9 → lowercase → '_'/'大写' 归一 → 截 8 字符：observed-obs1-abc
    expect((wrapper.find('[data-testid="capture-name"]').element as HTMLInputElement).value).toBe('observed-obs1-abc')
  })

  it('creates the draft pipeline with capture yaml and navigates to the canvas', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    expect(wrapper.find('[data-testid="capture-error"]').exists()).toBe(false)
    await wrapper.find('[data-testid="capture-confirm"]').trigger('click')
    await flushPromises()
    // 请求载荷：name 保留建议名；yaml 与 core captureToPipeline 产物逐字一致
    const call = vi.mocked(createPipeline).mock.calls[0]?.[0]
    expect(call?.name).toBe('observed-obs-1')
    expect(call?.yaml).toBe(captureToPipeline(OBSERVE_RUN.events, { name: 'observed-obs-1' }).yaml)
    // 成功 → 跳画布编辑草稿
    expect(pushSpy).toHaveBeenCalledWith('/pipelines/observed-obs-1')
    expect(wrapper.find('[data-testid="capture-error"]').exists()).toBe(false)
  })

  it('shows an error bar and stays on the page when the draft name conflicts (409)', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    vi.mocked(createPipeline).mockRejectedValue(new ApiError(409, 'pipeline already exists'))
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    await wrapper.find('[data-testid="capture-confirm"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="capture-error"]').text()).toContain('名称已存在')
    // 409 冲突不得跳画布（点行打开详情的导航不算）
    expect(pushSpy).not.toHaveBeenCalledWith('/pipelines/observed-obs-1')
    // 面板保持展开（错误就地展示，可改名重试）
    expect(wrapper.find('[data-testid="capture-panel"]').exists()).toBe(true)
  })

  it('does not navigate when the user switches sessions while a capture confirm is in flight', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY, ...SUMMARIES])
    vi.mocked(listPipelines).mockResolvedValue([])
    let resolveCreate: (v: { file: string; name: string }) => void = () => {}
    vi.mocked(createPipeline).mockImplementation(
      () => new Promise((resolve) => { resolveCreate = resolve }),
    )
    const wrapper = await mountSessions()
    await openSession(wrapper, 'obs-1', OBSERVE_RUN)
    await wrapper.find('[data-testid="capture-button"]').trigger('click')
    await wrapper.find('[data-testid="capture-confirm"]').trigger('click')
    // confirm 在途切到有归属会话：迟到成功不得 router.push 拽走用户
    const row = wrapper.findAll('[data-testid="session-row"]').find(el => el.text().includes('run-2'))
    await row?.trigger('click')
    await flushPromises()
    resolveCreate({ file: 'pipelines/observed-obs-1.cf.yaml', name: 'observed-obs-1' })
    await flushPromises()
    expect(vi.mocked(createPipeline)).toHaveBeenCalledTimes(1)
    // 迟到成功不得把用户拽去画布（点行切换会话的路由 push 属正常导航，不算）
    expect(pushSpy).not.toHaveBeenCalledWith('/pipelines/observed-obs-1')
    // 面板随切会话收起（路由切换重置），无跨会话错误残留
    expect(wrapper.find('[data-testid="capture-panel"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="capture-error"]').exists()).toBe(false)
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
    vi.mocked(listPipelines).mockResolvedValue(PIPELINE_SUMMARIES)
    const wrapper = await mountSessionsAt('/sessions/run-2')
    // 列表 REST 落地后：详情区由路由参数驱动渲染，画布走 demo DSL
    expect(wrapper.find('.detail').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-filter"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="session-canvas"]').exists()).toBe(true)
    expect(vi.mocked(getPipeline)).toHaveBeenCalledWith('demo')
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(2)
  })

  it('shows the observe canvas for an unattributed session opened via deep link', async () => {
    vi.mocked(listSessions).mockResolvedValue([OBSERVE_SUMMARY])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountSessionsAt('/sessions/obs-1')
    // 深链挂载时详情流先于列表流建立——按 url 定位，而非实例序
    const es = MockEventSource.instances.find(inst => inst.url.includes('/sessions/obs-1/stream'))
    es?.emitOpen()
    es?.emitFrame(OBSERVE_RUN)
    await flushPromises()
    expect(wrapper.find('[data-testid="observe-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="capture-button"]').exists()).toBe(true)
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
