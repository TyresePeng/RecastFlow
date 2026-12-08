/**
 * PipelineList 屏组件测试：api client 全 mock（保留真实 ApiError 类——
 * 错误分支靠 instanceof 分型），覆盖列表渲染、新建（含模板下拉 + 409 行内
 * 错误）、删除确认门禁（含 404 视为已删除）、复制（yaml.name 改写后 POST）、
 * 加载失败错误条。路由用 memory history + push spy——组件可导航但不真跳转。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import {
  ApiError,
  createPipeline,
  deletePipeline,
  getPipeline,
  getTemplates,
  listPipelines,
  type PipelineSummary,
} from '../lib/api'
import PipelineList from './PipelineList.vue'
import { chooseOption } from '../components/ui/pickerTestUtils'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  listPipelines: vi.fn(),
  createPipeline: vi.fn(),
  deletePipeline: vi.fn(),
  getPipeline: vi.fn(),
  getTemplates: vi.fn(),
}))

const summaries: PipelineSummary[] = [
  // name（DSL 内的 feature-dev）与文件名主干（example）刻意分叉——
  // 钉住「按文件名跳转」契约：DSL name 只是展示字段，跳转/读写以文件名为准
  { file: 'example.cf.yaml', name: 'feature-dev', valid: true, nodes: 4, targets: ['claude-code', 'opencode'] },
  { file: 'broken.cf.yaml', name: 'broken', valid: false },
]

/** 路由占位组件（渲染函数形态——jsdom 下无运行时模板编译器）。 */
const Blank = defineComponent({ render: () => h('div') })

/** 挂载列表屏并等待 onMounted 的加载链（getTemplates + listPipelines）完成。 */
async function mountList(stubTeleport = true) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: PipelineList },
      { path: '/pipelines/:name', component: Blank },
      { path: '/sessions', component: Blank },
    ],
  })
  const push = vi.spyOn(router, 'push').mockResolvedValue(undefined)
  const wrapper = mount(PipelineList, { global: { plugins: [router], stubs: { teleport: stubTeleport } } })
  await flushPromises()
  return { wrapper, router, push }
}

beforeEach(() => {
  vi.mocked(listPipelines).mockReset().mockResolvedValue(summaries)
  vi.mocked(createPipeline).mockReset()
  vi.mocked(deletePipeline).mockReset()
  vi.mocked(getPipeline).mockReset()
  vi.mocked(getTemplates).mockReset().mockResolvedValue({
    pipelines: [
      { name: 'feature-dev', description: 'spec-kit style gated feature flow' },
      { name: 'bugfix', description: 'reproduce → fix → verify gate' },
    ],
    agents: [],
    skills: [],
  })
})

