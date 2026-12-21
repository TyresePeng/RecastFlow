/**
 * App 壳集成测试（工作台版）：真路由（memory history）+ 挂载计数 stub 视图，
 * 钉住「切换项目 → activateProject 调用 → 当前视图 remount」链路——视图按
 * "挂载时锁定 pipeline"编写加载链，remount 即等价于全量重载（epoch 机制
 * 的行为契约）；同时回归 route.fullPath 导航 remount 语义不被破坏。
 * 另覆盖侧栏导航链接、主题三态循环与连接状态探针。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, onMounted } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { activateProject, getHealth, listProjects, type ProjectSummary } from './lib/api'
import { setTheme } from './composables/useTheme'
import App from './App.vue'
import { chooseOption } from './components/ui/pickerTestUtils'

vi.mock('./lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('./lib/api')>()),
  listProjects: vi.fn(),
  activateProject: vi.fn(),
  getHealth: vi.fn(),
}))

/** 挂载计数 stub：router-view 内的视图每次 remount 都会重新走 onMounted。 */
let viewMounts = 0
const CountingView = defineComponent({
  name: 'CountingView',
  setup() {
    onMounted(() => {
      viewMounts++
    })
    return () => h('div', { 'data-testid': 'stub-view' }, 'view')
  },
})

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: CountingView },
      { path: '/pipelines', component: CountingView },
      { path: '/pipelines/:name', component: CountingView },
      { path: '/sessions', component: CountingView },
      { path: '/sessions/:id', component: CountingView },
      { path: '/runs', component: CountingView },
      { path: '/skills', component: CountingView },
    ],
  })
}

const SINGLE: ProjectSummary[] = [{ id: 'main', path: '/work/main', valid: true }]

const MULTI: ProjectSummary[] = [
  { id: 'main', path: '/work/main', valid: true },
  { id: 'beta', path: '/work/beta', valid: true },
]

async function mountApp(projects: ProjectSummary[]) {
  vi.mocked(listProjects).mockResolvedValue(projects)
  const router = makeRouter()
  const wrapper = mount(App, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

beforeEach(() => {
  viewMounts = 0
  vi.mocked(listProjects).mockReset()
  vi.mocked(getHealth).mockReset().mockResolvedValue({ ok: true, pid: 1, version: '0.0.0-test' })
  vi.mocked(activateProject).mockReset().mockResolvedValue(undefined)
  setTheme('system')
  document.documentElement.dataset.theme = 'light'
})

afterEach(() => {
  setTheme('system')
})

describe('App shell', () => {
  it('renders the sidebar nav with logo and route links', async () => {
    const { wrapper } = await mountApp(MULTI)
    expect(wrapper.find('[data-testid="nav-logo"]').text()).toBe('RecastFlow')
    const links = wrapper.findAll('.nav-item')
    // 导航文案中文化：概览 / 流水线 / 运行会话 / 技能库（text 含装饰图标，取标签 span）
    expect(links.map(a => a.find('.nav-label').text())).toEqual(['概览', '流水线', '运行会话', '托管运行', '技能库'])
    expect(links[0]?.attributes('href')).toBe('/')
    expect(links[1]?.attributes('href')).toBe('/pipelines')
    expect(links[2]?.attributes('href')).toBe('/sessions')
    expect(links[3]?.attributes('href')).toBe('/runs')
    expect(links[4]?.attributes('href')).toBe('/skills')
  })

  it('probes health and shows the online indicator', async () => {
    const { wrapper } = await mountApp(MULTI)
    expect(vi.mocked(getHealth)).toHaveBeenCalled()
    const status = wrapper.find('[data-testid="connection-status"]')
    expect(status.attributes('data-state')).toBe('online')
    expect(status.text()).toContain('已连接')
  })

  it('shows offline when the health probe fails', async () => {
    vi.mocked(getHealth).mockRejectedValue(new Error('down'))
    const { wrapper } = await mountApp(MULTI)
    const status = wrapper.find('[data-testid="connection-status"]')
    expect(status.attributes('data-state')).toBe('offline')
    expect(status.text()).toContain('未连接')
  })

  it('cycles the theme through system → light → dark', async () => {
    const { wrapper } = await mountApp(MULTI)
    const toggle = wrapper.find('[data-testid="theme-toggle"]')
    // 测试环境 matchMedia 无 dark 偏好（jsdom 默认 light）→ system 解析为 light
    expect(document.documentElement.dataset.theme).toBe('light')
    await toggle.trigger('click') // system → light
    expect(document.documentElement.dataset.theme).toBe('light')
    await toggle.trigger('click') // light → dark
    expect(document.documentElement.dataset.theme).toBe('dark')
    await toggle.trigger('click') // dark → system
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('hides the project switcher when there is at most one project', async () => {
    const { wrapper } = await mountApp(SINGLE)
    expect(wrapper.find('[data-testid="project-switcher"]').exists()).toBe(false)
    expect(viewMounts).toBe(1)
  })

  it('remounts the current view after a project switch', async () => {
    const { wrapper } = await mountApp(MULTI)
    expect(viewMounts).toBe(1)
    const select = wrapper.find('[data-testid="project-switcher"]')
    expect(select.text()).toBe('main')
    await chooseOption(select, 'beta')
    await flushPromises()
    expect(vi.mocked(activateProject)).toHaveBeenCalledWith('beta')
    // epoch++ → router-view key 变化 → 视图 remount → "挂载时锁定"的加载链全量重载
    expect(viewMounts).toBe(2)
    // 切换器在 router-view 之外，不随 epoch remount——选择保持
    expect(select.text()).toBe('beta')
  })

  it('still remounts on route navigation (fullPath key preserved)', async () => {
    const { wrapper, router } = await mountApp(MULTI)
    expect(viewMounts).toBe(1)
    await router.push('/sessions')
    await flushPromises()
    expect(viewMounts).toBe(2)
    expect(wrapper.find('[data-testid="stub-view"]').exists()).toBe(true)
  })
})
