/**
 * Canvas 屏组件测试：api client 全 mock（保留真实 ApiError 类——错误分支靠
 * instanceof 分型），路由用 memory history 直达 /pipelines/example。
 *
 * Vue Flow 画布手势（拖拽/鼠标连线）不做组件测试（Playwright 兜底）——
 * 本文件全部断言行为状态：加载渲染、坏 yaml banner、palette 点击插入、
 * 表单回写与类型联动、校验防抖 + issue → 节点 class 映射、保存门禁与
 * PUT 内容、删除清理（按钮/键盘/边）、id 改名级联、dirty 路由守卫。
 * 连线与边删除经 defineExpose 的入口驱动（等价于 @connect/@edge-click 的
 * 处理函数）。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { parse } from 'yaml'
import { ApiError, diffPipeline, getPipeline, getTemplates, listSkills, putPipeline, validatePipeline, type Templates, type ValidateResult } from '../lib/api'
import Canvas from './Canvas.vue'
import { chooseOption } from '../components/ui/pickerTestUtils'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  getPipeline: vi.fn(),
  getTemplates: vi.fn(),
  listSkills: vi.fn(),
  putPipeline: vi.fn(),
  validatePipeline: vi.fn(),
  diffPipeline: vi.fn(),
  deployPipeline: vi.fn(),
}))

// Vue Flow 在 jsdom 下依赖 ResizeObserver（jsdom 未实现）——桩掉尺寸观测即可
window.ResizeObserver = window.ResizeObserver ?? class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const EXAMPLE_YAML = [
  'apiVersion: caesarflow/v1',
  'name: example',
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
].join('\n')

const RUNTIME_YAML = [
  'apiVersion: caesarflow/v1',
  'name: example',
  'targets: [claude-code, opencode]',
  'nodes:',
  '  - id: specify',
  '    type: agent',
  '    template: spec-writer',
  '    instructions: Review the change',
  '    verify: [pnpm test]',
  '    outputs:',
  '      - name: report',
  '        type: json',
  '    retry: { max: 3, on: transient, backoffMs: 5000 }',
  '    timeoutMs: 900000',
  '    continueOnError: true',
  '    provider: anthropic',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  'edges:',
  '  - [specify, review]',
].join('\n')

const CONTROL_YAML = [
  'apiVersion: caesarflow/v1',
  'name: example',
  'targets: [claude-code, opencode]',
  'inputs:',
  '  - { name: services, type: list }',
  '  - { name: batches, type: list }',
  'nodes:',
  '  - { id: each, type: foreach, over: services, as: service, maxParallel: 2, body: deploy-one }',
  '  - { id: again, type: loop, max: 3, until: { node: verify-inner, verify: pass }, body: upgrade-one }',
  'edges: [[each, again]]',
  'groups:',
  '  - id: deploy-one',
  '    nodes: [{ id: deploy-inner, type: agent, template: implementer }]',
  '    edges: []',
  '  - id: upgrade-one',
  '    nodes:',
  '      - { id: verify-inner, type: command, command: pnpm test, verify: [pnpm test] }',
  '      - { id: finish-inner, type: agent }',
  '    edges: [[verify-inner, finish-inner]]',
].join('\n')

const templates: Templates = {
  pipelines: [],
  agents: [
    { name: 'spec-writer', description: 'writes spec' },
    { name: 'planner', description: 'plans' },
  ],
  skills: [{ name: 'git-workflow', description: 'git flow' }],
}

/** 路由占位组件（渲染函数形态——jsdom 下无运行时模板编译器）。 */
const Blank = defineComponent({ render: () => h('div') })

/** 解析第 n 次 validatePipeline 调用的 yaml 草稿为对象（断言 DSL 内容用）。 */
function draftOf(n = 0): Record<string, unknown> {
  const call = vi.mocked(validatePipeline).mock.calls[n]
  if (call === undefined) throw new Error('validatePipeline was not called')
  return parse(call[1] as string) as Record<string, unknown>
}

function latestDraft(): Record<string, unknown> {
  return draftOf(vi.mocked(validatePipeline).mock.calls.length - 1)
}

/** 挂载画布并等待加载链（getPipeline）完成；validatePipeline 默认放行（beforeEach 预置）。
 * 经真实 <router-view> 渲染——vue-router 的 beforeRouteLeave 守卫只在路由
 * 记录的组件实例上提取，手动直挂 Canvas 不会注册实例，守卫不生效。 */
