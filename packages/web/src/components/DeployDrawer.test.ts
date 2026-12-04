/**
 * DeployDrawer 组件测试：api client 全 mock（保留真实 ApiError）。
 * 覆盖 targets 多选联动 diff 请求体、选择变更重置 diff、plan/逐文件行级
 * diff 渲染、warnings 黄条、confirm 门禁（逐 plan 勾选）、deploy 结果与
 * 回滚提示、422/400 判别载荷展示、网络错误条、close 事件。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, deployPipeline, diffPipeline, type DiffResult, type DeployRunResult, type PlanDTO } from '../lib/api'
import { diffLines } from '../lib/diff'
import DeployDrawer from './DeployDrawer.vue'

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  diffPipeline: vi.fn(),
  deployPipeline: vi.fn(),
}))

// diffLines 包装真实实现（行级渲染断言依赖真实 LCS 输出），仅记录调用——
// 供 memo 断言：每文件只在 plans 变化时计算一次，而非每次重渲染重算
vi.mock('../lib/diff', async importOriginal => {
  const real = await importOriginal<typeof import('../lib/diff')>()
  return { ...real, diffLines: vi.fn(real.diffLines) }
})

const TARGETS = ['claude-code', 'opencode'] as const

const PLAN: PlanDTO = {
  target: 'claude-code',
  files: [],
  diffs: [
    { path: 'CLAUDE.md', status: 'modify', before: 'keep\nold line\nend', after: 'keep\nnew line\nend' },
    { path: 'commands/new.md', status: 'create', before: null, after: 'fresh\n' },
    { path: 'same.md', status: 'unchanged', before: 'a\n', after: 'a\n' },
  ],
  counts: { create: 1, modify: 1, unchanged: 1 },
}

const DIFF: DiffResult = { plans: [PLAN], warnings: [], fingerprint: 'reviewed-plan' }

const DEPLOYED: DeployRunResult = {
  results: [{ target: 'claude-code', written: 2, backupDir: '/proj/.caesarflow/backup/x' }],
  warnings: [],
}

/** 按 target 找 checkbox（testid 在 input 上，用 element.value 匹配）。 */
function targetBox(wrapper: ReturnType<typeof mount>, target: string) {
  return wrapper.findAll('[data-testid="deploy-target"]').find(el => (el.element as HTMLInputElement).value === target)
}

/** 走完「生成 diff」并等待承诺落地。 */
async function generate(wrapper: ReturnType<typeof mount>): Promise<void> {
  vi.mocked(diffPipeline).mockResolvedValue(DIFF)
  await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
  await flushPromises()
}

beforeEach(() => {
  vi.mocked(diffPipeline).mockReset()
  vi.mocked(deployPipeline).mockReset()
})

afterEach(() => {
  // clearAllMocks 而非 restoreAllMocks：diffLines 的包装真实实现必须跨用例
  // 存活（restoreAllMocks 会把 vi.fn 的实现重置为空，行级渲染全断）；
  // api mock 由 beforeEach mockReset 重置，这里只需清调用记录
  vi.clearAllMocks()
})

function mountDrawer() {
  return mount(DeployDrawer, { props: { name: 'demo', targets: [...TARGETS] } })
}

