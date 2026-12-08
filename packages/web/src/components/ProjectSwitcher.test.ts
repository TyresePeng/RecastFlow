/**
 * ProjectSwitcher 组件测试：api client 全 mock（保留真实 ApiError 类——
 * 错误分支靠 instanceof 分型）。覆盖渲染门禁（≤1 项目不渲染）、多项目
 * 选项与 valid:false 标记后缀、切换触发 activateProject 且 emit switched、
 * activate 失败显示错误条并回退选择、in-flight 防抖（未决禁用 + 守卫
 * 吞掉二次 change）。
 */
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, activateProject, listProjects, type ProjectSummary } from '../lib/api'
import ProjectSwitcher from './ProjectSwitcher.vue'
import { chooseOption, openPicker, pickerOptions } from './ui/pickerTestUtils'

enableAutoUnmount(afterEach)

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  listProjects: vi.fn(),
  activateProject: vi.fn(),
}))

const SINGLE: ProjectSummary[] = [{ id: 'main', path: '/work/main', valid: true }]

const MULTI: ProjectSummary[] = [
  { id: 'main', path: '/work/main', valid: true },
  { id: 'beta', path: '/work/beta', valid: true },
  { id: 'empty-root', path: '/work/empty-root', valid: false },
]

/** 挂载切换器并等待 onMounted 的 listProjects 完成。 */
async function mountSwitcher(projects: ProjectSummary[]) {
  vi.mocked(listProjects).mockResolvedValue(projects)
  const wrapper = mount(ProjectSwitcher)
  await flushPromises()
  return wrapper
}

function selectOf(wrapper: ReturnType<typeof mount>) {
  return wrapper.get('[data-testid="project-switcher"]')
}

beforeEach(() => {
  vi.mocked(listProjects).mockReset()
  vi.mocked(activateProject).mockReset()
})