async function mountCanvas(yaml: string = EXAMPLE_YAML) {
  vi.mocked(getPipeline).mockResolvedValue({ yaml, name: 'example' })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/pipelines', component: Blank },
      { path: '/pipelines/:name', component: Canvas },
    ],
  })
  await router.push('/pipelines/example')
  await router.isReady()
  const Host = defineComponent({ setup: () => () => h(RouterView) })
  const wrapper = mount(Host, { global: { plugins: [router] } })
  await flushPromises()
  await wrapper.get('[data-testid="mode-graph"]').trigger('click')
  return { wrapper, router }
}

/** 走完校验防抖（500ms）并让 validate 承诺落地。 */
async function settleValidate(): Promise<void> {
  await flushPromises()
  vi.advanceTimersByTime(500)
  await flushPromises()
}

/** 表单提交类输入：setValue + change（setValue 只触发 input/change 二选一）。 */
async function commitValue(wrapper: Awaited<ReturnType<typeof mountCanvas>>['wrapper'], testid: string, value: string): Promise<void> {
  if (testid === 'prop-template') {
    const inspector = wrapper.get('[data-testid="property-form"]')
    await inspector.get('.custom-toggle').trigger('click')
    const custom = inspector.get('form.custom-role')
    await custom.get('input').setValue(value)
    await custom.trigger('submit')
    return
  }
  const input = wrapper.find(`[data-testid="${testid}"]`)
  await input.setValue(value)
  await input.trigger('change')
}

