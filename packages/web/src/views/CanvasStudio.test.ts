import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type RouteLocationRaw } from 'vue-router'
import { parse } from 'yaml'
import {
  ApiError,
  createPipeline,
  getPipeline,
  getTemplates,
  listSkills,
  putPipeline,
  validatePipeline,
  type Templates,
} from '../lib/api'
import Canvas from './Canvas.vue'
import { chooseOption } from '../components/ui/pickerTestUtils'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  createPipeline: vi.fn(),
  getPipeline: vi.fn(),
  getTemplates: vi.fn(),
  listSkills: vi.fn(),
  putPipeline: vi.fn(),
  validatePipeline: vi.fn(),
  diffPipeline: vi.fn(),
  deployPipeline: vi.fn(),
}))

const BASE = [
  'apiVersion: caesarflow/v1',
  'name: demo',
  'targets: [claude-code, opencode]',
  'nodes:',
  '  - id: specify',
  '    type: agent',
  '    template: spec-writer',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  'edges:',
  '  - [specify, review]',
  '',
].join('\n')
const OBSERVED = BASE.replace('name: demo', 'name: observed')
const REMOTE = BASE.replace('mode: human', 'mode: auto')
const templates: Templates = { pipelines: [], agents: [], skills: [] }
const Blank = defineComponent({ render: () => h('div') })

const GraphStub = defineComponent({
  props: { graph: { type: Object, required: true } },
  emits: ['selectEdge', 'selectNode'],
  setup(props, { emit }) {
    return () => h('div', { 'data-testid': 'graph-stub' }, [
      h('span', { 'data-testid': 'graph-node-count' }, String((props.graph as { nodes: unknown[] }).nodes.length)),
      h('button', { 'data-testid': 'select-test-edge', onClick: () => emit('selectEdge', 'e-0') }, 'select edge'),
    ])
  },
})
const YamlStub = defineComponent({
  props: { value: { type: String, required: true } },
  emits: ['change'],
  setup(props, { emit, expose }) {
    expose({ locate: vi.fn(), search: vi.fn() })
    return () => h('textarea', {
      'data-testid': 'yaml-editor-stub',
      value: props.value,
      onInput: (event: Event) => emit('change', (event.target as HTMLTextAreaElement).value),
    })
  },
})

const wrappers: VueWrapper[] = []

