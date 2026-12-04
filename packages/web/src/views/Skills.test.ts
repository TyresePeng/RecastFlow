/**
 * Skills 技能库视图组件测试：api client 全 mock（保留真实 ApiError 类——
 * 错误分支靠 instanceof 分型）。覆盖：后台风格表格（四列 + 内容预览 +
 * 操作列）、搜索过滤（name/description/preview 子串、大小写不敏感、
 * filter-empty）、筛选条（分类动态聚合/未分类桶、来源三桶 内置/手动/导入、
 * 状态启停、仓库（origin 动态聚合）、强度 温和/严格、与搜索 AND 组合、
 * 旧 server 无字段退化）、表格九列（分类/来源/仓库/已导入/强度独立列）、分页（每页
 * 10 行、页 chip/上一页下一页、边界禁用、搜索/筛选变更回第一页、单页隐藏）、
 * 分类/来源徽标、行内
 * 分类编辑（回执驱动 + 空串清除 + 前端超长拦截 + 区块级错误条）、内置行
 * 无编辑/删除、新建（ID_PATTERN 即时提示 + 409 错误条）、编辑保存（编辑
 * 按钮 → GET 原文回填 → PUT →「已保存」）与迟到响应守卫、删除确认流、
 * 启用/禁用开关（回执驱动 + 置灰徽标）、部署 chips 多选与结果反馈（含
 * 禁用产物回收）、加载失败错误条、空态。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, createSkill, deleteSkill, deployOneSkill, deploySkills, discoverGitHubSkills, getBootstrapSettings, getSkill, importGitHubSkills, listSkills, updateBootstrapDefault, updateSkill, updateSkillCategory, updateSkillEnabled, updateSkillIntensity, type SkillDetail, type SkillSummary } from '../lib/api'
import Skills from './Skills.vue'

enableAutoUnmount(afterEach)

vi.mock('../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  listSkills: vi.fn(),
  getSkill: vi.fn(),
  createSkill: vi.fn(),
  updateSkill: vi.fn(),
  updateSkillEnabled: vi.fn(),
  updateSkillCategory: vi.fn(),
  deleteSkill: vi.fn(),
  deploySkills: vi.fn(),
  deployOneSkill: vi.fn(),
  getBootstrapSettings: vi.fn(),
  updateBootstrapDefault: vi.fn(),
  updateSkillIntensity: vi.fn(),
  discoverGitHubSkills: vi.fn(),
  importGitHubSkills: vi.fn(),
}))

const SKILLS: SkillSummary[] = [
  { name: 'alpha', source: 'local', description: 'local alpha skill', enabled: true, preview: 'alpha body first line' },
  { name: 'git-workflow', source: 'builtin', description: 'builtin git workflow', enabled: true, preview: 'conventional commit flow' },
]

/** 双本地卡片列表（编辑器竞态/保存切卡用：需要两张可点开的本地卡片）。 */
const TWO_LOCAL: SkillSummary[] = [
  { name: 'alpha', source: 'local', description: 'local alpha skill' },
  { name: 'beta', source: 'local', description: 'local beta skill' },
]

/** 筛选用 fixture：category（自由词）/ origin（GitHub 导入出处）/ enabled /
 * intensity 齐备——分类动态聚合、来源三桶（内置/手动/导入）、仓库与强度
 * 筛选都靠它。 */
const FILTER_SKILLS: SkillSummary[] = [
  { name: 'alpha', source: 'local', description: 'local alpha skill', enabled: true, category: 'testing', intensity: 'strict' },
  { name: 'beta', source: 'local', description: 'local beta skill', enabled: false },
  {
    name: 'imported-one', source: 'local', description: 'from github', enabled: true, category: 'testing',
    origin: { owner: 'obra', repo: 'superpowers', ref: 'main', path: 'skills/imported-one/SKILL.md', importedAt: '2026-11-01T00:00:00.000Z' },
  },
  { name: 'git-workflow', source: 'builtin', description: 'builtin git workflow', enabled: true, category: 'git' },
]

/** 分页 fixture：25 张本地卡片，PAGE_SIZE=10 → 3 页（10/10/5）。 */
const PAGED_SKILLS: SkillSummary[] = Array.from({ length: 25 }, (_, i) => ({
  name: `skill-${String(i + 1).padStart(2, '0')}`,
  source: 'local' as const,
  description: `paged skill ${i + 1}`,
  enabled: true,
}))

/** 挂载技能库视图并等待 onMounted 的加载链（listSkills）完成。 */
async function mountSkills() {
  const wrapper = mount(Skills, { attachTo: document.body, global: { stubs: { teleport: true } } })
  await flushPromises()
  return wrapper
}

/** 新建/部署收进折叠面板：走表单流的用例先点工具栏按钮展开。 */
async function openCreatePanel(wrapper: Awaited<ReturnType<typeof mountSkills>>) {
  await wrapper.find('[data-testid="skill-create-open"]').trigger('click')
}

async function openDeployPanel(wrapper: Awaited<ReturnType<typeof mountSkills>>) {
  await wrapper.find('[data-testid="skill-deploy-open"]').trigger('click')
}

async function openImportPanel(wrapper: Awaited<ReturnType<typeof mountSkills>>) {
  await wrapper.find('[data-testid="skill-import-open"]').trigger('click')
}

/** 导入面板：填 URL → 点发现 → 等待清单渲染。 */
async function discoverImportRows(wrapper: Awaited<ReturnType<typeof mountSkills>>) {
  await openImportPanel(wrapper)
  await wrapper.find('[data-testid="skill-import-url"]').setValue('owner/repo')
  await wrapper.find('[data-testid="skill-import-discover"]').trigger('click')
  await flushPromises()
}

beforeEach(() => {
  // 深拷贝：开关测试会就地改写卡片对象的 enabled（服务端回执驱动），共享
  // 的 SKILLS 常量不得被跨用例污染
  vi.mocked(listSkills).mockReset().mockResolvedValue(SKILLS.map(s => ({ ...s })))
  vi.mocked(getSkill).mockReset().mockResolvedValue({ name: 'alpha', source: 'local', body: '# Alpha\n\nalpha body' })
  vi.mocked(createSkill).mockReset().mockResolvedValue({ file: 'skills/alpha/SKILL.md', name: 'alpha' })
  vi.mocked(updateSkill).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(updateSkillEnabled).mockReset().mockResolvedValue({ ok: true, name: 'alpha', enabled: false })
  vi.mocked(updateSkillCategory).mockReset().mockImplementation(async (name: string, category: string | null) => ({ ok: true as const, name, category }))
  vi.mocked(deleteSkill).mockReset().mockResolvedValue(undefined)
  vi.mocked(deploySkills).mockReset().mockResolvedValue({
    results: [{ target: 'claude-code', written: 1, backupDir: null }],
    warnings: [],
  })
  vi.mocked(deployOneSkill).mockReset().mockResolvedValue({
    results: [{ target: 'claude-code', written: 1, backupDir: null }],
    warnings: [],
  })
  vi.mocked(getBootstrapSettings).mockReset().mockResolvedValue({ default: 'normal' })
  vi.mocked(updateBootstrapDefault).mockReset().mockImplementation(async (value: 'off' | 'normal' | 'strict') => ({ ok: true as const, default: value }))
  vi.mocked(updateSkillIntensity).mockReset().mockImplementation(async (name: string, intensity: 'normal' | 'strict') => ({ ok: true as const, name, intensity }))
  vi.mocked(discoverGitHubSkills).mockReset().mockResolvedValue({
    repo: { owner: 'owner', repo: 'repo' },
    ref: 'main',
    warnings: [],
    skills: [
      { name: 'new-one', path: 'skills/new-one/SKILL.md', description: 'imported skill', conflict: null, valid: true },
      { name: 'git-workflow', path: 'skills/git-workflow/SKILL.md', description: 'shadows builtin', conflict: 'builtin', valid: true },
      { name: 'sample-update', path: 'skills/sample-update/SKILL.md', description: 'local conflict', conflict: 'local', valid: true },
      { name: 'Bad Name', path: 'skills/Bad Name/SKILL.md', description: 'invalid name', conflict: null, valid: false },
    ],
  })
  vi.mocked(importGitHubSkills).mockReset().mockResolvedValue({
    imported: ['new-one'],
    skipped: [{ name: 'sample-update', reason: 'exists' }],
    warnings: [],
  })
})