beforeEach(() => {
  vi.mocked(getPipeline).mockReset()
  vi.mocked(putPipeline).mockReset()
  vi.mocked(validatePipeline).mockReset().mockResolvedValue({ ok: true, warnings: [] })
  vi.mocked(diffPipeline).mockReset()
  vi.mocked(getTemplates).mockReset().mockResolvedValue(templates)
  vi.mocked(listSkills).mockReset().mockResolvedValue([])
  localStorage.clear()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CanvasView', () => {
  it('loads the pipeline and renders nodes/edges; validate runs debounced with the draft yaml', async () => {
    const { wrapper } = await mountCanvas()
    expect(wrapper.find('[data-testid="canvas-title"]').text()).toBe('example')
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    expect(nodes).toHaveLength(2)
    expect(nodes[0]?.text()).toContain('specify')
    expect(nodes[0]?.text()).toContain('spec-writer')
    expect(nodes[1]?.attributes('data-node-type')).toBe('gate')
    // 初始未编辑：dirty 无标、保存禁用
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(false)
    const save = wrapper.find('[data-testid="save"]')
    expect(save.attributes('disabled')).toBeDefined()
    // 防抖校验：draft yaml 是整份图（含 edges）
    await settleValidate()
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledWith('example', expect.any(String))
    const draft = draftOf()
    expect(draft.edges).toEqual([['specify', 'review']])
  })

  it('shows the broken-yaml banner with an empty canvas and disabled save', async () => {
    const { wrapper } = await mountCanvas('foo: [unclosed')
    expect(wrapper.find('[data-testid="broken-banner"]').text()).toContain('yaml 已损坏')
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(0)
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
    // 空图仍可重建：palette 可见
    expect(wrapper.find('[data-testid="palette"]').exists()).toBe(true)
  })

  it('salvages targets from broken-but-parseable yaml so repair does not reset them', async () => {
    // parse 能过、schema 过不了（nodes 空）——targets 可找回
    const brokenButParseable = [
      'apiVersion: caesarflow/v1',
      'name: example',
      'targets: [claude-code, opencode]',
      'nodes: []',
    ].join('\n')
    const { wrapper } = await mountCanvas(brokenButParseable)
    expect(wrapper.find('[data-testid="broken-banner"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="salvage-warning"]').exists()).toBe(false)
    await settleValidate()
    expect(draftOf().targets).toEqual(['claude-code', 'opencode'])
  })

  it('falls back to default targets with a warning line when the broken yaml is unparseable', async () => {
    const { wrapper } = await mountCanvas('foo: [unclosed')
    expect(wrapper.find('[data-testid="salvage-warning"]').text()).toBe('未能从原文件找回 targets')
    await settleValidate()
    expect(draftOf().targets).toEqual(['claude-code'])
  })

  it('discards stale validate responses: latest verdict wins when responses land out of order', async () => {
    // 第一次校验（挂载加载触发）响应挂在手上迟迟不归
    let resolveFirst!: (v: ValidateResult) => void
    vi.mocked(validatePipeline)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ ok: false, error: 'latest verdict: broken' })
    const { wrapper } = await mountCanvas()
    // 第一次校验（挂载加载触发）先发出并停在手上
    await settleValidate()
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    // 编辑 → 新一轮防抖校验发出并先返回
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    await settleValidate()
    expect(wrapper.find('[data-testid="dsl-error"]').text()).toContain('latest verdict: broken')
    // 迟到的旧响应（ok:true）此时才落地——必须被令牌丢弃，不得冲掉最新结论
    resolveFirst({ ok: true, warnings: [] })
    await flushPromises()
    expect(wrapper.find('[data-testid="dsl-error"]').text()).toContain('latest verdict: broken')
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
  })

  it('palette click inserts a template node, marks dirty and revalidates', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="palette-item"]')[0]?.trigger('click')
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(3)
    // 新节点以模板名为 id、已选中（属性表单出现）
    expect(wrapper.find('[data-testid="property-form"]').exists()).toBe(true)
    expect((wrapper.find('[data-testid="prop-id"]').element as HTMLInputElement).value).toBe('spec-writer')
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(true)
    // 旧校验结论立即失效：保存门禁回到禁用态，防抖后重新校验
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
    await settleValidate()
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    const nodes = draftOf().nodes as Array<{ id: string; type: string; template?: string }>
    expect(nodes).toHaveLength(3)
    expect(nodes[2]).toEqual({ id: 'spec-writer', type: 'agent', template: 'spec-writer' })
  })

  it('quick palette buttons insert gate/command nodes with required fields prefilled', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.find('[data-testid="palette-gate"]').trigger('click')
    await wrapper.find('[data-testid="palette-command"]').trigger('click')
    await settleValidate()
    const nodes = draftOf().nodes as Array<{ id: string; type: string; mode?: string; command?: string }>
    expect(nodes[2]).toEqual({ id: 'gate', type: 'gate', mode: 'human' })
    expect(nodes[3]).toEqual({ id: 'command', type: 'command', command: '' })
  })

  it('property form edits flow into graph state; type switch clears incompatible fields', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    expect(wrapper.find('[data-testid="property-form"]').exists()).toBe(true)
    // agent → command：template/model 清空，command 预填
    await chooseOption(wrapper.get('[data-testid="prop-type"]'), '执行命令 · command')
    await settleValidate()
    const node = (draftOf().nodes as Array<Record<string, unknown>>)[0]
    expect(node).toEqual({ id: 'specify', type: 'command', command: '' })
    // 类型徽章即时反映
    expect(wrapper.findAll('[data-testid="cf-node"]')[0]?.attributes('data-node-type')).toBe('command')
  })

  it('edits instructions, verify and timeout from the property form', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-instructions', '先阅读上游产物')
    await commitValue(wrapper, 'prop-verify', 'pnpm lint\r\npnpm test')
    await commitValue(wrapper, 'prop-timeout', '5000')
    await settleValidate()

    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]).toEqual({
      id: 'specify',
      type: 'agent',
      template: 'spec-writer',
      instructions: '先阅读上游产物',
      verify: ['pnpm lint', 'pnpm test'],
      timeoutMs: 5000,
    })

    await commitValue(wrapper, 'prop-verify', '')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]).not.toHaveProperty('verify')
  })

  it('rejects invalid runtime numbers instead of emitting them', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-timeout', '0')
    expect(wrapper.get('[data-testid="prop-runtime-error"]').text()).toBe('超时时间必须是正整数（毫秒）')

    await wrapper.get('[data-testid="prop-retry"]').setValue(true)
    await settleValidate()
    await commitValue(wrapper, 'prop-retry-max', '11')
    expect(wrapper.get('[data-testid="prop-runtime-error"]').text()).toBe('重试次数必须是 1 到 10 的整数')
    await settleValidate()
    const node = (latestDraft().nodes as Array<Record<string, unknown>>)[0]!
    expect(node).not.toHaveProperty('timeoutMs')
    expect(node.retry).toEqual({ max: 3 })
  })

  it('switching a node to gate drops its runtime fields', async () => {
    const { wrapper } = await mountCanvas(RUNTIME_YAML)
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await chooseOption(wrapper.get('[data-testid="prop-type"]'), '确认点 · gate')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]).toEqual({
      id: 'specify',
      type: 'gate',
      mode: 'human',
    })
  })

  it('edits foreach fields while preserving groups', async () => {
    const { wrapper } = await mountCanvas(CONTROL_YAML)
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-over', 'batches')
    await commitValue(wrapper, 'prop-as', 'entry')
    await commitValue(wrapper, 'prop-max-parallel', '4')
    await chooseOption(wrapper.get('[data-testid="prop-body"]'), 'upgrade-one')
    await settleValidate()

    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]).toEqual({
      id: 'each', type: 'foreach', over: 'batches', as: 'entry', maxParallel: 4, body: 'upgrade-one',
    })
    expect(latestDraft().groups).toEqual(parse(CONTROL_YAML).groups)
  })

  it('edits loop max, body and until fields', async () => {
    const { wrapper } = await mountCanvas(CONTROL_YAML)
    await wrapper.findAll('[data-testid="cf-node"]')[1]?.trigger('click')
    await commitValue(wrapper, 'prop-loop-max', '8')
    await wrapper.get('[data-testid="prop-until-enabled"]').setValue(false)
    await chooseOption(wrapper.get('[data-testid="prop-body"]'), 'deploy-one')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[1]).toEqual({
      id: 'again', type: 'loop', max: 8, body: 'deploy-one',
    })

    await chooseOption(wrapper.get('[data-testid="prop-body"]'), 'upgrade-one')
    await wrapper.get('[data-testid="prop-until-enabled"]').setValue(true)
    await chooseOption(wrapper.get('[data-testid="prop-until-node"]'), 'verify-inner')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[1]?.until).toEqual({ node: 'verify-inner', verify: 'pass' })
  })

  it('shows top-level control nodes and a YAML-only group notice', async () => {
    const { wrapper } = await mountCanvas(CONTROL_YAML)
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(2)
    expect(wrapper.get('[data-testid="groups-yaml-notice"]').text()).toContain('group 内部节点')
  })

  it('duplicating a node copies its nested runtime fields', async () => {
    const { wrapper } = await mountCanvas(RUNTIME_YAML)
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await wrapper.get('[data-testid="duplicate-node"]').trigger('click')
    await settleValidate()
    const nodes = latestDraft().nodes as Array<Record<string, unknown>>
    expect(nodes).toHaveLength(3)
    expect(nodes[0]?.retry).toEqual({ max: 3, on: 'transient', backoffMs: 5000 })
    expect(nodes[0]?.outputs).toEqual([{ name: 'report', type: 'json' }])
    expect(nodes[2]?.retry).toEqual({ max: 3, on: 'transient', backoffMs: 5000 })
    expect(nodes[2]?.outputs).toEqual([{ name: 'report', type: 'json' }])
  })

  it('adds, retypes and removes outputs', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await wrapper.get('[data-testid="prop-output-add"]').trigger('click')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]?.outputs).toEqual([{ name: 'output' }])

    await commitValue(wrapper, 'prop-output-name', 'report')
    await chooseOption(wrapper.get('[data-testid="prop-output-type"]'), 'JSON · json')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]?.outputs).toEqual([{ name: 'report', type: 'json' }])

    await wrapper.get('[data-testid="prop-output-add"]').trigger('click')
    const names = wrapper.findAll('[data-testid="prop-output-name"]')
    await names[1]!.setValue('report')
    await names[1]!.trigger('change')
    expect(wrapper.get('[data-testid="prop-runtime-error"]').text()).toContain('产出名称')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]?.outputs).toEqual([
      { name: 'report', type: 'json' },
      { name: 'output' },
    ])

    await wrapper.findAll('[data-testid="prop-output-remove"]')[1]!.trigger('click')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]?.outputs).toEqual([{ name: 'report', type: 'json' }])
  })

  it('a placeholder for an undeclared input shows the error and undo recovers', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-instructions', '查看 ${input.oops}')
    expect(wrapper.get('[data-testid="yaml-error"]').text()).toContain('UNKNOWN_INPUT')
    await wrapper.get('[data-testid="undo"]').trigger('click')
    expect(wrapper.find('[data-testid="yaml-error"]').exists()).toBe(false)

    await commitValue(wrapper, 'prop-instructions', '先阅读上游产物')
    await settleValidate()
    expect((latestDraft().nodes as Array<Record<string, unknown>>)[0]?.instructions).toBe('先阅读上游产物')
  })

  it('client-side issues mark the node invalid (red) and block save even when the server passes', async () => {
    const { wrapper } = await mountCanvas()
    // command 节点 command 预填空串 → client 预检 error
    await wrapper.find('[data-testid="palette-command"]').trigger('click')
    const cmdNode = wrapper.findAll('[data-testid="cf-node"]').at(-1)
    expect(cmdNode?.classes()).toContain('is-invalid')
    await settleValidate()
    // server 放行（ok:true），但 client error 仍阻断保存
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
    // 表单行内提示
    expect(wrapper.find('[data-testid="node-issues"]').text()).toContain('command 节点缺少必填字段 "command"')
  })

  it('server warnings map to the warning class without blocking save', async () => {
    const orphanYaml = [
      'apiVersion: caesarflow/v1',
      'name: example',
      'targets: [claude-code]',
      'nodes:',
      '  - id: a',
      '    type: agent',
      '    template: spec-writer',
      '  - id: b',
      '    type: agent',
      '    template: planner',
      'edges: []',
    ].join('\n')
    vi.mocked(validatePipeline).mockResolvedValue({
      ok: true,
      warnings: [{ level: 'warning', code: 'ORPHAN_NODE', message: 'node "a" has no edges', node: 'a' }],
    })
    const { wrapper } = await mountCanvas(orphanYaml)
    await settleValidate()
    const nodes = wrapper.findAll('[data-testid="cf-node"]')
    // 仅 mock 了 node "a" 的 warning：标黄的只有被 issue 映射到的节点
    expect(nodes[0]?.classes()).toContain('is-warning')
    expect(nodes[1]?.classes()).not.toContain('is-warning')
    expect(wrapper.find('[data-testid="dsl-error"]').exists()).toBe(false)
    // warning 不阻断：编辑一次产生 dirty 后保存可用
    await nodes[1]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'reviewer')
    await settleValidate()
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeUndefined()
  })

  it('server ok:false surfaces the dsl error banner and disables save', async () => {
    vi.mocked(validatePipeline).mockResolvedValue({ ok: false, error: 'schema validation failed:\n- (root): boom' })
    const { wrapper } = await mountCanvas()
    await settleValidate()
    expect(wrapper.find('[data-testid="dsl-error"]').text()).toContain('schema validation failed')
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
  })

  it('validate request failure (network) shows its own banner, not a fake verdict', async () => {
    vi.mocked(validatePipeline).mockRejectedValue(new ApiError(0, 'network error'))
    const { wrapper } = await mountCanvas()
    await settleValidate()
    expect(wrapper.find('[data-testid="validate-error"]').text()).toContain('网络错误')
    expect(wrapper.find('[data-testid="dsl-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="save"]').attributes('disabled')).toBeDefined()
  })

  it('save puts graphToYaml output and clears dirty on success', async () => {
    vi.mocked(putPipeline).mockResolvedValue({ ok: true })
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    await settleValidate()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(putPipeline)).toHaveBeenCalledTimes(1)
    const [name, yaml] = vi.mocked(putPipeline).mock.calls[0]
    expect(name).toBe('example')
    const doc = parse(yaml as string) as { name: string; nodes: Array<{ id: string; template?: string }> }
    expect(doc.name).toBe('example')
    expect(doc.nodes[0]?.template).toBe('planner')
    expect(wrapper.find('[data-testid="save-message"]').text()).toBe('已保存')
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(false)
  })

  it('save failure (PUT 400) shows the error banner and keeps dirty', async () => {
    vi.mocked(putPipeline).mockRejectedValue(new ApiError(400, 'schema validation failed'))
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    await settleValidate()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="save-error"]').text()).toContain('schema validation failed')
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(true)
  })

  it('deleting a node removes it and cleans up dangling edges', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await wrapper.find('[data-testid="delete-node"]').trigger('click')
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
    expect(wrapper.find('[data-testid="property-form"]').exists()).toBe(false)
    await settleValidate()
    const draft = draftOf()
    expect((draft.nodes as unknown[]).length).toBe(1)
    expect(draft.edges).toEqual([])
  })

  it('deleting a node via the Delete key works too (not while typing in inputs)', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }))
    await flushPromises()
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
    // 焦点在输入控件内时按键不劫持（正常删字符）——事件冒泡到 window 也不删
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    const idInput = wrapper.find('[data-testid="prop-id"]')
    idInput.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await flushPromises()
    expect(wrapper.findAll('[data-testid="cf-node"]')).toHaveLength(1)
  })

  it('connect adds an edge and duplicate connections are ignored', async () => {
    const { wrapper } = await mountCanvas()
    const vm = wrapper.getComponent(Canvas).vm as unknown as { connectEdge(c: { source: string; target: string }): void }
    vm.connectEdge({ source: 'specify', target: 'review' }) // 已存在 → 去重
    vm.connectEdge({ source: 'review', target: 'specify' }) // 新增
    await flushPromises()
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(true)
    await settleValidate()
    const draft = draftOf()
    expect(draft.edges).toEqual([
      ['specify', 'review'],
      ['review', 'specify'],
    ])
  })

  it('edge delete removes only the selected edge', async () => {
    const { wrapper } = await mountCanvas()
    const vm = wrapper.getComponent(Canvas).vm as unknown as { deleteEdge(id: string): void }
    vm.deleteEdge('e-0')
    await settleValidate()
    expect(draftOf().edges).toEqual([])
  })

  it('id rename validates inline and cascades to connected edges', async () => {
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    // 非法 id：行内错误，不提交
    await commitValue(wrapper, 'prop-id', 'Bad Id')
    expect(wrapper.find('[data-testid="prop-id-error"]').text()).toContain('id 必须匹配')
    // 重名：行内错误
    await commitValue(wrapper, 'prop-id', 'review')
    expect(wrapper.find('[data-testid="prop-id-error"]').text()).toBe('id 已存在')
    // 合法改名：节点与边级联
    await commitValue(wrapper, 'prop-id', 'specify-2')
    expect(wrapper.find('[data-testid="prop-id-error"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid="cf-node"]')[0]?.text()).toContain('specify-2')
    await settleValidate()
    const draft = draftOf()
    expect(draft.edges).toEqual([['specify-2', 'review']])
    expect((draft.nodes as Array<{ id: string }>)[0]?.id).toBe('specify-2')
  })

  it('route leave guard confirms before losing unsaved changes', async () => {
    const { wrapper, router } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await router.push('/')
    expect(router.currentRoute.value.path).toBe('/pipelines/example')
    confirmSpy.mockReturnValue(true)
    await router.push('/')
    expect(router.currentRoute.value.path).toBe('/')
    expect(confirmSpy).toHaveBeenCalledWith('未保存的修改将会丢失，确定要离开吗？')
  })

  it('opens the deploy drawer and diffs against the graph targets', async () => {
    vi.mocked(diffPipeline).mockResolvedValue({ plans: [], warnings: [], fingerprint: 'reviewed-plan' })
    const { wrapper } = await mountCanvas()
    expect(wrapper.find('[data-testid="deploy-drawer"]').exists()).toBe(false)
    await wrapper.find('[data-testid="deploy-open"]').trigger('click')
    expect(wrapper.find('[data-testid="deploy-drawer"]').exists()).toBe(true)
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(diffPipeline)).toHaveBeenCalledWith('example', ['claude-code', 'opencode'])
    await wrapper.find('[data-testid="deploy-close"]').trigger('click')
    expect(wrapper.find('[data-testid="deploy-drawer"]').exists()).toBe(false)
  })

  // —— targets 编辑器（头部 chip 多选）——

  /** 单 target 的 yaml（EXAMPLE_YAML 是双选全开，toggle 测试需要非满选起点）。 */
  const CLAUDE_ONLY_YAML = EXAMPLE_YAML.replace('targets: [claude-code, opencode]', 'targets: [claude-code]')

  it('renders targets chips for the CLI_IDS universe with the selected state from the graph', async () => {
    const { wrapper } = await mountCanvas()
    const chips = wrapper.findAll('[data-testid="target-chip"]')
    expect(chips.map(c => c.attributes('data-value'))).toEqual(['claude-code', 'opencode'])
    // EXAMPLE_YAML 双 target → 双选中
    expect(chips[0]?.classes()).toContain('is-on')
    expect(chips[1]?.classes()).toContain('is-on')
  })

  it('toggles a chip into graph.targets and marks dirty with revalidation', async () => {
    const { wrapper } = await mountCanvas(CLAUDE_ONLY_YAML)
    const chips = wrapper.findAll('[data-testid="target-chip"]')
    expect(chips[0]?.classes()).toContain('is-on')
    expect(chips[1]?.classes()).not.toContain('is-on')
    await chips[1]?.trigger('click')
    expect(chips[1]?.classes()).toContain('is-on')
    // targets 变更必须算 dirty（dirty-dot 出现）并触发重新校验
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(true)
    await settleValidate()
    // 挂载与点击的防抖合并（watch 清旧 timer 重排）：唯一一次校验读的是最新图
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    expect(draftOf(0).targets).toEqual(['claude-code', 'opencode'])
  })

  it('deselects a chip as long as one target remains', async () => {
    const { wrapper } = await mountCanvas(CLAUDE_ONLY_YAML)
    // 先加 opencode 再取消 claude → 只剩 opencode（两次变更合并进同一轮防抖校验）
    await wrapper.findAll('[data-testid="target-chip"]')[1]?.trigger('click')
    await wrapper.findAll('[data-testid="target-chip"]')[0]?.trigger('click')
    await settleValidate()
    expect(draftOf(0).targets).toEqual(['opencode'])
  })

  it('rejects deselecting the last target with a Chinese hint and no dirty flag', async () => {
    const { wrapper } = await mountCanvas(CLAUDE_ONLY_YAML)
    await settleValidate() // 挂载加载触发的那轮校验落地（之后无新校验）
    await wrapper.findAll('[data-testid="target-chip"]')[0]?.trigger('click')
    expect(wrapper.find('[data-testid="targets-hint"]').text()).toContain('至少保留一个')
    // 回退：chip 仍选中、图未变（不触发新校验、不计 dirty）
    expect(wrapper.findAll('[data-testid="target-chip"]')[0]?.classes()).toContain('is-on')
    expect(vi.mocked(validatePipeline)).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="dirty-dot"]').exists()).toBe(false)
    await settleValidate()
    expect(draftOf(0).targets).toEqual(['claude-code'])
  })

  it('save persists the edited targets to disk', async () => {
    vi.mocked(putPipeline).mockResolvedValue({ ok: true })
    const { wrapper } = await mountCanvas(CLAUDE_ONLY_YAML)
    await wrapper.findAll('[data-testid="target-chip"]')[1]?.trigger('click')
    await settleValidate()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(putPipeline)).toHaveBeenCalledTimes(1)
    const doc = parse(vi.mocked(putPipeline).mock.calls[0][1] as string) as { targets: string[] }
    expect(doc.targets).toEqual(['claude-code', 'opencode'])
  })

  // —— beforeunload 守卫（dirty 时拦截标签页关闭/刷新）——

  it('registers a beforeunload handler while dirty and unregisters once saved', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    vi.mocked(putPipeline).mockResolvedValue({ ok: true })
    const { wrapper } = await mountCanvas()
    // 未 dirty：不注册（挂载期只有 keydown 监听）
    expect(addSpy.mock.calls.filter(([type]) => type === 'beforeunload')).toHaveLength(0)
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    expect(addSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function))
    // handler 触发浏览器原生确认：preventDefault + returnValue 置串。
    // jsdom 未实现 BeforeUnloadEvent（其 Event.returnValue 是 boolean 存取器），
    // 用最小形状的桩对象断言赋值行为本身
    const handler = addSpy.mock.calls.find(([type]) => type === 'beforeunload')?.[1] as (e: BeforeUnloadEvent) => void
    const evt = { preventDefault: vi.fn(), returnValue: '' } as unknown as BeforeUnloadEvent
    handler(evt)
    expect(evt.preventDefault).toHaveBeenCalledTimes(1)
    expect(evt.returnValue).toBe('未保存的修改将会丢失')
    // 保存成功 → 失脏 → 注销（同一 handler 引用）
    await settleValidate()
    await wrapper.find('[data-testid="save"]').trigger('click')
    await flushPromises()
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', handler)
  })

  it('unregisters the beforeunload handler on unmount even while dirty (leak guard)', async () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { wrapper } = await mountCanvas()
    await wrapper.findAll('[data-testid="cf-node"]')[0]?.trigger('click')
    await commitValue(wrapper, 'prop-template', 'planner')
    removeSpy.mockClear() // 挂载/编辑期可能有过其它监听注销，只看卸载这一次
    wrapper.unmount()
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function))
  })
})