describe('DeployDrawer', () => {
  it('defaults all targets selected and posts the remaining ones after unchecking', async () => {
    const wrapper = mountDrawer()
    const boxes = wrapper.findAll('[data-testid="deploy-target"]')
    expect(boxes).toHaveLength(2)
    expect((boxes[0]?.element as HTMLInputElement).checked).toBe(true)
    expect((boxes[1]?.element as HTMLInputElement).checked).toBe(true)
    await targetBox(wrapper, 'opencode')?.setValue(false)
    vi.mocked(diffPipeline).mockResolvedValue(DIFF)
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(diffPipeline)).toHaveBeenCalledWith('demo', ['claude-code'])
  })

  it('resets the diff when the target selection changes', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    expect(wrapper.findAll('[data-testid="deploy-plan"]')).toHaveLength(1)
    await targetBox(wrapper, 'opencode')?.setValue(false)
    expect(wrapper.find('[data-testid="deploy-plan"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="deploy-confirm-write"]').attributes('disabled')).toBeDefined()
  })

  it('renders per-plan counts and line-level diffs with kind classes', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    const plan = wrapper.find('[data-testid="deploy-plan"]')
    expect(plan.text()).toContain('claude-code')
    expect(plan.find('[data-testid="deploy-plan-counts"]').text()).toContain('1 新建')
    expect(plan.find('[data-testid="deploy-plan-counts"]').text()).toContain('1 更新')
    expect(plan.find('[data-testid="deploy-plan-counts"]').text()).toContain('1 无变更')
    const files = wrapper.findAll('[data-testid="deploy-file"]')
    expect(files).toHaveLength(3)
    expect(files[0]?.attributes('data-status')).toBe('modify')
    const modifyLines = files[0]?.findAll('[data-testid="deploy-line"]') ?? []
    expect(modifyLines.map(l => l.attributes('data-kind'))).toEqual(['same', 'del', 'add', 'same'])
    expect(modifyLines[1]?.text()).toBe('- old line')
    expect(modifyLines[2]?.text()).toBe('+ new line')
    // create（before null）→ 全绿 add
    const createLines = files[1]?.findAll('[data-testid="deploy-line"]') ?? []
    expect(createLines.map(l => l.attributes('data-kind'))).toEqual(['add'])
    // unchanged → 全灰 same
    const sameLines = files[2]?.findAll('[data-testid="deploy-line"]') ?? []
    expect(sameLines.map(l => l.attributes('data-kind'))).toEqual(['same'])
  })

  it('shows loader warnings as a yellow bar', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockResolvedValue({
      ...DIFF,
      plans: [PLAN],
      warnings: [{ level: 'warning', code: 'ORPHAN_NODE', message: 'orphan node "extra"', node: 'extra' }],
    })
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-warnings"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="deploy-warnings"]').text()).toContain('orphan node "extra"')
  })

  it('gates the write button on per-plan confirmation checkboxes', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    const write = wrapper.find('[data-testid="deploy-confirm-write"]')
    expect(write.attributes('disabled')).toBeDefined()
    await wrapper.find('[data-testid="deploy-confirm"]').setValue(true)
    expect(write.attributes('disabled')).toBeUndefined()
  })

  it('does not require confirmation for plans without changes', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockResolvedValue({
      ...DIFF,
      plans: [{ ...PLAN, counts: { create: 0, modify: 0, unchanged: 3 } }],
      warnings: [],
    })
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-confirm"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="deploy-confirm-write"]').attributes('disabled')).toBeUndefined()
  })

  it('deploys with confirm and renders results plus the rollback hint', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    await wrapper.find('[data-testid="deploy-confirm"]').setValue(true)
    vi.mocked(deployPipeline).mockResolvedValue(DEPLOYED)
    await wrapper.find('[data-testid="deploy-confirm-write"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(deployPipeline)).toHaveBeenCalledWith('demo', { confirm: true, targets: [...TARGETS], fingerprint: DIFF.fingerprint })
    const results = wrapper.findAll('[data-testid="deploy-result"]')
    expect(results).toHaveLength(1)
    expect(results[0]?.text()).toContain('claude-code')
    expect(results[0]?.text()).toContain('2')
    expect(wrapper.find('[data-testid="deploy-rollback"]').text()).toContain('caesarflow rollback')
  })

  it('shows the unchanged notice when nothing had to be written', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    await wrapper.find('[data-testid="deploy-confirm"]').setValue(true)
    vi.mocked(deployPipeline).mockResolvedValue({ results: [], unchanged: true, warnings: [] })
    await wrapper.find('[data-testid="deploy-confirm-write"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-unchanged"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="deploy-result"]')).toHaveLength(0)
  })

  it('renders the invalid-dsl 422 payload with a fix hint', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockRejectedValue(
      new ApiError(422, 'invalid dsl', { status: 'invalid-dsl', error: 'edges: cycle detected' }),
    )
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    const payload = wrapper.find('[data-testid="deploy-payload"]')
    expect(payload.exists()).toBe(true)
    expect(payload.text()).toContain('修正后重试')
    expect(payload.text()).toContain('edges: cycle detected')
    expect(wrapper.find('[data-testid="deploy-error"]').exists()).toBe(false)
  })

  it('renders the invalid-targets 422 payload', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockRejectedValue(
      new ApiError(422, 'invalid targets', { status: 'invalid-targets', error: 'unknown targets: opencode' }),
    )
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-payload"]').text()).toContain('unknown targets: opencode')
  })

  it('renders the missing-templates 422 payload as a node/template list', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockRejectedValue(
      new ApiError(422, 'missing templates', {
        status: 'missing-templates',
        issues: [{ node: 'review', template: 'ghost-agent' }],
      }),
    )
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    const payload = wrapper.find('[data-testid="deploy-payload"]')
    expect(payload.text()).toContain('缺少模板')
    expect(payload.text()).toContain('review')
    expect(payload.text()).toContain('ghost-agent')
  })

  it('shows a network error bar on status 0 ApiError', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockRejectedValue(new ApiError(0, 'network error'))
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-error"]').text()).toContain('网络错误')
    expect(wrapper.find('[data-testid="deploy-payload"]').exists()).toBe(false)
  })

  it('disables the generate button while a diff request is in flight', async () => {
    const wrapper = mountDrawer()
    let resolveDiff: (v: DiffResult) => void = () => {}
    vi.mocked(diffPipeline).mockImplementation(
      () => new Promise<DiffResult>((resolve) => { resolveDiff = resolve }),
    )
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    expect(wrapper.find('[data-testid="deploy-diff"]').attributes('disabled')).toBeDefined()
    resolveDiff(DIFF)
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-diff"]').attributes('disabled')).toBeUndefined()
  })

  it('disables target checkboxes while a diff request is in flight', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockImplementation(() => new Promise<DiffResult>(() => {}))
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    const box = wrapper.findAll('[data-testid="deploy-target"]')[0]
    expect((box?.element as HTMLInputElement).disabled).toBe(true)
  })

  it('discards a stale diff response when the selection changed mid-flight', async () => {
    const wrapper = mountDrawer()
    let resolveFirst: (v: DiffResult) => void = () => {}
    vi.mocked(diffPipeline).mockImplementationOnce(
      () => new Promise<DiffResult>((resolve) => { resolveFirst = resolve }),
    )
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    // 在途时改选择：checkbox 已禁用（belt-and-braces），DOM 路径走不通——
    // 经 setup state 直接改（与 CanvasView vm 入口同模式），模拟竞态
    ;(wrapper.vm as unknown as { selected: string[] }).selected = ['claude-code']
    await flushPromises()
    // 迟到的首个响应（对应旧选择）必须整包丢弃
    resolveFirst(DIFF)
    await flushPromises()
    expect(wrapper.find('[data-testid="deploy-plan"]').exists()).toBe(false)
    // 对新选择重新 diff → 请求体是新 targets，结果照常展示
    vi.mocked(diffPipeline).mockResolvedValue(DIFF)
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(diffPipeline)).toHaveBeenNthCalledWith(1, 'demo', ['claude-code', 'opencode'])
    expect(vi.mocked(diffPipeline)).toHaveBeenNthCalledWith(2, 'demo', ['claude-code'])
    expect(wrapper.findAll('[data-testid="deploy-plan"]')).toHaveLength(1)
  })

  it('falls back to the generic error bar when a 422 payload is malformed', async () => {
    const wrapper = mountDrawer()
    vi.mocked(diffPipeline).mockRejectedValue(new ApiError(422, 'invalid dsl', { status: 'invalid-dsl' }))
    await wrapper.find('[data-testid="deploy-diff"]').trigger('click')
    await flushPromises()
    // 判别 status 命中但载荷形状损坏：不静默——落到通用错误条
    expect(wrapper.find('[data-testid="deploy-payload"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="deploy-error"]').text()).toContain('diff 失败 (422)')
  })

  it('clears the diff after a successful deploy so it cannot be replayed', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    await wrapper.find('[data-testid="deploy-confirm"]').setValue(true)
    vi.mocked(deployPipeline).mockResolvedValue(DEPLOYED)
    await wrapper.find('[data-testid="deploy-confirm-write"]').trigger('click')
    await flushPromises()
    // plans/confirms 清空 → 二次点击不可能对陈旧 diff 重复写盘
    expect(wrapper.findAll('[data-testid="deploy-plan"]')).toHaveLength(0)
    expect(wrapper.find('[data-testid="deploy-confirm-write"]').attributes('disabled')).toBeDefined()
    // 结果清单与回滚提示仍在
    expect(wrapper.findAll('[data-testid="deploy-result"]')).toHaveLength(1)
    expect(wrapper.find('[data-testid="deploy-rollback"]').exists()).toBe(true)
  })

  it('computes per-file diffs once and memoizes them across re-renders', async () => {
    const wrapper = mountDrawer()
    await generate(wrapper)
    // 3 个文件 → 恰好 3 次 LCS（plans 变化时各算一次）
    expect(vi.mocked(diffLines)).toHaveBeenCalledTimes(PLAN.diffs.length)
    // 勾选确认触发重渲染 → memo 缓存生效，调用数不再随渲染增长
    await wrapper.find('[data-testid="deploy-confirm"]').setValue(true)
    expect(vi.mocked(diffLines)).toHaveBeenCalledTimes(PLAN.diffs.length)
  })

  it('emits close when the close button is clicked', async () => {
    const wrapper = mountDrawer()
    await wrapper.find('[data-testid="deploy-close"]').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
