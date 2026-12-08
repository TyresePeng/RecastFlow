/**
 * Overview 概览页组件测试：api client 全 mock + 列表流 mock EventSource。
 * 覆盖聚合卡片计数（项目/运行中/阻塞/失败/今日会话/流程）、CLI 分布、
 * 最近会话深链、零数据引导与多项目流程合并降级。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import {
  getHealth,
  getSkillUsage,
  getTokenUsage,
  listPipelines,
  listProjects,
  listSessions,
  type PipelineSummary,
  type ProjectSummary,
  type SessionSummary,
} from '../lib/api'
import Overview from './Overview.vue'
import { chooseOption } from '../components/ui/pickerTestUtils'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  getHealth: vi.fn(),
  getSkillUsage: vi.fn(),
  getTokenUsage: vi.fn(),
  listSessions: vi.fn(),
  listProjects: vi.fn(),
  listPipelines: vi.fn(),
}))

window.ResizeObserver = window.ResizeObserver ?? class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** EventSource 桩：列表流连接后不推帧（REST 快照足够断言）。 */
class MockEventSource {
  static instances: MockEventSource[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }
  close(): void {
    // no-op
  }
}

const T_TODAY = new Date().setHours(9, 0, 0, 0)
const T_OLD = new Date(2025, 0, 1).getTime()

const PROJECTS: ProjectSummary[] = [
  { id: 'main', path: '/work/main', valid: true },
  { id: 'beta', path: '/work/beta', valid: false },
]

const SESSIONS: SessionSummary[] = [
  { id: 's-running', pipeline: 'demo', cli: 'claude-code', startedAt: T_TODAY, nodeStates: { a: 'done', b: 'running' } },
  { id: 's-failed', pipeline: 'demo', cli: 'opencode', startedAt: T_TODAY, nodeStates: { a: 'failed' } },
  { id: 's-blocked', pipeline: '', cli: null, startedAt: T_OLD, nodeStates: { a: 'blocked' } },
]

const MAIN_PIPELINES: PipelineSummary[] = [
  { file: 'demo.cf.yaml', name: 'demo', valid: true, nodes: 2, targets: ['claude-code'] },
]
const BETA_PIPELINES: PipelineSummary[] = [
  { file: 'broken.cf.yaml', name: 'broken', valid: false },
]

async function mountOverview(): Promise<ReturnType<typeof mount>> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Overview },
      { path: '/pipelines', component: { template: '<div />' } },
      { path: '/sessions', component: { template: '<div />' } },
      { path: '/sessions/:id', component: { template: '<div />' } },
      { path: '/skills', component: { template: '<div />' } },
    ],
  })
  const wrapper = mount(Overview, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  MockEventSource.instances = []
  vi.stubGlobal('EventSource', MockEventSource)
  vi.mocked(getHealth).mockReset().mockResolvedValue({ ok: true, pid: 1, version: 'test' })
  vi.mocked(getSkillUsage).mockReset().mockResolvedValue({ skills: [], daily: {} })
  vi.mocked(getTokenUsage).mockReset().mockResolvedValue({
    totals: { input: 0, output: 0, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 0, requests: 0 },
    daily: [], models: [], sessions: [],
  })
  vi.mocked(listSessions).mockReset().mockResolvedValue(SESSIONS)
  vi.mocked(listProjects).mockReset().mockResolvedValue(PROJECTS)
  vi.mocked(listPipelines).mockReset().mockImplementation(async (options?: { projectId?: string }) =>
    options?.projectId === 'beta' ? BETA_PIPELINES : MAIN_PIPELINES,
  )
})