describe('Skills', () => {
  it('renders skill cards with name, source badge and description', async () => {
    const wrapper = await mountSkills()
    const cards = wrapper.findAll('[data-testid="skill-card"]')
    expect(cards).toHaveLength(2)
    expect(cards[0]?.text()).toContain('alpha')
    expect(cards[0]?.text()).toContain('local alpha skill')
    const badges = cards.map(c => c.find('[data-testid="skill-source"]'))
    expect(badges[0]?.attributes('data-source')).toBe('manual')
    expect(badges[0]?.text()).toBe('手动')
    expect(badges[1]?.attributes('data-source')).toBe('builtin')
    expect(badges[1]?.text()).toBe('内置')
  })

  it('renders selection, content preview and action-less builtin rows', async () => {
    const wrapper = await mountSkills()
    expect(wrapper.find('[data-testid="skills-table"]').exists()).toBe(true)
    const headers = wrapper.findAll('th').map(th => th.text())
    expect(headers).toEqual(['', '名称', '分类', '来源', '仓库', '已导入', '强度', '描述', '内容', '操作'])
    const rows = wrapper.findAll('[data-testid="skill-card"]')
    // 内容列展示 preview；本地行带编辑/开关/删除三枚按钮
    expect(rows[0]?.text()).toContain('alpha body first line')
    expect(rows[0]?.find('[data-testid="skill-edit"]').exists()).toBe(true)
    expect(rows[0]?.find('[data-testid="skill-toggle"]').exists()).toBe(true)
    expect(rows[0]?.find('[data-testid="skill-delete"]').exists()).toBe(true)
    // 内置行无编辑/开关/删除（操作列只有 查看 + 分类）
    expect(rows[1]?.find('[data-testid="skill-edit"]').exists()).toBe(false)
    expect(rows[1]?.find('[data-testid="skill-toggle"]').exists()).toBe(false)
    expect(rows[1]?.find('[data-testid="skill-delete"]').exists()).toBe(false)
    expect(rows[1]?.find('[data-testid="skill-category-edit"]').exists()).toBe(true)
  })

  it('opens create and deploy as separate dialogs over the list', async () => {
    const wrapper = await mountSkills()
    // 缺省只留工具栏 + 表格，表单不占屏
    expect(wrapper.find('[data-testid="skill-create-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="skill-deploy-button"]').exists()).toBe(false)
    await openCreatePanel(wrapper)
    expect(wrapper.get('[role="dialog"]').find('[data-testid="skill-create-name"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-deploy-button"]').exists()).toBe(false)
    await wrapper.get('[data-testid="app-modal-close"]').trigger('click')
    await openDeployPanel(wrapper)
    expect(wrapper.get('[role="dialog"]').find('[data-testid="skill-deploy-button"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-create-name"]').exists()).toBe(false)
    await wrapper.get('[data-testid="app-modal-close"]').trigger('click')
    expect(wrapper.find('[data-testid="skill-deploy-button"]').exists()).toBe(false)
  })

  it('filters rows with the search box across name/description/preview and shows a filter-empty state', async () => {
    const wrapper = await mountSkills()
    const input = wrapper.find('[data-testid="skill-search"]')
    // 按名称过滤
    await input.setValue('alpha')
    let rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('alpha')
    // 按描述命中（空格分词不做——纯子串匹配，'git workflow' 命中描述原文）
    await input.setValue('git workflow')
    rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('git-workflow')
    // 按内容预览命中
    await input.setValue('conventional commit')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(1)
    // 无命中 → filter-empty，表格隐藏
    await input.setValue('zzz-no-hit')
    expect(wrapper.find('[data-testid="skills-filter-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skills-table"]').exists()).toBe(false)
    // 大小写不敏感；清空恢复全量
    await input.setValue('ALPHA')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(1)
    await input.setValue('')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(2)
  })

  it('hides edit/delete actions on builtin cards and shows them on local cards', async () => {
    const wrapper = await mountSkills()
    const cards = wrapper.findAll('[data-testid="skill-card"]')
    // 内置卡片（与内置同名被本地覆盖前的判定以列表 DTO 为准）：无任何操作按钮
    expect(cards[1]?.find('[data-testid="skill-delete"]').exists()).toBe(false)
    // 本地卡片：删除按钮在场
    expect(cards[0]?.find('[data-testid="skill-delete"]').exists()).toBe(true)
  })

  it('creates a skill from the form and refreshes the list', async () => {
    vi.mocked(listSkills).mockResolvedValueOnce(SKILLS).mockResolvedValueOnce([
      ...SKILLS,
      { name: 'my-skill', source: 'local', description: 'My skill' },
    ])
    const wrapper = await mountSkills()
    await openCreatePanel(wrapper)
    await wrapper.find('[data-testid="skill-create-name"]').setValue('my-skill')
    await wrapper.find('[data-testid="skill-create-body"]').setValue('# My skill\n\nstep one')
    await wrapper.find('[data-testid="skill-create-submit"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(createSkill)).toHaveBeenCalledWith('my-skill', '# My skill\n\nstep one')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="skill-create-error"]').exists()).toBe(false)
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="skills-table"]').text()).toContain('my-skill')
    await openCreatePanel(wrapper)
    expect((wrapper.find('[data-testid="skill-create-name"]').element as HTMLInputElement).value).toBe('')
  })

  it('shows an instant hint for names violating ID_PATTERN and blocks submission', async () => {
    const wrapper = await mountSkills()
    await openCreatePanel(wrapper)
    await wrapper.find('[data-testid="skill-create-name"]').setValue('Bad Name!')
    expect(wrapper.find('[data-testid="skill-create-hint"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-create-submit"]').attributes('disabled')).toBeDefined()
    await wrapper.find('[data-testid="skill-create-submit"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(createSkill)).not.toHaveBeenCalled()
  })

  it('shows the server message when create conflicts (409 builtin shadow / exists)', async () => {
    vi.mocked(createSkill).mockRejectedValue(new ApiError(409, 'skill name conflicts with a builtin skill'))
    const wrapper = await mountSkills()
    await openCreatePanel(wrapper)
    await wrapper.find('[data-testid="skill-create-name"]').setValue('git-workflow')
    await wrapper.find('[data-testid="skill-create-body"]').setValue('shadow attempt')
    await wrapper.find('[data-testid="skill-create-submit"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="skill-create-error"]').text()).toContain('conflicts with a builtin skill')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(1)
  })

  it('opens the editor via the row edit button with the fetched raw body, saves via PUT and shows the saved feedback', async () => {
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    await card?.find('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    // 编辑区在本地卡片点开后出现，textarea 载入 GET 原文
    const editor = wrapper.find('[data-testid="skill-editor"]')
    expect(editor.exists()).toBe(true)
    expect(vi.mocked(getSkill)).toHaveBeenCalledWith('alpha')
    expect((wrapper.find('[data-testid="skill-editor-body"]').element as HTMLTextAreaElement).value).toBe('# Alpha\n\nalpha body')
    // 「已保存」反馈初始不出现
    expect(wrapper.find('[data-testid="skill-editor-saved"]').exists()).toBe(false)
    await wrapper.find('[data-testid="skill-editor-body"]').setValue('# Rewritten\n\nnew body')
    await wrapper.find('[data-testid="skill-editor-save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkill)).toHaveBeenCalledWith('alpha', '# Rewritten\n\nnew body')
    expect(wrapper.find('[data-testid="skill-editor-saved"]').text()).toBe('已保存')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(2)
  })

  it('keeps an unsaved draft when closing the editor until discard is confirmed', async () => {
    const wrapper = await mountSkills()
    await wrapper.get('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="skill-editor-body"]').setValue('# Unsaved draft')
    await wrapper.get('[data-testid="skill-editor-close"]').trigger('click')
    expect(wrapper.get('[data-testid="skill-editor-body"]').element).toHaveProperty('value', '# Unsaved draft')
    const discard = wrapper.findAll('button').find(button => button.text() === '放弃修改')
    expect(discard).toBeDefined()
    await discard?.trigger('click')
    expect(wrapper.find('[data-testid="skill-editor"]').exists()).toBe(false)
    expect(updateSkill).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('discards a stale editor load when switching cards before the first body resolves', async () => {
    // A 慢 B 快：alpha 的 getSkill 挂起，beta 立即回填
    vi.mocked(listSkills).mockResolvedValue(TWO_LOCAL)
    let resolveAlpha: (v: SkillDetail) => void = () => {}
    vi.mocked(getSkill).mockImplementation((name: string) =>
      name === 'alpha'
        ? new Promise<SkillDetail>((resolve) => { resolveAlpha = resolve })
        : Promise.resolve({ name, source: 'local', body: `# ${name}\n\n${name} body` }),
    )
    const wrapper = await mountSkills()
    const cards = wrapper.findAll('[data-testid="skill-card"]')
    await cards[0]?.find('[data-testid="skill-edit"]').trigger('click') // 点 alpha：加载挂起（编辑行已展开）
    await cards[1]?.find('[data-testid="skill-edit"]').trigger('click') // 点 beta：立即切换编辑对象并回填
    await flushPromises()
    expect((wrapper.find('[data-testid="skill-editor-body"]').element as HTMLTextAreaElement).value).toBe('# beta\n\nbeta body')
    // alpha 的迟到响应整包丢弃：不得把 A 正文串写进 B 的编辑区
    resolveAlpha({ name: 'alpha', source: 'local', body: '# Alpha\n\nalpha body' })
    await flushPromises()
    expect((wrapper.find('[data-testid="skill-editor-body"]').element as HTMLTextAreaElement).value).toBe('# beta\n\nbeta body')
    // 保存写当前编辑对象（B），不是迟到的 A
    await wrapper.find('[data-testid="skill-editor-body"]').setValue('# beta rewritten')
    await wrapper.find('[data-testid="skill-editor-save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkill)).toHaveBeenCalledWith('beta', '# beta rewritten')
    expect(wrapper.find('[data-testid="skill-editor-saved"]').text()).toBe('已保存')
  })

  it('does not show the saved feedback when the user switches cards during a save', async () => {
    vi.mocked(listSkills).mockResolvedValue(TWO_LOCAL)
    vi.mocked(getSkill).mockImplementation((name: string) =>
      Promise.resolve({ name, source: 'local', body: `# ${name}\n\n${name} body` }))
    let resolveUpdate: (v: { ok: true }) => void = () => {}
    vi.mocked(updateSkill).mockImplementation(
      () => new Promise((resolve) => { resolveUpdate = resolve }),
    )
    const wrapper = await mountSkills()
    const cards = wrapper.findAll('[data-testid="skill-card"]')
    await cards[0]?.find('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    await wrapper.find('[data-testid="skill-editor-body"]').setValue('# alpha rewritten')
    await wrapper.find('[data-testid="skill-editor-save"]').trigger('click')
    // PUT 在途切到 beta：编辑对象已变
    await cards[1]?.find('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    resolveUpdate({ ok: true })
    await flushPromises()
    // 正文确已落盘（列表照刷），但「已保存」不得串写给 beta 的编辑区
    expect(vi.mocked(updateSkill)).toHaveBeenCalledWith('alpha', '# alpha rewritten')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(2)
    expect(wrapper.find('[data-testid="skill-editor-saved"]').exists()).toBe(false)
  })

  it('does not reload the editor when typing Enter inside the editor textarea', async () => {
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    await card?.find('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    const textarea = wrapper.find('[data-testid="skill-editor-body"]')
    await textarea.setValue('# Modified')
    // markdown 换行 = 编辑区内的 Enter：不得冒泡成卡片点击（会重载原文、清掉未保存内容）
    await textarea.trigger('keydown.enter')
    expect(vi.mocked(getSkill)).toHaveBeenCalledTimes(1)
    expect((wrapper.find('[data-testid="skill-editor-body"]').element as HTMLTextAreaElement).value).toBe('# Modified')
  })

  it('keeps keyboard activation of the delete button from also opening the editor', async () => {
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    const del = card?.find('[data-testid="skill-delete"]')
    // 键盘激活按钮 = keydown（冒泡被 .actions 拦截）+ click（激活删除确认）
    await del?.trigger('keydown.enter')
    await del?.trigger('click')
    expect(wrapper.find('[data-testid="skill-editor"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="skill-delete-confirm"]').exists()).toBe(true)
  })

  it('deletes a local skill only after the inline Chinese confirmation', async () => {
    vi.mocked(listSkills).mockResolvedValueOnce(SKILLS).mockResolvedValueOnce([SKILLS[1] as SkillSummary])
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    await card?.find('[data-testid="skill-delete"]').trigger('click')
    // 确认门禁：首次点击只展开确认，未发请求
    expect(vi.mocked(deleteSkill)).not.toHaveBeenCalled()
    const confirmBtn = wrapper.find('[data-testid="skill-delete-confirm"]')
    expect(confirmBtn.text()).toContain('确认删除')
    await confirmBtn.trigger('click')
    await flushPromises()
    expect(vi.mocked(deleteSkill)).toHaveBeenCalledWith('alpha')
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(2)
  })

  it('surfaces delete failures in the block-level error bar (visible without the editor open)', async () => {
    vi.mocked(deleteSkill).mockRejectedValue(new ApiError(500, 'disk error'))
    const wrapper = await mountSkills()
    // 编辑器未展开：直接走删除确认流
    await wrapper.find('[data-testid="skill-delete"]').trigger('click')
    await wrapper.find('[data-testid="skill-delete-confirm"]').trigger('click')
    await flushPromises()
    // 区块级错误条（独立于编辑器节点渲染）可见，确认行保持展开可重试
    const bar = wrapper.find('[data-testid="skill-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('删除失败')
    expect(bar.text()).toContain('disk error')
    expect(wrapper.find('[data-testid="skill-editor"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="skill-delete-confirm"]').exists()).toBe(true)
  })

  it('disables a skill via the toggle: PATCH sent, badge + dimmed card + flipped label, no refresh', async () => {
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    // 初始：启用态（无徽标），按钮文案是下一步动作「禁用」
    expect(card?.find('[data-testid="skill-disabled-badge"]').exists()).toBe(false)
    expect(card?.find('[data-testid="skill-toggle"]').text()).toBe('禁用')
    await card?.find('[data-testid="skill-toggle"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillEnabled)).toHaveBeenCalledWith('alpha', false)
    // 服务端回执驱动本地状态：徽标出现、卡片置灰、按钮翻转为「启用」
    expect(card?.find('[data-testid="skill-disabled-badge"]').text()).toBe('已禁用')
    expect(card?.classes()).toContain('is-disabled')
    expect(card?.find('[data-testid="skill-toggle"]').text()).toBe('启用')
    // 不整表刷新（保持展开态/确认态），故 listSkills 不再被调用
    expect(vi.mocked(listSkills)).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="skill-toggle-error"]').exists()).toBe(false)
  })

  it('re-enables a disabled skill: PATCH with true clears the badge', async () => {
    vi.mocked(listSkills).mockResolvedValue([
      { name: 'alpha', source: 'local', description: 'local alpha skill', enabled: false },
      { name: 'git-workflow', source: 'builtin', description: 'builtin git workflow', enabled: true },
    ])
    vi.mocked(updateSkillEnabled).mockResolvedValue({ ok: true, name: 'alpha', enabled: true })
    const wrapper = await mountSkills()
    const card = wrapper.findAll('[data-testid="skill-card"]')[0]
    // 服务端列表里已是禁用态：徽标 + 置灰 + 按钮文案「启用」
    expect(card?.classes()).toContain('is-disabled')
    expect(card?.find('[data-testid="skill-toggle"]').text()).toBe('启用')
    await card?.find('[data-testid="skill-toggle"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillEnabled)).toHaveBeenCalledWith('alpha', true)
    expect(card?.find('[data-testid="skill-disabled-badge"]').exists()).toBe(false)
    expect(card?.classes()).not.toContain('is-disabled')
    expect(card?.find('[data-testid="skill-toggle"]').text()).toBe('禁用')
  })

  it('surfaces toggle failures in the block-level error bar', async () => {
    vi.mocked(updateSkillEnabled).mockRejectedValue(new ApiError(500, 'state write failed'))
    const wrapper = await mountSkills()
    await wrapper.findAll('[data-testid="skill-card"]')[0]?.find('[data-testid="skill-toggle"]').trigger('click')
    await flushPromises()
    const bar = wrapper.find('[data-testid="skill-toggle-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('切换失败')
    expect(bar.text()).toContain('state write failed')
    // 状态未变：卡片仍是启用态
    expect(wrapper.findAll('[data-testid="skill-card"]')[0]?.find('[data-testid="skill-disabled-badge"]').exists()).toBe(false)
  })

  it('toggles bootstrap intensity per row: PATCH intensity sent, chip label flips, builtin rows have no chip', async () => {
    const wrapper = await mountSkills()
    const rows = wrapper.findAll('[data-testid="skill-card"]')
    // 本地行有强度 chip（缺省温和）；内置行没有（不部署，强度无意义）
    const chip = rows[0]?.find('[data-testid="skill-intensity"]')
    expect(chip?.exists()).toBe(true)
    expect(chip?.text()).toBe('温和')
    expect(rows[1]?.find('[data-testid="skill-intensity"]').exists()).toBe(false)
    // 点击 → PATCH { intensity: 'strict' } → chip 变「严格」+ is-strict
    await chip?.trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillIntensity)).toHaveBeenCalledWith('alpha', 'strict')
    expect(chip?.text()).toBe('严格')
    expect(chip?.classes()).toContain('is-strict')
    // 再点一次 → 回到温和
    await chip?.trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillIntensity)).toHaveBeenLastCalledWith('alpha', 'normal')
    expect(chip?.text()).toBe('温和')
  })

  it('manages the global bootstrap default in the deploy panel (three options, PATCH on switch)', async () => {
    const wrapper = await mountSkills()
    // 面板折叠时设置区不占屏
    expect(wrapper.find('[data-testid="skill-bootstrap-box"]').exists()).toBe(false)
    await openDeployPanel(wrapper)
    const box = wrapper.find('[data-testid="skill-bootstrap-box"]')
    expect(box.exists()).toBe(true)
    const options = () => wrapper.findAll('[data-testid="skill-bootstrap-option"]')
    expect(options().map(o => o.text())).toEqual(['关闭', '温和', '严格'])
    // 缺省档（mock 返回 normal）高亮温和
    expect(options()[1]?.classes()).toContain('is-on')
    // 切到严格 → PATCH default strict → 高亮迁移
    await options()[2]?.trigger('click')
    await flushPromises()
    expect(vi.mocked(updateBootstrapDefault)).toHaveBeenCalledWith('strict')
    expect(options()[2]?.classes()).toContain('is-on')
    expect(options()[1]?.classes()).not.toContain('is-on')
    // 切到关闭
    await options()[0]?.trigger('click')
    await flushPromises()
    expect(vi.mocked(updateBootstrapDefault)).toHaveBeenLastCalledWith('off')
    expect(options()[0]?.classes()).toContain('is-on')
  })

  it('surfaces bootstrap default failures and hides the settings box on old servers without the endpoint', async () => {
    // 旧 server / 项目模式：GET /api/bootstrap 404 → 设置区整体隐藏
    vi.mocked(getBootstrapSettings).mockRejectedValue(new ApiError(404, 'not found'))
    const old = await mountSkills()
    await openDeployPanel(old)
    expect(old.find('[data-testid="skill-bootstrap-box"]').exists()).toBe(false)

    // 新 server：PATCH 失败 → 区块级错误条，高亮不变
    vi.mocked(getBootstrapSettings).mockResolvedValue({ default: 'normal' })
    vi.mocked(updateBootstrapDefault).mockRejectedValue(new ApiError(500, 'state write failed'))
    const wrapper = await mountSkills()
    await openDeployPanel(wrapper)
    const options = wrapper.findAll('[data-testid="skill-bootstrap-option"]')
    await options[2]?.trigger('click')
    await flushPromises()
    const bar = wrapper.find('[data-testid="skill-bootstrap-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('设置引导档位失败')
    expect(bar.text()).toContain('state write failed')
    expect(options[1]?.classes()).toContain('is-on')
  })

  it('lists removed disabled/deleted-skill artifacts in the deploy feedback (including with unchanged)', async () => {
    // unchanged + removed 并存：编译侧无写入，但禁用/删除技能的产物被回收
    vi.mocked(deploySkills).mockResolvedValue({
      results: [],
      unchanged: true,
      removed: [
        { target: 'claude-code', skills: ['retired'] },
        { target: 'opencode', skills: ['retired'] },
      ],
      warnings: [],
    })
    const wrapper = await mountSkills()
    await openDeployPanel(wrapper)
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="skill-deploy-unchanged"]').exists()).toBe(true)
    const removed = wrapper.findAll('[data-testid="skill-deploy-removed"]')
    expect(removed).toHaveLength(2)
    expect(removed[0]?.text()).toContain('claude-code')
    expect(removed[0]?.text()).toContain('retired')
    expect(removed[0]?.text()).toContain('移除已禁用/已删除技能')
  })

  it('keeps the selection across pages and deploys only the selected skills', async () => {
    vi.mocked(listSkills).mockResolvedValue(PAGED_SKILLS)
    const wrapper = await mountSkills()
    await wrapper.get('input[aria-label="选择 skill-01"]').setValue(true)
    await wrapper.get('[data-testid="skill-page-next"]').trigger('click')
    await wrapper.get('input[aria-label="选择 skill-11"]').setValue(true)
    await wrapper.get('[data-testid="skill-deploy-selected"]').trigger('click')
    const dialog = wrapper.get('[role="dialog"]')
    expect(dialog.text()).toContain('skill-01')
    expect(dialog.text()).toContain('skill-11')
    await dialog.get('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(deploySkills).toHaveBeenCalledWith(['claude-code', 'opencode'], ['skill-01', 'skill-11'])
    wrapper.unmount()
  })

  it('deploys a single skill from the row action without touching other skills', async () => {
    const wrapper = await mountSkills()
    // 行级「部署」：进入单技能模式并展开面板
    await wrapper.findAll('[data-testid="skill-card"]')[0]?.find('[data-testid="skill-row-deploy"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="skill-deploy-button"]').text()).toContain('部署 alpha')
    expect(wrapper.find('[data-testid="skill-deploy-button"]').text()).not.toContain('部署 git-workflow')
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    // 单技能端点被调用（不是整库端点），targets 缺省全选
    expect(vi.mocked(deployOneSkill)).toHaveBeenCalledWith('alpha', ['claude-code', 'opencode'])
    expect(vi.mocked(deploySkills)).not.toHaveBeenCalled()
    const results = wrapper.findAll('[data-testid="skill-deploy-result"]')
    expect(results).toHaveLength(1)
    // 「改为全部技能」退出单技能模式 → 回到整库端点
    await wrapper.find('[data-testid="skill-deploy-mode-exit"]').trigger('click')
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(deploySkills)).toHaveBeenCalledTimes(1)
  })

  it('disables the per-row deploy action for disabled skills and the toolbar button still deploys all', async () => {
    vi.mocked(listSkills).mockResolvedValue([
      { name: 'alpha', source: 'local', description: 'local alpha skill', enabled: false, preview: 'x' },
      { name: 'git-workflow', source: 'builtin', description: 'builtin git workflow', enabled: true, preview: 'y' },
    ])
    const wrapper = await mountSkills()
    const deployBtn = wrapper.findAll('[data-testid="skill-card"]')[0]?.find('[data-testid="skill-row-deploy"]')
    // 禁用行：部署按钮禁用（server 侧同样 400 拒绝，前端禁用是第一道防线）
    expect(deployBtn?.attributes('disabled')).toBeDefined()
    await deployBtn?.trigger('click')
    expect(vi.mocked(deployOneSkill)).not.toHaveBeenCalled()
    // 工具栏入口不受影响：整库模式
    await openDeployPanel(wrapper)
    expect(wrapper.find('[data-testid="skill-deploy-button"]').text()).not.toContain('部署 alpha')
  })

  it('opens the markdown viewer drawer from any row (builtin included) with rendered content', async () => {
    vi.mocked(getSkill).mockResolvedValue({
      name: 'git-workflow',
      source: 'builtin',
      body: '# Git 工作流\n\n- 分支：`feat/*`\n\n**禁止**直推 main\n\n<script>alert(1)</script>',
    } satisfies SkillDetail)
    const wrapper = await mountSkills()
    // 抽屉缺省不存在
    expect(wrapper.find('[data-testid="skill-viewer"]').exists()).toBe(false)
    await wrapper.findAll('[data-testid="skill-card"]')[1]?.find('[data-testid="skill-view"]').trigger('click')
    await flushPromises()
    const body = wrapper.find('[data-testid="skill-viewer-body"]')
    expect(wrapper.find('[data-testid="skill-viewer"]').exists()).toBe(true)
    expect(body.html()).toContain('<h1>Git 工作流</h1>')
    expect(body.html()).toContain('<code>feat/*</code>')
    expect(body.html()).toContain('<strong>禁止</strong>')
    // 原文 HTML 不透传（渲染器已转义）
    expect(body.html()).not.toContain('<script>')
    // 关闭
    await wrapper.find('[data-testid="skill-viewer-close"]').trigger('click')
    expect(wrapper.find('[data-testid="skill-viewer"]').exists()).toBe(false)
  })

  it('toggles the inline editor between raw edit and rendered preview', async () => {
    vi.mocked(getSkill).mockResolvedValue({ name: 'alpha', source: 'local', body: '# Alpha\n\nbody **bold**' } satisfies SkillDetail)
    const wrapper = await mountSkills()
    await wrapper.findAll('[data-testid="skill-card"]')[0]?.find('[data-testid="skill-edit"]').trigger('click')
    await flushPromises()
    // 缺省编辑模式：textarea 在场
    expect(wrapper.find('[data-testid="skill-editor-body"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-editor-preview"]').exists()).toBe(false)
    await wrapper.find('[data-testid="skill-editor-tab-preview"]').trigger('click')
    const preview = wrapper.find('[data-testid="skill-editor-preview"]')
    expect(preview.exists()).toBe(true)
    expect(preview.html()).toContain('<h1>Alpha</h1>')
    expect(preview.html()).toContain('<strong>bold</strong>')
    expect(wrapper.find('[data-testid="skill-editor-body"]').exists()).toBe(false)
    // 切回编辑模式：textarea 恢复且未丢内容
    await wrapper.find('[data-testid="skill-editor-tab-edit"]').trigger('click')
    expect(wrapper.find('[data-testid="skill-editor-body"]').exists()).toBe(true)
    expect((wrapper.find('[data-testid="skill-editor-body"]').element as HTMLTextAreaElement).value).toBe('# Alpha\n\nbody **bold**')
  })

  it('deploys to the selected targets (default all) and shows per-target feedback', async () => {
    const wrapper = await mountSkills()
    await openDeployPanel(wrapper)
    // 缺省全选：两个 target chip 都在选中态
    const chips = wrapper.findAll('[data-testid="skill-deploy-target"]')
    expect(chips.map(c => c.classes())).toEqual([
      expect.arrayContaining(['is-on']),
      expect.arrayContaining(['is-on']),
    ])
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(deploySkills)).toHaveBeenCalledWith(['claude-code', 'opencode'])
    const results = wrapper.findAll('[data-testid="skill-deploy-result"]')
    expect(results).toHaveLength(1)
    expect(results[0]?.text()).toContain('claude-code')
    expect(results[0]?.text()).toContain('已写入 1 个文件')
  })

  it('updates the deploy request when chips are toggled and disables the button when none selected', async () => {
    vi.mocked(deploySkills).mockResolvedValue({ results: [], unchanged: true })
    const wrapper = await mountSkills()
    await openDeployPanel(wrapper)
    const chips = wrapper.findAll('[data-testid="skill-deploy-target"]')
    // 取消 opencode → 只部署 claude-code
    await chips[1]?.trigger('click')
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(deploySkills)).toHaveBeenCalledWith(['claude-code'])
    // 全无变更 → unchanged 提示条
    expect(wrapper.find('[data-testid="skill-deploy-unchanged"]').text()).toContain('无变更')
    // 再取消 claude-code → 全不选 → 按钮禁用（空数组会被 server 解释为全部 target，必须阻断）
    await chips[0]?.trigger('click')
    expect(wrapper.find('[data-testid="skill-deploy-button"]').attributes('disabled')).toBeDefined()
    expect(vi.mocked(deploySkills)).toHaveBeenCalledTimes(1)
  })

  it('shows an error bar when deploy fails (422 invalid-targets payload)', async () => {
    vi.mocked(deploySkills).mockRejectedValue(new ApiError(422, 'unknown target "nope" (expected one of [claude-code, opencode])'))
    const wrapper = await mountSkills()
    await openDeployPanel(wrapper)
    await wrapper.find('[data-testid="skill-deploy-button"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="skill-deploy-error"]').text()).toContain('unknown target "nope"')
  })

  it('shows an error bar when the list fails to load', async () => {
    vi.mocked(listSkills).mockRejectedValue(new ApiError(0, 'network error'))
    const wrapper = await mountSkills()
    expect(wrapper.find('[data-testid="skills-load-error"]').text()).toContain('网络错误')
    expect(wrapper.find('[data-testid="skill-card"]').exists()).toBe(false)
  })

  it('shows an empty state when no skills exist', async () => {
    vi.mocked(listSkills).mockResolvedValue([])
    const wrapper = await mountSkills()
    expect(wrapper.find('[data-testid="skills-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-card"]').exists()).toBe(false)
  })

  it('treats 404 project-not-found as an empty state, not an error', async () => {
    // 全局观察模式零项目（尚未用 CLI 产生首个会话）：项目级列表端点 404，
    // 页面应走空态引导而非错误条
    vi.mocked(listSkills).mockRejectedValue(new ApiError(404, 'project not found'))
    const wrapper = await mountSkills()
    expect(wrapper.find('[data-testid="skills-load-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="skills-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="skill-card"]').exists()).toBe(false)
  })

  it('discovers GitHub skills: importable rows default-checked, conflicts blocked with badges', async () => {
    const wrapper = await mountSkills()
    // 面板折叠时不占屏
    expect(wrapper.find('[data-testid="skill-import-panel"]').exists()).toBe(false)
    await discoverImportRows(wrapper)
    expect(vi.mocked(discoverGitHubSkills)).toHaveBeenCalledWith({ repo: 'owner/repo' })
    const rows = wrapper.findAll('[data-testid="skill-import-row"]')
    expect(rows).toHaveLength(4)
    const checks = rows.map(r => r.find('[data-testid="skill-import-check"]'))
    // 可导入行默认勾选；内置冲突/非法名禁选；本地冲突可选（但需覆盖开关）
    expect(checks[0]?.element as HTMLInputElement).toBeTruthy()
    expect((checks[0]?.element as HTMLInputElement).checked).toBe(true)
    expect((checks[1]?.element as HTMLInputElement).disabled).toBe(true)
    expect(rows[1]?.text()).toContain('与内置冲突')
    expect((checks[2]?.element as HTMLInputElement).disabled).toBe(false)
    expect(rows[2]?.text()).toContain('本地同名')
    expect((checks[3]?.element as HTMLInputElement).disabled).toBe(true)
    expect(rows[3]?.text()).toContain('名字不合规')
    // 本地冲突行勾选 → 覆盖开关出现
    expect(wrapper.find('[data-testid="skill-import-overwrite"]').exists()).toBe(false)
    await checks[2]?.setValue(true)
    expect(wrapper.find('[data-testid="skill-import-overwrite"]').exists()).toBe(true)
    // builtin 冲突行不触发覆盖开关
    expect(wrapper.find('[data-testid="skill-import-submit"]').text()).toContain('导入所选')
  })

  it('submits the import with checked names, shows imported/skipped feedback and refreshes', async () => {
    const wrapper = await mountSkills()
    await discoverImportRows(wrapper)
    await wrapper.find('[data-testid="skill-import-submit"]').trigger('click')
    await flushPromises()
    // 默认勾选集 = 可导入行（new-one）+ 本地冲突未勾 → 只发 new-one
    expect(vi.mocked(importGitHubSkills)).toHaveBeenCalledWith({ repo: 'owner/repo', skills: ['new-one'], overwrite: false })
    const result = wrapper.find('[data-testid="skill-import-result"]')
    expect(result.text()).toContain('已导入 1 个技能')
    expect(result.text()).toContain('new-one')
    // skipped 明细
    const skipped = wrapper.findAll('[data-testid="skill-import-skipped"]')
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.text()).toContain('sample-update')
    expect(skipped[0]?.text()).toContain('本地已存在')
    // 导入成功后列表刷新
    expect(listSkills).toHaveBeenCalledTimes(2)
  })

  it('marks the overwrite checkbox in the import request when enabled', async () => {
    const wrapper = await mountSkills()
    await discoverImportRows(wrapper)
    const rows = wrapper.findAll('[data-testid="skill-import-row"]')
    await rows[2]?.find('[data-testid="skill-import-check"]').setValue(true)
    await wrapper.find('[data-testid="skill-import-overwrite"]').setValue(true)
    await wrapper.find('[data-testid="skill-import-submit"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(importGitHubSkills)).toHaveBeenCalledWith({ repo: 'owner/repo', skills: ['new-one', 'sample-update'], overwrite: true })
  })

  it('surfaces discover failures in the import error bar', async () => {
    vi.mocked(discoverGitHubSkills).mockRejectedValue(new ApiError(404, 'GitHub repo or ref not found (private repos need a GITHUB_TOKEN)'))
    const wrapper = await mountSkills()
    await openImportPanel(wrapper)
    await wrapper.find('[data-testid="skill-import-url"]').setValue('owner/missing')
    await wrapper.find('[data-testid="skill-import-discover"]').trigger('click')
    await flushPromises()
    const bar = wrapper.find('[data-testid="skill-import-error"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('发现技能失败')
    expect(bar.text()).toContain('GITHUB_TOKEN')
  })

  it('clears import state when the dialog closes', async () => {
    const wrapper = await mountSkills()
    await discoverImportRows(wrapper)
    expect(wrapper.findAll('[data-testid="skill-import-row"]')).toHaveLength(4)
    await wrapper.get('[data-testid="app-modal-close"]').trigger('click')
    // 重开面板：上一仓库的发现结果不残留
    await openImportPanel(wrapper)
    expect(wrapper.find('[data-testid="skill-import-table"]').exists()).toBe(false)
    expect((wrapper.find('[data-testid="skill-import-url"]').element as HTMLInputElement).value).toBe('')
  })

  it('renders filter chips with dynamically aggregated categories and filters rows by category', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    // 分类 chip 动态聚合（localeCompare 序）：全部 / git / testing / 未分类
    const chips = wrapper.findAll('[data-testid="skill-filter-category"]')
    expect(chips.map(c => c.text())).toEqual(['全部', 'git', 'testing', '未分类'])
    // 点 testing → 只剩分类命中的两行
    await chips.find(c => c.text() === 'testing')?.trigger('click')
    let rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows.map(r => r.text())).toHaveLength(2)
    expect(rows.every(r => r.text().includes('testing'))).toBe(true)
    // 未分类桶 → 无 category 字段的行（beta）
    await wrapper.findAll('[data-testid="skill-filter-category"]').find(c => c.text() === '未分类')?.trigger('click')
    rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('beta')
    // 全部恢复
    await wrapper.findAll('[data-testid="skill-filter-category"]').find(c => c.text() === '全部')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(4)
  })

  it('filters rows by derived source (builtin/manual/imported) and status (enabled/disabled), combined with search', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const pick = (testid: string, value: string) =>
      wrapper.findAll(`[data-testid="${testid}"]`).find(c => c.attributes('data-value') === value)
    // 来源三桶：导入 = 本地且有 origin；手动 = 本地且无 origin；内置
    await pick('skill-filter-source', 'imported')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]').map(r => r.text())).toHaveLength(1)
    expect(wrapper.findAll('[data-testid="skill-card"]')[0]?.text()).toContain('imported-one')
    await pick('skill-filter-source', 'manual')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(2)
    await pick('skill-filter-source', 'builtin')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')[0]?.text()).toContain('git-workflow')
    // 状态筛选：已禁用 → beta；已启用 → 其余三行
    await pick('skill-filter-source', 'all')?.trigger('click')
    await pick('skill-filter-status', 'disabled')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')[0]?.text()).toContain('beta')
    await pick('skill-filter-status', 'enabled')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(3)
    // 与搜索 AND 组合：已启用 + 名称命中 alpha
    await wrapper.find('[data-testid="skill-search"]').setValue('alpha')
    const rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('alpha')
    // 组合无命中 → filter-empty
    await wrapper.find('[data-testid="skill-search"]').setValue('zzz-no-hit')
    expect(wrapper.find('[data-testid="skills-filter-empty"]').exists()).toBe(true)
  })

  it('shows the category chip and origin badge with a full-provenance tooltip on annotated rows only', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const rows = wrapper.findAll('[data-testid="skill-card"]')
    // 分类列：alpha 有 chip，beta 未分类显示 —
    expect(rows[0]?.find('[data-testid="skill-category"]').text()).toBe('testing')
    expect(rows[1]?.find('[data-testid="skill-category"]').exists()).toBe(false)
    // 来源列：纯徽标（内置/手动/导入），不混 repo 小字
    expect(rows[0]?.find('[data-testid="skill-source"]').text()).toBe('手动')
    expect(rows[0]?.find('[data-testid="skill-source"]').attributes('data-source')).toBe('manual')
    // 仓库列：手动行 —；导入行 owner/repo（title 悬浮完整出处）
    expect(rows[0]?.find('[data-testid="skill-origin"]').exists()).toBe(false)
    expect(rows[0]?.find('.repo-cell .hint').text()).toBe('—')
    const originBadge = rows[2]?.find('[data-testid="skill-origin"]')
    expect(originBadge?.text()).toBe('obra/superpowers')
    expect(originBadge?.attributes('title')).toContain('来源仓库 obra/superpowers')
    expect(originBadge?.attributes('title')).toContain('分支 main')
    expect(originBadge?.attributes('title')).toContain('skills/imported-one/SKILL.md')
    expect(rows[2]?.find('[data-testid="skill-source"]').text()).toBe('导入')
    expect(rows[2]?.find('[data-testid="skill-source"]').attributes('data-source')).toBe('imported')
    // 已导入列：有 origin → 绿色徽标；手动/内置行 —
    expect(rows[2]?.find('[data-testid="skill-imported-flag"]').text()).toBe('已导入')
    expect(rows[0]?.find('[data-testid="skill-imported-flag"]').exists()).toBe(false)
    expect(rows[0]?.find('.imported-cell .hint').text()).toBe('—')
    expect(rows[3]?.find('.repo-cell .hint').text()).toBe('—')
    expect(rows[3]?.find('.imported-cell .hint').text()).toBe('—')
    // 强度列：alpha 严格 chip；内置行显示 —（无 chip）
    expect(rows[0]?.find('[data-testid="skill-intensity"]').text()).toBe('严格')
    expect(rows[3]?.find('[data-testid="skill-intensity"]').exists()).toBe(false)
  })

  it('filters rows by repo (from origin) and by bootstrap intensity', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    // 仓库 chip 动态聚合：全部 / obra/superpowers
    const repoChips = wrapper.findAll('[data-testid="skill-filter-repo"]')
    expect(repoChips.map(c => c.text())).toEqual(['全部', 'obra/superpowers'])
    // 选仓库 → 只剩导入自该仓库的行
    await repoChips.find(c => c.text() === 'obra/superpowers')?.trigger('click')
    const rows = wrapper.findAll('[data-testid="skill-card"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text()).toContain('imported-one')
    // 强度筛选：严格 → alpha（fixture 唯一 strict）；温和 → 其余
    const pickIntensity = (value: string) =>
      wrapper.findAll('[data-testid="skill-filter-intensity"]').find(c => c.attributes('data-value') === value)
    await pickIntensity('strict')?.trigger('click')
    // 仓库×强度 AND：imported-one 温和 → 无命中空态
    expect(wrapper.find('[data-testid="skills-filter-empty"]').exists()).toBe(true)
    const pickRepo = (value: string) =>
      wrapper.findAll('[data-testid="skill-filter-repo"]').find(c => c.attributes('data-value') === value)
    await pickRepo('all')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(1)
    await pickIntensity('normal')?.trigger('click')
    // beta / imported-one / git-workflow 缺省温和（server 缺省档 normal）
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(3)
    await pickIntensity('all')?.trigger('click')
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(4)
  })

  it('edits category inline: PATCH on save updates the badge; empty input clears via PATCH null', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const row = () => wrapper.findAll('[data-testid="skill-card"]')[0] as ReturnType<typeof wrapper.findAll>[number]
    // 打开行内编辑：输入回填当前分类
    await row().find('[data-testid="skill-category-edit"]').trigger('click')
    const input = () => row().find('[data-testid="skill-category-input"]')
    expect(input().exists()).toBe(true)
    expect((input().element as HTMLInputElement).value).toBe('testing')
    await input().setValue('regression')
    await row().find('[data-testid="skill-category-save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillCategory)).toHaveBeenCalledWith('alpha', 'regression')
    // 回执驱动：徽标即时更新，编辑器收起
    expect(row().find('[data-testid="skill-category"]').text()).toBe('regression')
    expect(input().exists()).toBe(false)
    // 空串 = 清除 → PATCH null，徽标消失
    await row().find('[data-testid="skill-category-edit"]').trigger('click')
    await input().setValue('')
    await row().find('[data-testid="skill-category-save"]').trigger('click')
    await flushPromises()
    expect(vi.mocked(updateSkillCategory)).toHaveBeenLastCalledWith('alpha', null)
    expect(row().find('[data-testid="skill-category"]').exists()).toBe(false)
  })

  it('rejects over-length category client-side and surfaces PATCH failures in the block-level error bar', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(FILTER_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const row = () => wrapper.findAll('[data-testid="skill-card"]')[0] as ReturnType<typeof wrapper.findAll>[number]
    await row().find('[data-testid="skill-category-edit"]').trigger('click')
    // 超长前端先拦：不出请求
    await row().find('[data-testid="skill-category-input"]').setValue('x'.repeat(33))
    await row().find('[data-testid="skill-category-save"]').trigger('click')
    expect(wrapper.find('[data-testid="skill-category-error"]').text()).toContain('分类最长 32 字符')
    expect(vi.mocked(updateSkillCategory)).not.toHaveBeenCalled()
    // server 失败 → 区块级错误条透出 server 消息
    vi.mocked(updateSkillCategory).mockRejectedValueOnce(new ApiError(400, 'body "category" must be a string or null'))
    await row().find('[data-testid="skill-category-input"]').setValue('ok')
    await row().find('[data-testid="skill-category-save"]').trigger('click')
    await flushPromises()
    const bar = wrapper.find('[data-testid="skill-category-error"]')
    expect(bar.text()).toContain('设置分类失败')
    expect(bar.text()).toContain('must be a string or null')
    // 取消关闭编辑器，输入与错误条一并清态
    await row().find('[data-testid="skill-category-cancel"]').trigger('click')
    expect(row().find('[data-testid="skill-category-input"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="skill-category-error"]').exists()).toBe(false)
  })

  it('degrades the filter bar on old servers without category/origin fields (all rows uncategorized/manual)', async () => {
    const wrapper = await mountSkills()
    // 旧 server 无字段：分类 chip 只剩 全部/未分类，仓库组只剩 全部，来源 chip 仍可用（全归手动）
    const categoryChips = wrapper.findAll('[data-testid="skill-filter-category"]').map(c => c.text())
    expect(categoryChips).toEqual(['全部', '未分类'])
    expect(wrapper.findAll('[data-testid="skill-filter-repo"]').map(c => c.text())).toEqual(['全部'])
    const pick = (value: string) =>
      wrapper.findAll('[data-testid="skill-filter-source"]').find(c => c.attributes('data-value') === value)
    await pick('imported')?.trigger('click')
    expect(wrapper.find('[data-testid="skills-filter-empty"]').exists()).toBe(true)
    await pick('manual')?.trigger('click')
    // 本地无 origin 的行归手动桶（alpha）；内置行归内置桶
    expect(wrapper.findAll('[data-testid="skill-card"]')).toHaveLength(1)
  })

  it('paginates the table at 10 rows per page: chips switch pages, prev/next disabled at the bounds', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(PAGED_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const info = () => wrapper.find('[data-testid="skill-page-info"]').text()
    const rows = () => wrapper.findAll('[data-testid="skill-card"]')
    // 第一页：恰好 10 行（fixture 序保持——server 已按 name 排序），上一页禁用
    expect(wrapper.find('[data-testid="skill-pagination"]').exists()).toBe(true)
    expect(rows()).toHaveLength(10)
    expect(rows()[0]?.text()).toContain('skill-01')
    expect(wrapper.find('[data-testid="skill-page-prev"]').attributes('disabled')).toBeDefined()
    // 页 chip 切换：第 2 页从 skill-11 起
    await wrapper.find('[data-testid="skill-page-chip"][data-page="2"]').trigger('click')
    expect(rows()).toHaveLength(10)
    expect(rows()[0]?.text()).toContain('skill-11')
    expect(info()).toContain('共 25 个技能')
    expect(info()).toContain('第 2 / 3 页')
    // 「下一页」到尾页：剩 5 行，下一页禁用
    await wrapper.find('[data-testid="skill-page-next"]').trigger('click')
    expect(rows()).toHaveLength(5)
    expect(rows()[0]?.text()).toContain('skill-21')
    expect(wrapper.find('[data-testid="skill-page-next"]').attributes('disabled')).toBeDefined()
    // 「上一页」回第 2 页
    await wrapper.find('[data-testid="skill-page-prev"]').trigger('click')
    expect(info()).toContain('第 2 / 3 页')
  })

  it('resets to page 1 when the search box or a filter changes', async () => {
    vi.mocked(listSkills).mockReset().mockResolvedValue(PAGED_SKILLS.map(s => ({ ...s })))
    const wrapper = await mountSkills()
    const activeChip = () => wrapper.findAll('[data-testid="skill-page-chip"]').find(c => c.classes().includes('is-on'))
    await wrapper.find('[data-testid="skill-page-chip"][data-page="3"]').trigger('click')
    // 搜索变更（结果仍 3 页）→ 回第一页
    await wrapper.find('[data-testid="skill-search"]').setValue('skill')
    expect(activeChip()?.attributes('data-page')).toBe('1')
    // 筛选变更同理 → 回第一页
    await wrapper.find('[data-testid="skill-page-chip"][data-page="3"]').trigger('click')
    await wrapper.findAll('[data-testid="skill-filter-source"]').find(c => c.attributes('data-value') === 'manual')?.trigger('click')
    expect(activeChip()?.attributes('data-page')).toBe('1')
  })

  it('hides the pagination footer when everything fits one page', async () => {
    const wrapper = await mountSkills()
    expect(wrapper.find('[data-testid="skill-pagination"]').exists()).toBe(false)
  })
})