describe('ProjectSwitcher', () => {
  it('renders nothing for zero or one project (single-project mode)', async () => {
    const empty = await mountSwitcher([])
    expect(empty.find('[data-testid="project-switcher"]').exists()).toBe(false)
    const single = await mountSwitcher(SINGLE)
    expect(single.find('[data-testid="project-switcher"]').exists()).toBe(false)
  })

  it('renders a select for multiple projects with the first (main root) selected', async () => {
    const wrapper = await mountSwitcher(MULTI)
    expect(wrapper.find('[data-testid="project-switcher"]').exists()).toBe(true)
    // 初始选中 = 列表第一项：server 保证主根恒在首位（激活根即主根；
    // v1.1 不持久化选择，刷新回主根是已知可接受行为）
    expect(selectOf(wrapper).text()).toBe('main')
  })

  it('marks invalid roots with a suffix in the option label', async () => {
    const wrapper = await mountSwitcher(MULTI)
    const select = selectOf(wrapper)
    await openPicker(select)
    // 无效根后缀中文化；pipelines 为 DSL 目录名保留英文
    expect(pickerOptions(select).map(option => option.textContent?.trim())).toEqual(['main', 'beta', 'empty-root（无 pipelines）'])
  })

  it('activates the chosen project and emits switched', async () => {
    vi.mocked(activateProject).mockResolvedValue(undefined)
    const wrapper = await mountSwitcher(MULTI)
    await chooseOption(selectOf(wrapper), 'beta')
    await flushPromises()
    expect(vi.mocked(activateProject)).toHaveBeenCalledWith('beta')
    expect(wrapper.emitted('switched')).toEqual([['beta']])
    expect(wrapper.find('[data-testid="project-error"]').exists()).toBe(false)
  })

  it('shows an error and reverts the selection when activate fails', async () => {
    vi.mocked(activateProject).mockRejectedValue(new ApiError(404, 'project not found'))
    const wrapper = await mountSwitcher(MULTI)
    await chooseOption(selectOf(wrapper), 'beta')
    await flushPromises()
    expect(wrapper.find('[data-testid="project-error"]').text()).toContain('project not found')
    // 失败回退：server 激活根仍是 main，选择器必须回显 main（不信 DOM 残值）
    expect(selectOf(wrapper).text()).toBe('main')
    expect(wrapper.emitted('switched')).toBeUndefined()
  })

  it('shows the network-error message when activate cannot reach the server', async () => {
    vi.mocked(activateProject).mockRejectedValue(new ApiError(0, 'network error'))
    const wrapper = await mountSwitcher(MULTI)
    await chooseOption(selectOf(wrapper), 'beta')
    await flushPromises()
    expect(wrapper.find('[data-testid="project-error"]').text()).toContain('网络错误')
  })

  it('debounces switches: select disabled while in flight, second change swallowed by the guard', async () => {
    // 手动控闸的 deferred promise：让 activateProject 保持未决，圈出 in-flight 窗口
    let release!: () => void
    vi.mocked(activateProject).mockImplementation(
      () => new Promise<void>(resolve => (release = resolve)),
    )
    const wrapper = await mountSwitcher(MULTI)
    const select = wrapper.find('[data-testid="project-switcher"]')

    await chooseOption(select, 'beta')
    // 未决期间防抖闸落下：select 禁用，杜绝并发两次 activate（server 激活
    // 串行化也不允许 UI 并发打）
    expect(select.attributes('disabled')).toBeDefined()
    expect(vi.mocked(activateProject)).toHaveBeenCalledTimes(1)

    await select.trigger('click')
    expect(select.attributes('aria-expanded')).toBe('false')
    expect(vi.mocked(activateProject)).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('switched')).toBeUndefined()
    expect(wrapper.find('[data-testid="project-error"]').exists()).toBe(false)

    // resolve 后恢复：恰好一次 switched（beta），select 重新可用
    release()
    await flushPromises()
    expect(select.attributes('disabled')).toBeUndefined()
    expect(wrapper.emitted('switched')).toEqual([['beta']])
    expect(vi.mocked(activateProject)).toHaveBeenCalledTimes(1)
  })

  it('refetches the project list every time the switcher is opened, so observe-registered projects appear without a reload', async () => {
    // 首拉（mount）= 旧列表；重拉（点开）= observe 之后的新列表
    vi.mocked(listProjects)
      .mockResolvedValueOnce(MULTI)
      .mockResolvedValueOnce([...MULTI, { id: 'late', path: '/work/late', valid: true }])
    const wrapper = mount(ProjectSwitcher)
    await flushPromises()
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(1)
    const select = selectOf(wrapper)
    await openPicker(select)
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(2)
    expect(pickerOptions(select).map(option => option.textContent?.trim()))
      .toEqual(['main', 'beta', 'empty-root（无 pipelines）', 'late'])
    // 刷新不篡改已选中项
    expect(select.text()).toBe('main')
  })

  it('sends a single refetch when reopening while one is already in flight', async () => {
    let release!: (value: ProjectSummary[]) => void
    vi.mocked(listProjects)
      .mockResolvedValueOnce(MULTI)
      .mockImplementation(
        () => new Promise<ProjectSummary[]>(resolve => (release = resolve)),
      )
    const wrapper = mount(ProjectSwitcher)
    await flushPromises()
    const select = wrapper.find('[data-testid="project-switcher"]')

    // 第一次点开：重拉在途（未决）
    await openPicker(select)
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(2)
    // 抖动第二次点开：在途去重闸拦下，不发第二次请求——否则两个独立请求
    // 的完成顺序无保证，乱序响应可能以旧列表覆盖新列表
    await select.trigger('click')
    await openPicker(select)
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(2)

    // 在途请求结束后，下一次点开恢复正常重拉（不会永久卡死重拉能力）
    release(MULTI)
    await flushPromises()
    await select.trigger('click')
    await openPicker(select)
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(3)
  })

  it('searches the new label when a refreshed project becomes invalid while the picker is open', async () => {
    let release!: (value: ProjectSummary[]) => void
    vi.mocked(listProjects)
      .mockResolvedValueOnce(MULTI)
      .mockImplementationOnce(() => new Promise<ProjectSummary[]>(resolve => { release = resolve }))
    const wrapper = mount(ProjectSwitcher)
    await flushPromises()
    const select = selectOf(wrapper)
    await openPicker(select)
    release(MULTI.map(project => project.id === 'beta' ? { ...project, valid: false } : project))
    await flushPromises()

    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索项目"]')!
    await new DOMWrapper(input).setValue('beta（无')
    expect(pickerOptions(select).map(option => option.textContent?.trim())).toEqual(['beta（无 pipelines）'])
  })

  it('keeps the old list when the refetch fails (silent degradation, no error bar)', async () => {
    vi.mocked(listProjects)
      .mockResolvedValueOnce(MULTI)
      .mockRejectedValueOnce(new ApiError(0, 'network error'))
    const wrapper = mount(ProjectSwitcher)
    await flushPromises()
    const select = selectOf(wrapper)
    await openPicker(select)
    expect(vi.mocked(listProjects)).toHaveBeenCalledTimes(2)
    // 重拉失败静默降级：旧列表仍可用（切换不受影响），不新增错误条——
    // 与文件头"发现失败静默隐藏"的既有约定一致
    expect(pickerOptions(select).map(option => option.textContent?.trim()))
      .toEqual(['main', 'beta', 'empty-root（无 pipelines）'])
    expect(wrapper.find('[data-testid="project-error"]').exists()).toBe(false)
  })
})