async function mountCanvas(location: RouteLocationRaw = '/pipelines/demo') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/pipelines', component: Blank },
      { path: '/pipelines/:name', component: Canvas },
    ],
  })
  await router.push(location)
  await router.isReady()
  const Host = defineComponent({ setup: () => () => h(RouterView) })
  const wrapper = mount(Host, {
    global: {
      plugins: [router],
      stubs: { GraphEditor: GraphStub, YamlEditor: YamlStub, DeployDrawer: true },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, router }
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(700)
  await flushPromises()
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  vi.mocked(getPipeline).mockReset().mockImplementation(async name => ({
    yaml: name === 'demo' ? BASE : OBSERVED.replace('name: observed', `name: ${name}`),
    name,
    revision: 'r1',
    projectId: 'p1',
  }))
  vi.mocked(getTemplates).mockReset().mockResolvedValue(templates)
  vi.mocked(listSkills).mockReset().mockResolvedValue([])
  vi.mocked(validatePipeline).mockReset().mockResolvedValue({ ok: true, warnings: [] })
  vi.mocked(putPipeline).mockReset().mockResolvedValue({ ok: true, revision: 'r2' })
  vi.mocked(createPipeline).mockReset().mockImplementation(async input => ({
    file: `pipelines/${input.name}.cf.yaml`,
    name: input.name,
    revision: 'r2',
  }))
})

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Canvas Studio 集成', () => {
  it('inputs panel adds, edits and removes inputs and the saved yaml keeps them', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.get('[data-testid="inputs-open"]').trigger('click')
    await wrapper.get('[data-testid="input-add"]').trigger('click')
    const name = wrapper.get<HTMLInputElement>('[data-testid="input-name"]')
    expect(name.element.value).toBe('input')
    await name.setValue('branch')
    await name.trigger('change')
    const defaultValue = wrapper.get('[data-testid="input-default"]')
    await defaultValue.setValue('feature/demo')
    await defaultValue.trigger('change')
    await wrapper.get('[data-testid="input-required"]').setValue(true)
    await settle()
    const draft = parse(vi.mocked(validatePipeline).mock.calls.at(-1)?.[1] ?? '') as Record<string, unknown>
    expect(draft.inputs).toEqual([{ name: 'branch', required: true }])

    await wrapper.get('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(putPipeline).mock.calls[0]?.[1]).toContain('inputs:')

    await wrapper.get('[data-testid="input-remove"]').trigger('click')
    await settle()
    const removed = parse(vi.mocked(validatePipeline).mock.calls.at(-1)?.[1] ?? '') as Record<string, unknown>
    expect(removed).not.toHaveProperty('inputs')
  })

  it('removing or renaming a referenced input is refused', async () => {
    const yaml = [
      'apiVersion: caesarflow/v1',
      'name: demo',
      'targets: [claude-code]',
      'inputs:',
      '  - name: branch',
      'nodes:',
      '  - id: checkout',
      '    type: command',
      '    command: git checkout ${input.branch}',
      'edges: []',
      '',
    ].join('\n')
    vi.mocked(getPipeline).mockResolvedValueOnce({ name: 'demo', yaml, revision: 'r1', projectId: 'p1' })
    const { wrapper } = await mountCanvas()
    await wrapper.get('[data-testid="inputs-open"]').trigger('click')
    await wrapper.get('[data-testid="input-remove"]').trigger('click')
    expect(wrapper.get('[data-testid="input-reference-error"]').text()).toContain('仍有步骤引用 ${input.branch}：checkout')
    expect(wrapper.get<HTMLInputElement>('[data-testid="input-name"]').element.value).toBe('branch')

    const name = wrapper.get('[data-testid="input-name"]')
    await name.setValue('main')
    await name.trigger('change')
    expect(wrapper.get('[data-testid="input-reference-error"]').text()).toContain('checkout')
    expect(wrapper.get<HTMLInputElement>('[data-testid="input-name"]').element.value).toBe('branch')
    await settle()
    const draft = parse(vi.mocked(validatePipeline).mock.calls.at(-1)?.[1] ?? '') as Record<string, unknown>
    expect(draft.inputs).toEqual([{ name: 'branch' }])
  })

  it('env and verify written in yaml mode survive canvas edits and save', async () => {
    const yaml = BASE.replace(
      'nodes:',
      ['env:', '  - name: GH_HOST', '    required: true', 'verify: [echo ok]', 'nodes:'].join('\n'),
    )
    vi.mocked(getPipeline).mockResolvedValueOnce({ name: 'demo', yaml, revision: 'r1', projectId: 'p1' })
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="target-chip"]')[1]!.trigger('click')
    await settle()
    await wrapper.get('[data-testid="save"]').trigger('click')
    await flushPromises()
    const saved = parse(vi.mocked(putPipeline).mock.calls[0]?.[1] ?? '') as Record<string, unknown>
    expect(saved.env).toEqual([{ name: 'GH_HOST', required: true }])
    expect(saved.verify).toEqual(['echo ok'])
  })

  it('编辑部署目标后，保存之前不能打开部署预览', async () => {
    const { wrapper } = await mountCanvas()
    const deploy = wrapper.get<HTMLButtonElement>('[data-testid="deploy-open"]')
    expect(deploy.element.disabled).toBe(false)
    await wrapper.findAll('[data-testid="target-chip"]')[1]!.trigger('click')
    expect(deploy.element.disabled).toBe(true)
    await settle()
    await wrapper.get('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(deploy.element.disabled).toBe(false)
  })
  it('从 route query 传递显式 projectId 到 detail 和 validate', async () => {
    await mountCanvas({ path: '/pipelines/demo', query: { projectId: 'p1' } })
    expect(getPipeline).toHaveBeenCalledWith('demo', { projectId: 'p1' })
    await settle()
    expect(validatePipeline).toHaveBeenCalledWith('demo', expect.any(String), { projectId: 'p1' })
  })

  it('切换画布、YAML 与分栏三种模式', async () => {
    const { wrapper } = await mountCanvas()
    expect(wrapper.get('[data-testid="steps-editor"]').text()).toContain('梳理需求')
    await wrapper.get('[data-testid="mode-graph"]').trigger('click')
    expect(wrapper.find('[data-testid="graph-stub"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="yaml-editor-stub"]').exists()).toBe(false)

    await wrapper.find('[data-testid="mode-split"]').trigger('click')
    expect(wrapper.find('[data-testid="graph-stub"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="yaml-editor-stub"]').exists()).toBe(true)
    await wrapper.find('[data-testid="mode-yaml"]').trigger('click')
    expect(wrapper.find('[data-testid="graph-stub"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="yaml-editor-stub"]').exists()).toBe(true)
    await wrapper.find('[data-testid="mode-graph"]').trigger('click')
    expect(wrapper.find('[data-testid="graph-stub"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="yaml-editor-stub"]').exists()).toBe(false)
  })

  it('边属性面板编辑 when 和 label 后进入服务端草稿校验', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.get('[data-testid="mode-graph"]').trigger('click')
    await wrapper.find('[data-testid="select-test-edge"]').trigger('click')
    await chooseOption(wrapper.get('[data-testid="prop-edge-when"]'), '失败后进入')
    const label = wrapper.find('[data-testid="prop-edge-label"]')
    await label.setValue('retry')
    await label.trigger('change')
    await settle()

    const call = vi.mocked(validatePipeline).mock.calls.at(-1)
    const draft = parse(call?.[1] ?? '') as { edges: unknown[] }
    expect(draft.edges).toEqual([{ from: 'specify', to: 'review', when: 'on-failure', label: 'retry' }])
  })

  it('从步骤视图添加失败分支并在一次撤销中移除新节点和连线', async () => {
    const { wrapper } = await mountCanvas()
    const steps = wrapper.get('[data-testid="steps-editor"]')
    const review = steps.findAll('li')[1]!
    await review.findAll('button').find(button => button.text() === '分支')!.trigger('click')
    await chooseOption(review.get('[aria-label="进入条件"]'), '失败后进入')
    await review.findAll('button').find(button => button.text() === '新建并连接')!.trigger('click')
    expect(review.text()).toContain('失败后进入 → 委托角色')
    expect(steps.get('[data-testid="property-form"]').text()).toContain('角色模板')
    await wrapper.get('[data-testid="undo"]').trigger('click')
    expect(steps.findAll('li')).toHaveLength(2)
    expect(review.text()).not.toContain('失败后进入')
  })

  it('按依赖顺序展示单链，并自动续接真正的末步', async () => {
    vi.mocked(getPipeline).mockResolvedValueOnce({
      name: 'demo', yaml: BASE.replace(/(  - id: specify[\s\S]+?)(  - id: review[\s\S]+?)(edges:)/, '$2$1$3'),
    })
    const { wrapper } = await mountCanvas()
    const steps = wrapper.get('[data-testid="steps-editor"]')
    expect(steps.findAll('.step-title').map(button => button.text())).toEqual(['梳理需求', 'review'])
    await steps.findAll('button').find(button => button.text().includes('添加下一步'))!.trigger('click')
    await steps.findAll('button').find(button => button.text() === '等待我确认')!.trigger('click')
    await settle()
    expect(parse(vi.mocked(validatePipeline).mock.calls.at(-1)?.[1] ?? '').edges).toEqual([
      ['specify', 'review'], { from: 'review', to: 'gate', when: 'always' },
    ])
  })

  it('观察 query 直接进入带 YAML 的分栏草稿，创建后清理临时 query', async () => {
    const { wrapper, router } = await mountCanvas({
      path: '/pipelines/observed',
      query: {
        projectId: 'p1',
        observation: '1',
        initialYaml: OBSERVED,
        warning: ['node "A" sanitized to "a"', 'node "B" deduplicated to "b-2"'],
      },
    })
    expect(getPipeline).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="observation-draft"]').text()).toContain('首现顺序只用于生成草稿连线，不代表原始真实依赖')
    expect(wrapper.find('[data-testid="studio-capture-warnings"]').text()).toContain('sanitized')
    expect(wrapper.find('[data-testid="studio-capture-warnings"]').text()).toContain('deduplicated')
    expect(wrapper.find('[data-testid="yaml-editor-stub"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="graph-stub"]').exists()).toBe(true)

    const name = wrapper.find('[data-testid="pipeline-name"]')
    await name.setValue('renamed')
    await name.trigger('change')
    await wrapper.findAll('[data-testid="target-chip"]')[1]?.trigger('click')
    await settle()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()

    const input = vi.mocked(createPipeline).mock.calls[0]?.[0]
    expect(input?.name).toBe('renamed')
    expect(input?.projectId).toBe('p1')
    expect((parse(input?.yaml ?? '') as { targets: string[] }).targets).toEqual(['claude-code'])
    expect(router.currentRoute.value.path).toBe('/pipelines/renamed')
    expect(router.currentRoute.value.query).toEqual({ projectId: 'p1' })
  })

  it('409 对话框展示比较；加载最新后保留本地草稿恢复入口', async () => {
    vi.mocked(putPipeline).mockRejectedValue(new ApiError(409, 'revision conflict', {
      yaml: REMOTE,
      revision: 'r2',
    }))
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="target-chip"]')[1]?.trigger('click')
    await settle()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="save-conflict"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="conflict-remote"]').text()).toContain('mode: auto')
    expect(wrapper.find('[data-testid="conflict-local"]').text()).toContain('targets:')
    expect(wrapper.find('[data-testid="save-copy"]').exists()).toBe(true)
    expect(putPipeline).toHaveBeenCalledWith('demo', expect.any(String), { projectId: 'p1', baseRevision: 'r1' })

    await wrapper.find('[data-testid="load-latest"]').trigger('click')
    expect(wrapper.find('[data-testid="save-conflict"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="draft-recovery"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="restore-draft"]').exists()).toBe(true)
  })
})