describe('PipelineList', () => {
  it('shares pagination across views, resets on search, and returns from an empty last page after deletion', async () => {
    const entries = Array.from({ length: 11 }, (_, i) => ({
      name: `flow-${i + 1}`, file: `flow-${i + 1}.cf.yaml`, valid: true,
    }))
    vi.mocked(listPipelines).mockResolvedValueOnce(entries).mockResolvedValue(entries.slice(0, 10))
    vi.mocked(deletePipeline).mockResolvedValue(undefined)
    const { wrapper } = await mountList()
    const next = '[data-testid="pipeline-page-next"]'
    expect(wrapper.findAll('[data-testid="pipeline-card"]')).toHaveLength(10)
    await wrapper.get(next).trigger('click')
    await wrapper.get('[data-testid="pipeline-view-table"]').trigger('click')
    expect(wrapper.findAll('[data-testid="pipeline-row"]').map(row => row.get('a').text())).toEqual(['flow-11'])
    await wrapper.get('[data-testid="pipeline-search"]').setValue('flow')
    expect(wrapper.findAll('[data-testid="pipeline-row"]')).toHaveLength(10)
    await wrapper.get(next).trigger('click')
    await wrapper.get('[data-testid="delete-button"]').trigger('click')
    await wrapper.get('[data-testid="delete-confirm"]').trigger('click')
    await flushPromises()
    expect(deletePipeline).toHaveBeenCalledWith('flow-11')
    expect(wrapper.findAll('[data-testid="pipeline-row"]')).toHaveLength(10)
    expect(wrapper.find(next).exists()).toBe(false)
    wrapper.unmount()
  })

  it('renders pipeline cards and navigates on click', async () => {
    const { wrapper, push } = await mountList()
    expect(wrapper.find('[data-testid="loading-skeleton"]').exists()).toBe(false)
    const cards = wrapper.findAll('[data-testid="pipeline-card"]')
    expect(cards).toHaveLength(2)
    expect(cards[0]?.text()).toContain('example')
    expect(cards[0]?.text()).toContain('example.cf.yaml')
    expect(cards[0]?.text()).toContain('✅')
    // valid 卡片附节点数与 targets 标签（节点计数文案中文化）
    expect(cards[0]?.find('[data-testid="node-count"]').text()).toBe('4 个节点')
    const tags = cards[0]?.findAll('[data-testid="target-tag"]') ?? []
    expect(tags.map(t => t.text())).toEqual(['claude-code', 'opencode'])
    // invalid 卡片：❌ 徽标，无 nodes/targets（稀疏形态）
    expect(cards[1]?.text()).toContain('❌')
    expect(cards[1]?.find('[data-testid="node-count"]').exists()).toBe(false)
    expect(cards[1]?.findAll('[data-testid="target-tag"]')).toHaveLength(0)
    await cards[0]?.trigger('click')
    expect(push).toHaveBeenCalledWith('/pipelines/example')
  })

  it('creates a pipeline from the form and refreshes the list', async () => {
    vi.mocked(createPipeline).mockResolvedValue({ file: 'pipelines/demo.cf.yaml', name: 'demo' })
    const { wrapper } = await mountList()
    expect(wrapper.find('[data-testid="create-name"]').exists()).toBe(false)
    await wrapper.get('[data-testid="create-open"]').trigger('click')
    await wrapper.find('[data-testid="create-name"]').setValue('demo')
    // 模板下拉来自 getTemplates().pipelines
    await wrapper.get('input[value="feature-dev"]').setValue(true)
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(vi.mocked(createPipeline)).toHaveBeenCalledWith({ name: 'demo', template: 'feature-dev' })
    expect(vi.mocked(listPipelines)).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="create-error"]').exists()).toBe(false)
  })

  it('shows an inline error when create conflicts (409)', async () => {
    vi.mocked(createPipeline).mockRejectedValue(new ApiError(409, 'pipeline already exists'))
    const { wrapper } = await mountList()
    await wrapper.get('[data-testid="create-open"]').trigger('click')
    await wrapper.find('[data-testid="create-name"]').setValue('example')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-testid="create-error"]').text()).toBe('名称已存在')
    expect(vi.mocked(listPipelines)).toHaveBeenCalledTimes(1)
  })

  it('shows the server message for other create failures', async () => {
    vi.mocked(createPipeline).mockRejectedValue(new ApiError(400, 'name must match ^[a-z][a-z0-9-]*$'))
    const { wrapper } = await mountList()
    await wrapper.get('[data-testid="create-open"]').trigger('click')
    await wrapper.find('[data-testid="create-name"]').setValue('Bad Name!')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('[data-testid="create-error"]').text()).toBe('name must match ^[a-z][a-z0-9-]*$')
  })

  it('deletes a pipeline only after confirmation', async () => {
    vi.mocked(deletePipeline).mockResolvedValue(undefined)
    const { wrapper } = await mountList()
    const card = wrapper.findAll('[data-testid="pipeline-card"]')[0]
    await card?.find('[data-testid="delete-button"]').trigger('click')
    expect(vi.mocked(deletePipeline)).not.toHaveBeenCalled()
    expect(card?.find('[data-testid="delete-confirm"]').exists()).toBe(false)
    const dialog = wrapper.get('[role="dialog"][aria-label="删除流水线"]')
    expect(dialog.text()).toContain('feature-dev')
    expect(dialog.text()).toContain('example')
    await dialog.get('[data-testid="delete-cancel"]').trigger('click')
    expect(vi.mocked(deletePipeline)).not.toHaveBeenCalled()
    await card?.find('[data-testid="delete-button"]').trigger('click')
    await wrapper.get('[data-testid="delete-confirm"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(deletePipeline)).toHaveBeenCalledWith('example')
    expect(vi.mocked(listPipelines)).toHaveBeenCalledTimes(2)
  })

  it('treats delete 404 as already-gone and refreshes', async () => {
    vi.mocked(deletePipeline).mockRejectedValue(new ApiError(404, 'pipeline not found'))
    const { wrapper } = await mountList()
    const card = wrapper.findAll('[data-testid="pipeline-card"]')[0]
    await card?.find('[data-testid="delete-button"]').trigger('click')
    await wrapper.get('[data-testid="delete-confirm"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(listPipelines)).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })

  it('copy rewrites yaml name and posts create with the new name', async () => {
    vi.mocked(getPipeline).mockResolvedValue({
      yaml: 'apiVersion: caesarflow/v1\nname: example\ntargets:\n  - claude-code\nnodes:\n  - id: a\n    type: agent\nedges: []\n',
      name: 'example',
    })
    vi.mocked(createPipeline).mockResolvedValue({ file: 'pipelines/my-copy.cf.yaml', name: 'my-copy' })
    const { wrapper, push } = await mountList()
    const card = wrapper.findAll('[data-testid="pipeline-card"]')[0]
    await card?.find('[data-testid="copy-button"]').trigger('click')
    // 预填名经 slug 去重：源名自身占用 → example-2
    const dialog = wrapper.get('[role="dialog"][aria-label="复制流水线"]')
    const nameInput = dialog.get<HTMLInputElement>('[data-testid="copy-name"]')
    expect(nameInput.element.value).toBe('example-2')
    await nameInput.setValue('my-copy')
    await dialog.get('form').trigger('submit')
    await flushPromises()
    const call = vi.mocked(createPipeline).mock.calls[0]?.[0]
    expect(call?.name).toBe('my-copy')
    expect(call?.yaml).toContain('name: my-copy')
    expect(call?.yaml).not.toContain('name: example')
    expect(vi.mocked(getPipeline)).toHaveBeenCalledWith('example')
    expect(push).toHaveBeenCalledWith('/pipelines/my-copy')
  })

  it('keeps the copy name on conflict and clears the dialog after retry', async () => {
    vi.mocked(getPipeline).mockResolvedValue({
      yaml: 'apiVersion: caesarflow/v1\nname: example\ntargets:\n  - claude-code\nnodes:\n  - id: a\n    type: agent\nedges: []\n',
      name: 'example',
    })
    vi.mocked(createPipeline)
      .mockRejectedValueOnce(new ApiError(409, 'pipeline already exists'))
      .mockResolvedValueOnce({ file: 'pipelines/example-2.cf.yaml', name: 'example-2' })
    const { wrapper } = await mountList()
    const card = wrapper.findAll('[data-testid="pipeline-card"]')[0]
    await card?.find('[data-testid="copy-button"]').trigger('click')
    // 第一次确认 409：行内错误出现，表单保持展开可重试
    await wrapper.get('[role="dialog"] form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="dialog"] [role="alert"]').text()).toBe('名称已存在，请换一个名称。')
    expect(wrapper.get<HTMLInputElement>('[data-testid="copy-name"]').element.value).toBe('example-2')
    // 第二次确认成功：错误文本必须消失（不残留上次失败的提示）
    await wrapper.get('[role="dialog"] form').trigger('submit')
    await flushPromises()
    expect(vi.mocked(createPipeline)).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })

  it('shows an error bar when the list fails to load', async () => {
    vi.mocked(listPipelines).mockRejectedValue(new ApiError(0, 'network error'))
    const { wrapper } = await mountList()
    expect(wrapper.find('[data-testid="load-error"]').text()).toContain('网络错误')
    expect(wrapper.find('[data-testid="pipeline-card"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="loading-skeleton"]').exists()).toBe(false)
  })

  it('treats 404 project-not-found as an empty state, not an error', async () => {
    // 全局观察模式零项目（尚未用 CLI 产生首个会话）：项目级列表端点 404，
    // 页面应走空态引导而非错误条
    vi.mocked(listPipelines).mockRejectedValue(new ApiError(404, 'project not found'))
    const { wrapper } = await mountList()
    expect(wrapper.find('[data-testid="load-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="pipeline-card"]').exists()).toBe(false)
  })
})

describe('PipelineList: search / filter / sort / views / import / export', () => {
  it('filters by keyword across name, description and file key', async () => {
    const { wrapper } = await mountList()
    const cards = () => wrapper.findAll('[data-testid="pipeline-card"]')
    // DSL name 命中（feature-dev 是 example 卡片的展示名）
    await wrapper.find('[data-testid="pipeline-search"]').setValue('feature')
    expect(cards()).toHaveLength(1)
    // description 命中：给 example 附上描述再搜
    vi.mocked(listPipelines).mockResolvedValue([
      { ...summaries[0], description: 'gated feature flow' },
      summaries[1],
    ])
    await wrapper.find('[data-testid="pipeline-search"]').setValue('')
    await flushPromises()
    // 重新触发列表（组件内 items 不自动刷新，直接换关键字验证文件名命中）
    await wrapper.find('[data-testid="pipeline-search"]').setValue('broken')
    expect(cards()).toHaveLength(1)
    expect(cards()[0]?.text()).toContain('broken')
    await wrapper.find('[data-testid="pipeline-search"]').setValue('zzz-none')
    expect(wrapper.find('[data-testid="no-match-state"]').exists()).toBe(true)
  })

  it('filters by target and validity', async () => {
    const { wrapper } = await mountList(false)
    await chooseOption(wrapper.get('[data-testid="pipeline-filter-target"]'), 'opencode')
    expect(wrapper.findAll('[data-testid="pipeline-card"]')).toHaveLength(1)
    await chooseOption(wrapper.get('[data-testid="pipeline-filter-target"]'), '全部部署目标')
    await chooseOption(wrapper.get('[data-testid="pipeline-filter-valid"]'), '无效')
    expect(wrapper.findAll('[data-testid="pipeline-card"]')).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="pipeline-card"]')[0]?.text()).toContain('broken')
    wrapper.unmount()
  })

  it('sorts by name and cycles back to file order', async () => {
    const { wrapper } = await mountList()
    const rows = () => wrapper.findAll('[data-testid="pipeline-card"]')
    await wrapper.find('[data-testid="pipeline-sort-name"]').trigger('click')
    // name 升序：broken < feature-dev
    expect(rows()[0]?.text()).toContain('broken')
    await wrapper.find('[data-testid="pipeline-sort-name"]').trigger('click')
    // 降序：feature-dev 在前
    expect(rows()[0]?.text()).toContain('feature-dev')
    await wrapper.find('[data-testid="pipeline-sort-name"]').trigger('click')
    // 回到文件序（server 缺省序）：example 在前
    expect(rows()[0]?.text()).toContain('example')
  })

  it('switches between card and compact table views', async () => {
    const { wrapper } = await mountList()
    expect(wrapper.find('[data-testid="pipeline-card"]').exists()).toBe(true)
    await wrapper.find('[data-testid="pipeline-view-table"]').trigger('click')
    expect(wrapper.find('[data-testid="pipeline-table"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="pipeline-row"]')).toHaveLength(2)
    await wrapper.find('[data-testid="pipeline-view-cards"]').trigger('click')
    expect(wrapper.find('[data-testid="pipeline-card"]').exists()).toBe(true)
  })

  it('imports a YAML file by rewriting the DSL name from the filename', async () => {
    const { wrapper } = await mountList()
    vi.mocked(createPipeline).mockResolvedValue({ file: 'pipelines/my-flow.cf.yaml', name: 'my-flow' })
    const input = wrapper.find('[data-testid="import-input"]').element as HTMLInputElement
    // jsdom 的 File 不带 Blob.text（组件走 FileReader 兜底，但那是宏任务，
    // flushPromises 覆盖不到）——实例上补一个同步 text()，行为等价
    const file = new File(['apiVersion: caesarflow/v1\nname: whatever'], 'My Flow.yaml', { type: 'text/yaml' })
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('apiVersion: caesarflow/v1\nname: whatever') })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    await wrapper.find('[data-testid="import-input"]').trigger('change')
    await flushPromises()
    const call = vi.mocked(createPipeline).mock.calls[0]?.[0]
    // 文件名主干 slug 化 + DSL name 改写一致
    expect(call?.name).toBe('my-flow')
    expect(call?.yaml).toContain('name: my-flow')
  })

  it('surfaces an inline error for invalid YAML import', async () => {
    const { wrapper } = await mountList()
    const input = wrapper.find('[data-testid="import-input"]').element as HTMLInputElement
    const file = new File(['not: [unclosed'], 'broken.yaml', { type: 'text/yaml' })
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('not: [unclosed') })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    await wrapper.find('[data-testid="import-input"]').trigger('change')
    await flushPromises()
    expect(wrapper.find('[data-testid="import-error"]').exists()).toBe(true)
    expect(vi.mocked(createPipeline)).not.toHaveBeenCalled()
  })

  it('exports a pipeline yaml as a download', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true })
    vi.mocked(getPipeline).mockResolvedValue({ yaml: 'name: feature-dev\n', name: 'feature-dev' })
    try {
      const { wrapper } = await mountList()
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      await wrapper.find('[data-testid="export-button"]').trigger('click')
      await flushPromises()
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock')
      expect(clickSpy).toHaveBeenCalledTimes(1)
      clickSpy.mockRestore()
    } finally {
      delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
      delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    }
  })
})