describe('Overview', () => {
  it('links to session token usage without loading the report on the overview', async () => {
    vi.mocked(getHealth).mockResolvedValue({ ok: true, pid: 1, version: 'test', scope: 'global' })
    const wrapper = await mountOverview()
    try {
      expect(wrapper.get('[data-testid="overview-token-link"]').attributes('href')).toBe('/sessions?tab=tokens')
      expect(wrapper.find('[aria-label="Token 消耗"]').exists()).toBe(false)
      expect(getTokenUsage).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })
  it('shows lower-ranked skills on the next page and resets the ranking on filter changes', async () => {
    const skills = Array.from({ length: 6 }, (_, i) => ({
      name: `skill-${i + 1}`, calls: 6 - i, confirmedLoads: 0, daily: {}, sessions: [],
    }))
    vi.mocked(getHealth).mockResolvedValue({ ok: true, pid: 1, version: 'test', scope: 'global' })
    vi.mocked(getSkillUsage).mockImplementation(async ({ days }) => ({ skills: days === '30' ? skills.slice(0, 5) : skills, daily: {} }))
    const wrapper = await mountOverview()
    try {
      const pager = '[aria-label="技能排行分页"]'
      expect(wrapper.findAll('.rank-entry')).toHaveLength(5)
      await wrapper.get(`${pager} button:last-child`).trigger('click')
      expect(wrapper.findAll('.rank-index').map(row => row.text())).toEqual(['6'])
      expect(wrapper.get(`${pager} button:last-child`).attributes()).toHaveProperty('disabled')
      await wrapper.get('.rank-entry').trigger('click')
      expect(wrapper.get('[aria-label="趋势图技能"]').text()).toBe('skill-6')
      await chooseOption(wrapper.get('[aria-label="技能统计时间"]'), '近 30 天')
      await flushPromises()
      expect(wrapper.get('.rank-index').text()).toBe('1')
      expect(wrapper.find(pager).exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('renders aggregate cards from projects, sessions and merged pipelines', async () => {
    const wrapper = await mountOverview()
    expect(wrapper.find('[data-testid="overview-projects"]').text()).toBe('2')
    expect(wrapper.find('[data-testid="overview-running"]').text()).toBe('1')
    expect(wrapper.find('[data-testid="overview-blocked"]').text()).toBe('1')
    expect(wrapper.find('[data-testid="overview-failed"]').text()).toBe('1')
    // 今日会话：两条 T_TODAY（阻塞会话是历史时间不计）
    expect(wrapper.find('[data-testid="overview-today"]').text()).toBe('2')
    // 流程：跨项目合并，仅计 valid
    expect(wrapper.find('[data-testid="overview-pipelines"]').text()).toBe('1')
  })

  it('shows the CLI distribution sorted by count', async () => {
    const wrapper = await mountOverview()
    const rows = wrapper.findAll('[data-testid="overview-cli-dist"] li')
    expect(rows.map(r => r.text())).toEqual(['claude-code1', 'opencode1', '未知1'])
  })

  it('excludes explicitly linked subagents from today and recent main sessions', async () => {
    vi.mocked(listSessions).mockResolvedValue([...SESSIONS,
      { ...SESSIONS[0]!, id: 'background-child', parentId: 's-running' },
    ])
    const wrapper = await mountOverview()
    expect(wrapper.get('[data-testid="overview-today"]').text()).toBe('2')
    expect(wrapper.get('[data-testid="overview-recent"]').text()).not.toContain('background-child')
  })

  it('links recent sessions to their /sessions/:id deep link', async () => {
    const wrapper = await mountOverview()
    const rows = wrapper.findAll('[data-testid="overview-recent"] li')
    expect(rows).toHaveLength(3)
    const first = rows[0]
    expect(first?.find('a').attributes('href')).toBe('/sessions/s-running')
    expect(first?.text()).toContain('demo')
    expect(first?.find('[data-testid="status-badge"]').text()).toBe('运行中')
    // 无归属会话显示观察流标记
    const observed = rows.find(r => r.text().includes('s-blocked'))
    expect(observed?.text()).toContain('（观察流）')
  })

  it('shows the zero-config onboarding state when there is no data', async () => {
    vi.mocked(listSessions).mockResolvedValue([])
    vi.mocked(listProjects).mockResolvedValue([])
    vi.mocked(listPipelines).mockResolvedValue([])
    const wrapper = await mountOverview()
    expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="empty-state"]').text()).toContain('直接在任意项目里打开')
  })

  it('degrades gracefully when one project fails to load pipelines', async () => {
    vi.mocked(listPipelines).mockRejectedValue(new Error('boom'))
    const wrapper = await mountOverview()
    // 单项目失败不拖垮整页：卡片仍在，流程数降为 0 并注明部分失败
    const pipelineCard = wrapper.find('[data-testid="overview-pipelines"]').element.parentElement ?? null
    expect(wrapper.find('[data-testid="overview-pipelines"]').text()).toBe('0')
    expect(pipelineCard?.textContent).toContain('部分项目加载失败')
  })
})
