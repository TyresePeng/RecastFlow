<script setup lang="ts">
/**
 * 技能库（/skills，Plan 6 Task 7）：本地/内置技能的 web 编写与部署视图。
 *
 * 数据与行为约定：
 * - 列表：后台风格数据表格（列 = 名称/描述/内容/操作），搜索框即时过滤
 *   （name/description/preview 子串，大小写不敏感，客户端过滤——库规模小，
 *   无需往返）。内置行无操作按钮；本地行 = 编辑/禁用|启用/删除。内置卡片
 *   无编辑/删除——server 写侧同样拒绝（400 read-only），前端隐藏按钮是
 *   双保险而非唯一防线。
 * - 筛选条：分类/来源/仓库/状态/强度五组单选 chip，与搜索框 AND 组合（纯
 *   客户端过滤，同上无需往返）。分类 chip 从全量列表动态聚合（自由命名，
 *   未标注的归「未分类」桶）；来源 chip 判别 = 内置 / 手动（本地且无
 *   origin）/ 导入（本地且有 origin——origin 由 server 在 GitHub 导入落盘
 *   时记录，手动创建/删除时清除）；仓库 chip 从 origin 动态聚合（owner/repo，
 *   按导入出处筛选）；状态 chip = 已启用/已禁用；强度 chip = 温和/严格
 *   （server 缺省档即 normal）。旧 server 无 category/origin 字段 → 分类/
 *   仓库组退化，来源仍可用。
 * - 表格九列：名称 / 分类 / 来源 / 仓库 / 已导入 / 强度 / 描述 / 内容 / 操作——分类、来源、
 *   强度各自独立成列（来源列 = 内置/手动/导入徽标 + 导入的 owner/repo 小字，
 *   title 悬浮完整出处；强度列 chip 点击切换，内置行不参与编译部署故显示 —）。
 * - 分页：客户端分页，每页 PAGE_SIZE 条，作用于筛选后的子集（visibleItems
 *   切片）。搜索词/任一筛选变更即回第一页；停留高页时删除/收窄导致页数
 *   缩水则钳回有效范围。页脚仅多页时出现（≤ 一页的库零噪音）。
 * - 分类编辑：操作列「分类」按钮（本地与内置都可用——内置打标仅元数据
 *   位）→ 行内输入（仿删除确认的行内流程）→ PATCH 回执为准写回本地状态
 *   （null → 省键 = 未分类），不整表刷新保持展开态；空串提交 = 清除。
 *   名称列分类 chip 与来源徽标（owner/repo 短式，title 悬浮完整出处）。
 * - 新建：name（ID_PATTERN 即时校验提示，禁用态阻断提交）+ markdown 正文
 *   → POST → 刷新；409（内置遮蔽/已存在）错误条透出 server 消息（两种
 *   冲突原因不同，原文比翻译更可判别）。
 * - 编辑：点本地卡片展开行内编辑区（GET 原文回填 textarea）→ PUT → 反馈
 *   「已保存」并刷新（description 可能随正文变化）。加载/保存响应带编辑
 *   对象令牌判序（同 Sessions.vue loadGraph 的「迟到旧响应整包丢弃」纪律
 *   ——连续点卡片 A→B，A 的迟到响应不得串写进 B 的编辑区或反馈）；删除
 *   走行内确认（中文文案）→ 204 → 刷新；404 视为已被他端删除，直接刷新；
 *   删除失败写列表区块级错误条（独立于编辑器，未展开时也可见）。
 * - 启用/禁用：每张本地卡片一枚开关（PATCH /api/skills/:name，body
 *   `{enabled}`——server 回执为准写入本地状态）。禁用卡片置灰 + 「已禁用」
 *   徽标，按钮文案永远是下一步动作（禁用↔启用）。禁用语义：部署跳过该
 *   技能，且部署时回收其已落盘产物（部署即收敛）；开关失败写区块级错误条。
 * - 自动引导强度：本地行名称列一枚 chip（温和↔严格，PATCH body
 *   `{intensity}`，与启停共用单飞门禁）；部署面板内全局默认档三选一
 *   （off/normal/strict，PATCH /api/bootstrap——off 一键关闭注入）。旧
 *   server / 项目模式无该端点 → 设置区整体隐藏（bootstrapAvailable）。
 *   机制：claude-code SessionStart hook 动态注入；opencode AGENTS.md 托管
 *   段由 server 在部署/强度变更后重写。
 * - GitHub 导入：工具栏「从 GitHub 导入」面板（owner/repo 或完整 URL）→
 *   POST import/discover 发现清单（conflict/valid 由 server 标注——builtin
 *   冲突与非法名禁选置灰，local 冲突可勾选、勾选即出覆盖开关；可导入行
 *   默认勾选）→ 勾选 + 可选覆盖同名 → POST import 落盘（重建即启用）→
 *   imported/skipped 双清单反馈 + 列表刷新。面板收起即清态，不残留上一
 *   仓库的结果。
 * - 部署：targets chip 多选（缺省全选，取值域 = CLI_IDS）→ POST
 *   /api/skills/deploy（无 confirm 门槛——纯增量产物 + 覆盖自动备份可回滚，
 *   完整理由见 server.ts 端点注释）→ 逐 target 写盘数反馈 / 全无变更提示；
  *   已禁用/已删除技能的产物回收逐 target 列出（removed）。
 *   全不选时禁用部署按钮：空数组会被 server 解释为「全部 target」（observe
 *   缺省语义），与用户"什么都不部署"的意图相反。
 *
 * 部署的是**全部本地技能**（adapters planSkillsDeploy 的语义——没有逐技能
 * 部署；disabled 名单由 server 传给编译层过滤），内置技能不落盘（各 CLI
 * 已自带），故空列表下部署是合法的 no-op。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { CLI_IDS, ID_PATTERN, type Target } from '@recastflow/core'
import {
  ApiError,
  createSkill,
  deleteSkill,
  deployOneSkill,
  deploySkills,
  discoverGitHubSkills,
  getBootstrapSettings,
  getInstalledSkill,
  getSkill,
  importGitHubSkills,
  listInstalledSkills,
  listSkills,
  updateBootstrapDefault,
  updateSkill,
  updateSkillCategory,
  updateInstalledSkillCategory,
  updateSkillEnabled,
  type GitHubImportResult,
  type InstalledSkill,
  type SkillSummary,
  type SkillsDeployRunResult,
} from '../lib/api'
import { renderMarkdown } from '../lib/markdown'
import AppModal from '../components/ui/AppModal.vue'
import ContextToSkillGuide from '../components/ContextToSkillGuide.vue'

// —— 列表加载 ——
type SkillRow = (SkillSummary | (Omit<SkillSummary, 'source'> & { source: 'installed' })) & { installed?: InstalledSkill }
const hostLabel: Record<Target, string> = { 'claude-code': 'Claude Code', opencode: 'OpenCode' }
const sourceLabel = { builtin: '内置', manual: '手动', imported: '导入', installed: '本机安装' }
const items = ref<SkillSummary[]>([])
const installedSkills = ref<InstalledSkill[]>([])
const installedLoading = ref(true)
const installedError = ref<string | null>(null)
let installedRequest = 0
const loading = ref(true)
const loadError = ref<string | null>(null)
const showContextGuide = ref(false)
const mergedItems = computed<SkillRow[]>(() => {
  const byName = new Map<string, SkillRow>(items.value.map(item => [item.name, item]))
  for (const installed of installedSkills.value) {
    const row = byName.get(installed.name)
    byName.set(installed.name, row ? { ...row, installed } : {
      name: installed.name, description: installed.description, category: installed.category, source: 'installed', installed,
    })
  }
  return [...byName.values()]
})

/** 未知错误 → 展示文本（ApiError status 0 = 断网）；action 传完整的失败
 * 短语（中英混排空格由调用方保证），server 透传的 message 保留原文。 */
function describeError(e: unknown, action: string): string {
  if (e instanceof ApiError) {
    return e.status === 0
      ? '网络错误：无法连接 recastflow server'
      : `${action} (${e.status})：${e.message}`
  }
  return e instanceof Error ? e.message : '未知错误'
}

async function refresh(): Promise<void> {
  loadError.value = null
  try {
    items.value = await listSkills()
  } catch (e) {
    // 全局观察模式还没有任何项目时，技能列表端点 404 'project not found'
    // 是"尚未开始"而非故障——归一为空列表走空态引导，不弹错误条
    if (e instanceof ApiError && e.status === 404 && e.message === 'project not found') {
      items.value = []
      return
    }
    loadError.value = describeError(e, '加载技能失败')
  } finally {
    // 空态判定依赖 loading——首次加载（含失败）结束后必须落 false，
    // 否则空列表恒显示"加载中"语义（空态永不出现）
    loading.value = false
  }
}

async function refreshInstalled(): Promise<void> {
  const request = ++installedRequest
  installedLoading.value = true
  installedError.value = null
  try {
    const result = await listInstalledSkills()
    if (request === installedRequest) installedSkills.value = result
  } catch (e) {
    if (request === installedRequest) installedError.value = describeError(e, '读取本机技能失败')
  } finally {
    if (request === installedRequest) installedLoading.value = false
  }
}

function refreshSavedSkill(): void {
  showContextGuide.value = false
  void refresh()
}

onMounted(() => {
  void refresh()
  void refreshInstalled()
  void loadBootstrap()
})

// —— 搜索（表格过滤）——
const search = ref('')

// —— 筛选条（分类/来源/仓库/状态/强度五组单选 chip，与搜索 AND 组合） ——
/** 「未分类」桶的哨兵值：与真实分类词（自由命名）空间隔离。 */
const UNCATEGORIZED = '__uncategorized__'
const filterCategory = ref<string>('all')
const filterSource = ref<'all' | 'builtin' | 'manual' | 'imported' | 'installed'>('all')
/** 来源仓库（owner/repo 字符串）——从 origin 动态聚合，按导入出处筛选。 */
const filterRepo = ref<string>('all')
const filterStatus = ref<'all' | 'enabled' | 'disabled'>('all')

const SOURCE_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'builtin', label: '内置' },
  { value: 'manual', label: '手动' },
  { value: 'imported', label: '导入' },
  { value: 'installed', label: '本机安装' },
] as const

const STATUS_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '已启用' },
  { value: 'disabled', label: '已禁用' },
] as const


/** 派生来源：内置 / 手动（本地且无 origin）/ 导入（本地且有 origin）。 */
function derivedSource(s: SkillRow): 'builtin' | 'manual' | 'imported' | 'installed' {
  if (s.source !== 'local') return s.source
  return s.origin !== undefined ? 'imported' : 'manual'
}

/** 分类筛选 chip 从全量列表动态聚合（自由命名——server 不设词表）。 */
const distinctCategories = computed<string[]>(() => {
  const set = new Set<string>()
  for (const s of mergedItems.value) {
    if (s.category !== undefined) set.add(s.category)
  }
  return [...set].sort((a, b) => a.localeCompare(b))
})

/** 仓库筛选 chip：origin 的 owner/repo 动态聚合（localeCompare 序）。 */
const distinctRepos = computed<string[]>(() => {
  const set = new Set<string>()
  for (const s of items.value) {
    if (s.origin !== undefined) set.add(originLabel(s))
  }
  return [...set].sort((a, b) => a.localeCompare(b))
})

/** 过滤后的行：搜索（name/description/preview 子串命中，大小写不敏感）∧
 * 分类 ∧ 来源 ∧ 仓库 ∧ 状态 ∧ 强度。搜索词/筛选变化不丢展开态（editing
 * key 是技能名，被过滤掉的行其编辑器一并隐藏）。 */
const visibleItems = computed<SkillRow[]>(() => {
  const keyword = search.value.trim().toLowerCase()
  return mergedItems.value.filter((s) => {
    if (keyword !== ''
      && !(s.name.toLowerCase().includes(keyword)
        || s.description.toLowerCase().includes(keyword)
        || (s.preview ?? '').toLowerCase().includes(keyword)
        || s.installed?.preview?.toLowerCase().includes(keyword)
        || s.installed?.description.toLowerCase().includes(keyword)
        || s.installed?.installations.some(item => hostLabel[item.target].toLowerCase().includes(keyword)))) {
      return false
    }
    if (filterCategory.value !== 'all') {
      if (filterCategory.value === UNCATEGORIZED) {
        if (s.category !== undefined) return false
      } else if (s.category !== filterCategory.value) {
        return false
      }
    }
    if (filterSource.value === 'installed' ? !s.installed : filterSource.value !== 'all' && derivedSource(s) !== filterSource.value) return false
    if (filterRepo.value !== 'all' && (s.origin === undefined || originLabel(s) !== filterRepo.value)) return false
    if (filterStatus.value === 'enabled' && (s.enabled === false || s.source === 'installed')) return false
    if (filterStatus.value === 'disabled' && s.enabled !== false) return false
    return true
  })
})

/** 来源徽标：owner/repo 短式（title 悬浮完整出处——分支/路径/导入时间）。 */
function originLabel(s: Pick<SkillSummary, 'origin'>): string {
  return s.origin === undefined ? '' : `${s.origin.owner}/${s.origin.repo}`
}

function originTitle(s: Pick<SkillSummary, 'origin'>): string {
  if (s.origin === undefined) return ''
  const o = s.origin
  const parts = [`来源仓库 ${o.owner}/${o.repo}`, `分支 ${o.ref}`, `路径 ${o.path}`]
  if (o.importedAt !== '') parts.push(`导入于 ${o.importedAt}`)
  return parts.join(' · ')
}

// —— 分页（客户端分页：作用于筛选后的子集，与搜索/筛选同纪律——库规模
// 仍远小于需要 server 往返的量级，切页零延迟） ——
const PAGE_SIZE = 10
const page = ref(1)

const totalPages = computed<number>(() => Math.max(1, Math.ceil(visibleItems.value.length / PAGE_SIZE)))

/** 搜索词/任一筛选变化即回第一页（结果集变了，旧页位不再有意义）。 */
watch([search, filterCategory, filterSource, filterRepo, filterStatus], () => {
  page.value = 1
})

/** 停留高页时删除技能/收窄筛选使页数缩水 → 钳回有效范围。 */
watch(totalPages, (n) => {
  if (page.value > n) page.value = n
})

/** 当前页的行：visibleItems 的切片（被筛掉的行编辑器一并隐藏，同搜索纪律）。 */
const pagedItems = computed<SkillRow[]>(() => {
  const start = (page.value - 1) * PAGE_SIZE
  return visibleItems.value.slice(start, start + PAGE_SIZE)
})

function gotoPage(n: number): void {
  if (n >= 1 && n <= totalPages.value) page.value = n
}

// —— 工具栏对话框 ——
const showCreate = ref(false)
const showDeploy = ref(false)
const showImport = ref(false)

function closeCreate(): void {
  if (creating.value) return
  showCreate.value = false
  createError.value = null
}

function closeImport(): void {
  if (importDiscovering.value || importSubmitting.value) return
  showImport.value = false
  discoveredRepo.value = ''
  importRows.value = []
  importUrl.value = ''
  importOverwrite.value = false
  importError.value = null
  importResult.value = null
  importWarnings.value = []
}

// —— 新建 ——
const newName = ref('')
const newBody = ref('')
const createError = ref<string | null>(null)
const creating = ref(false)

/** 名称即时校验提示：非空且不过 ID_PATTERN 才提示（空串交给 disabled 门禁）。 */
const nameHint = computed<string | null>(() => {
  const name = newName.value.trim()
  if (name === '' || ID_PATTERN.test(name)) return null
  return `名称必须匹配 ${ID_PATTERN}（小写字母开头，仅小写字母 / 数字 / 连字符）`
})

async function onCreate(): Promise<void> {
  const name = newName.value.trim()
  if (creating.value || name === '' || !ID_PATTERN.test(name)) return
  creating.value = true
  createError.value = null
  try {
    await createSkill(name, newBody.value)
    newName.value = ''
    newBody.value = ''
    showCreate.value = false
    await refresh()
  } catch (e) {
    createError.value = describeError(e, '创建技能失败')
  } finally {
    creating.value = false
  }
}

// —— 编辑 / 删除（行内展开，key 为技能名；server 全按 name 解析）——
const editing = ref<string | null>(null)
const editText = ref('')
const savedEditText = ref('')
const confirmDiscardEdit = ref(false)
const editLoading = ref(false)
const editSaving = ref(false)
const editSaved = ref(false)
const editError = ref<string | null>(null)
const deleteTarget = ref<string | null>(null)
/** 删除失败的展示位：列表区块级（独立于行内编辑器）——编辑器未展开时
 * 删除确认也在场，错误必须同样可见。 */
const deleteError = ref<string | null>(null)

/** 展开删除确认：新一次尝试清掉上一轮的失败错误条；分类行内编辑互斥
 * （同一操作列只容一个行内流程）。 */
function openDelete(name: string): void {
  deleteTarget.value = name
  categorizing.value = null
  deleteError.value = null
}

/** 展开编辑区：先加载原文再显示 textarea（frontmatter 原样保留——保存是
 * 全文回写，列表 description 由 server 解析侧重新兜底）。响应带编辑对象
 * 令牌判序（同 Sessions.vue loadGraph 的「迟到旧响应整包丢弃」纪律）：
 * 连续点卡片 A→B，A 的 getSkill 晚于 B resolve 时不得把 A 正文串写进 B。 */
async function startEdit(s: SkillSummary): Promise<void> {
  deleteTarget.value = null
  categorizing.value = null
  editing.value = s.name
  editSaved.value = false
  editError.value = null
  editText.value = ''
  savedEditText.value = ''
  confirmDiscardEdit.value = false
  editorMode.value = 'edit'
  editLoading.value = true
  try {
    const detail = await getSkill(s.name)
    // 迟到守卫：await 期间用户已切到别的卡片 → 本响应整包丢弃
    if (editing.value !== s.name) return
    editText.value = detail.body
    savedEditText.value = detail.body
  } catch (e) {
    if (editing.value !== s.name) return
    editError.value = describeError(e, '加载技能失败')
  } finally {
    // loading 归位只作用于仍在编辑的同一张卡片：切换后由新一次 startEdit
    // 接管（迟到分支不得清掉新卡片的加载态）
    if (editing.value === s.name) editLoading.value = false
  }
}

function closeEditor(): void {
  if (editSaving.value) return
  if (editText.value !== savedEditText.value) {
    confirmDiscardEdit.value = true
    return
  }
  discardEditor()
}

function discardEditor(): void {
  editing.value = null
  confirmDiscardEdit.value = false
  editSaved.value = false
  editError.value = null
}

async function onSave(): Promise<void> {
  const name = editing.value
  if (name === null || editSaving.value) return
  editSaving.value = true
  editSaved.value = false
  editError.value = null
  const submitted = editText.value
  try {
    await updateSkill(name, submitted)
    await refresh()
    // 迟到守卫（同 startEdit 的令牌纪律）：保存期间已切卡/关闭编辑器 →
    // 正文确已落盘、列表照刷，但「已保存」不得串写给新的编辑对象
    if (editing.value !== name) return
    savedEditText.value = submitted
    editSaved.value = editText.value === submitted
  } catch (e) {
    if (editing.value !== name) return
    editError.value = describeError(e, '保存失败')
  } finally {
    // editSaving 是保存动作的全局单飞门禁（入口挡并发），与本轮是否切卡
    // 无关——归位不能省，否则后续保存被永久挡住
    editSaving.value = false
  }
}

async function onDeleteConfirm(): Promise<void> {
  const name = deleteTarget.value
  if (name === null) return
  deleteError.value = null
  try {
    await deleteSkill(name)
    deleteTarget.value = null
    if (editing.value === name) closeEditor()
    await refresh()
  } catch (e) {
    // 404 视为已被他端删除（与 pipelines 删除同纪律）：关闭确认直接刷新
    if (e instanceof ApiError && e.status === 404) {
      deleteTarget.value = null
      await refresh()
      return
    }
    // 写区块级错误条（原写 editError 只在编辑器节点内渲染——编辑器未
    // 展开时删除失败完全无反馈）
    deleteError.value = describeError(e, '删除失败')
  }
}

// —— 启用/禁用 ——
/** 单飞门禁：一轮切换进行中时其余开关入口全部挡住（迟回响应不串卡）。启停
 * 与强度切换共用（同一 PATCH 端点的两个互斥 body）。 */
const toggling = ref<string | null>(null)
const toggleError = ref<string | null>(null)

async function onToggleEnabled(s: SkillSummary): Promise<void> {
  if (toggling.value !== null) return
  toggling.value = s.name
  toggleError.value = null
  try {
    // 旧 server（无 enabled 字段的响应形状）按"当前启用"起步；回执 enabled
    // 为准写回本地状态——不整表刷新，保持展开态/确认态不因刷新丢失
    const r = await updateSkillEnabled(s.name, !(s.enabled ?? true))
    const libraryItem = items.value.find(item => item.name === r.name)
    if (libraryItem) libraryItem.enabled = r.enabled
  } catch (e) {
    toggleError.value = describeError(e, '切换失败')
  } finally {
    toggling.value = null
  }
}

// —— 分类（行内编辑：仿删除确认的行内流程；内置技能也可打标） ——
/** 分类词长度上限（与 server MAX_SKILL_CATEGORY_LENGTH 一致——前端先拦，
 * server 校验兜底）。 */
const MAX_CATEGORY_LENGTH = 32
/** 回执为准写回本地状态（null → 省键 = 未分类），不整表刷新保持展开态。
 * 错误走区块级错误条（行内输入在操作列，空间不足以承载长错误文本）。 */
const categorizing = ref<string | null>(null)
const categoryDraft = ref('')
const categorySaving = ref(false)
const categoryError = ref<string | null>(null)

function openCategory(s: SkillRow): void {
  deleteTarget.value = null
  categorizing.value = s.name
  categoryDraft.value = s.category ?? ''
  categoryError.value = null
}

function closeCategory(): void {
  categorizing.value = null
  categoryError.value = null
}

async function onCategorySave(s: SkillRow): Promise<void> {
  if (categorySaving.value) return
  const raw = categoryDraft.value.trim()
  if (raw.length > MAX_CATEGORY_LENGTH) {
    categoryError.value = `分类最长 ${MAX_CATEGORY_LENGTH} 字符`
    return
  }
  categorySaving.value = true
  categoryError.value = null
  try {
    const save = s.source === 'installed' ? updateInstalledSkillCategory : updateSkillCategory
    const r = await save(s.name, raw || null)
    for (const item of [items.value.find(item => item.name === s.name), installedSkills.value.find(item => item.name === s.name)]) {
      if (!item) continue
      if (r.category === null) delete item.category
      else item.category = r.category
    }
    categorizing.value = null
  } catch (e) {
    categoryError.value = describeError(e, '设置分类失败')
  } finally {
    categorySaving.value = false
  }
}

// —— 自动引导全局设置（部署面板内）——
/** 全局默认档：off = 一键关闭注入（技能级覆盖也失效）。旧 server / 项目
 * 模式无 /api/bootstrap 端点 → 隐藏设置区（bootstrapAvailable 门）。 */
const BOOTSTRAP_OPTIONS = [
  { value: 'off', label: '关闭' },
  { value: 'normal', label: '温和' },
  { value: 'strict', label: '严格' },
] as const

const bootstrapDefault = ref<'off' | 'normal' | 'strict'>('normal')
const bootstrapAvailable = ref(true)
const bootstrapSaving = ref(false)
const bootstrapError = ref<string | null>(null)
const hasDeploymentStatus = () => items.value.some(skill => skill.deployment !== undefined)

async function loadBootstrap(): Promise<void> {
  try {
    bootstrapDefault.value = (await getBootstrapSettings()).default
  } catch {
    bootstrapAvailable.value = false
  }
}

async function onBootstrapDefault(value: 'off' | 'normal' | 'strict'): Promise<void> {
  if (bootstrapSaving.value || bootstrapDefault.value === value) return
  bootstrapSaving.value = true
  bootstrapError.value = null
  try {
    const r = await updateBootstrapDefault(value)
    bootstrapDefault.value = r.default
    if (hasDeploymentStatus()) await refresh()
  } catch (e) {
    bootstrapError.value = describeError(e, '设置引导档位失败')
  } finally {
    bootstrapSaving.value = false
  }
}

// —— GitHub 导入（发现 → 勾选 → 落盘）——
/** 导入面板行：server 发现结果 + 本地勾选态（可导入项默认全选）。 */
type ImportRow = { name: string; path: string; description: string; conflict: 'builtin' | 'local' | null; valid: boolean; checked: boolean }

const importUrl = ref('')
const importDiscovering = ref(false)
const importRows = ref<ImportRow[]>([])
const discoveredRepo = ref('')
const importWarnings = ref<string[]>([])
const importSubmitting = ref(false)
const importResult = ref<GitHubImportResult | null>(null)
const importError = ref<string | null>(null)

/** 是否存在「本地同名」勾选行——决定覆盖开关显隐（仅覆盖 local 冲突需要；
 * builtin 冲突不可导入，开关不为其出现）。 */
const importNeedsOverwrite = computed<boolean>(() =>
  importRows.value.some((row) => row.checked && row.conflict === 'local'),
)
const importOverwrite = ref(false)
const importCheckedCount = computed<number>(() => importRows.value.filter((row) => row.checked).length)

/** 行级禁选判定：内置冲突 / 非法名一律禁选。本地冲突行可勾选（勾选后
 * 覆盖开关出现——禁选它会让开关永不出现，死锁）；不勾开关直接导入时
 * server 按 exists 跳过，不会静默覆盖。 */
function rowBlocked(row: ImportRow): boolean {
  return row.conflict === 'builtin' || !row.valid
}

async function onDiscover(): Promise<void> {
  const repo = importUrl.value.trim()
  if (repo === '' || importDiscovering.value || importSubmitting.value) return
  importDiscovering.value = true
  discoveredRepo.value = ''
  importRows.value = []
  importOverwrite.value = false
  importError.value = null
  importResult.value = null
  importWarnings.value = []
  try {
    const r = await discoverGitHubSkills({ repo })
    discoveredRepo.value = repo
    importRows.value = r.skills.map((skill) => ({
      name: skill.name,
      path: skill.path,
      description: skill.description,
      conflict: skill.conflict ?? null,
      valid: skill.valid !== false,
      // 默认勾选所有可导入行（无冲突 + 合法名）——全选是主流意图
      checked: (skill.conflict ?? null) === null && skill.valid !== false,
    }))
    importWarnings.value = r.warnings
  } catch (e) {
    importError.value = describeError(e, '发现技能失败')
  } finally {
    importDiscovering.value = false
  }
}

const SKIPPED_REASON_TEXT: Record<GitHubImportResult['skipped'][number]['reason'], string> = {
  builtin: '与内置技能同名',
  exists: '本地已存在（未勾选覆盖）',
  'not-found': '未在仓库中发现',
  'fetch-failed': '拉取失败',
}

async function onImportSubmit(): Promise<void> {
  const names = importRows.value.filter((row) => row.checked).map((row) => row.name)
  const repo = discoveredRepo.value
  if (names.length === 0 || repo !== importUrl.value.trim() || importSubmitting.value || importDiscovering.value) return
  importSubmitting.value = true
  importError.value = null
  importResult.value = null
  try {
    const r = await importGitHubSkills({ repo, skills: names, overwrite: importOverwrite.value })
    importResult.value = r
    if (r.imported.length > 0) await refresh()
  } catch (e) {
    importError.value = describeError(e, '导入失败')
  } finally {
    importSubmitting.value = false
  }
}

// —— 查看（markdown 预览抽屉）——
const viewing = ref<SkillRow | null>(null)
const viewPath = ref<string | null>(null)
const viewingHtml = ref('')
const viewLoading = ref(false)
const viewError = ref<string | null>(null)

function installationLabel(item: InstalledSkill['installations'][number]): string {
  return `${hostLabel[item.target]} · ${item.scope === 'user' ? '用户级' : `项目：${item.project}`}${item.compatibility ? ' · 兼容目录' : ''}`
}

const viewInstallations = computed(() => {
  const entries = new Map<string, InstalledSkill['installations'][number]>()
  for (const item of viewing.value?.installed?.installations ?? []) {
    const existing = entries.get(item.path)
    if (!existing || (existing.compatibility && !item.compatibility)) entries.set(item.path, item)
  }
  const versions = [...entries.values()].map(item => ({ path: item.path, label: installationLabel(item) }))
  return versions.map(item => ({ ...item, optionLabel: versions.some(other => other !== item && other.label === item.label)
    ? `${item.label} · ${item.path}` : item.label }))
})
const viewHasLibrary = computed(() => viewing.value !== null && viewing.value.source !== 'installed')
const viewInstallation = computed(() => viewInstallations.value.find(item => item.path === viewPath.value))
const viewSource = computed(() => viewPath.value !== null || !viewing.value ? 'installed' : derivedSource(viewing.value))

function openView(s: SkillRow): void {
  viewing.value = s
  viewPath.value = s.source === 'installed' ? viewInstallations.value[0]?.path ?? null : null
}

watch([viewing, viewPath], async ([skill, path], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  viewError.value = null
  viewingHtml.value = ''
  viewLoading.value = skill !== null
  if (skill === null) return
  try {
    if (path === null && skill.source === 'installed') throw new Error('没有可查看的安装版本')
    const detail = path === null ? await getSkill(skill.name) : await getInstalledSkill(skill.name, path)
    if (current) viewingHtml.value = renderMarkdown(detail.body)
  } catch (e) {
    if (current) viewError.value = describeError(e, '加载技能失败')
  } finally {
    if (current) viewLoading.value = false
  }
})

function closeView(): void {
  viewing.value = null
  viewPath.value = null
}

// —— 部署 ——
const selectedTargets = ref<Target[]>([...CLI_IDS])
const deploying = ref(false)
const deployError = ref<string | null>(null)
const deployResult = ref<SkillsDeployRunResult | null>(null)
const deploySkillName = ref<string | null>(null)
const deploySelection = ref<string[]>([])
const selectedSkills = ref<string[]>([])
const deployTitle = computed(() => deploySkillName.value !== null ? '部署单个技能'
  : deploySelection.value.length > 0 ? '部署所选技能' : '部署整个技能库')

function canDeploy(s: SkillRow): boolean {
  return s.source === 'local' && s.enabled !== false
}

watch(() => items.value.filter(canDeploy).map(s => s.name), (available) => {
  const allowed = new Set(available)
  selectedSkills.value = selectedSkills.value.filter(name => allowed.has(name))
})

const selectablePage = computed(() => pagedItems.value.filter(canDeploy).map(s => s.name))
const pageSelectedCount = computed(() => selectablePage.value.filter(name => selectedSkills.value.includes(name)).length)
const pageSelected = computed(() => selectablePage.value.length > 0 && pageSelectedCount.value === selectablePage.value.length)

function togglePageSelection(): void {
  const pageNames = new Set(selectablePage.value)
  selectedSkills.value = pageSelected.value
    ? selectedSkills.value.filter(name => !pageNames.has(name))
    : [...new Set([...selectedSkills.value, ...pageNames])]
}

/** chip 开关：选择变更即丢弃旧结果（旧结论绝不为新选择背书）。 */
function toggleTarget(t: Target): void {
  deployResult.value = null
  deployError.value = null
  const i = selectedTargets.value.indexOf(t)
  if (i === -1) selectedTargets.value.push(t)
  else selectedTargets.value.splice(i, 1)
}

function openDeploy(name: string | null = null, selection: string[] = []): void {
  deploySkillName.value = name
  deploySelection.value = [...selection]
  showDeploy.value = true
  deployResult.value = null
  deployError.value = null
}

function closeDeploy(): void {
  if (!deploying.value && !bootstrapSaving.value) showDeploy.value = false
}

async function onDeploy(): Promise<void> {
  if (deploying.value || selectedTargets.value.length === 0) return
  deploying.value = true
  deployError.value = null
  deployResult.value = null
  try {
    const targets = [...selectedTargets.value]
    deployResult.value = deploySkillName.value !== null
      ? await deployOneSkill(deploySkillName.value, targets)
      : deploySelection.value.length > 0
        ? await deploySkills(targets, [...deploySelection.value])
        : await deploySkills(targets)
    await Promise.all([refreshInstalled(), ...(hasDeploymentStatus() ? [refresh()] : [])])
  } catch (e) {
    deployError.value = describeError(e, '部署失败')
  } finally {
    deploying.value = false
  }
}

// —— 编辑器预览 tab ——
const editorMode = ref<'edit' | 'preview'>('edit')
const editorHtml = computed<string>(() => (editorMode.value === 'preview' ? renderMarkdown(editText.value) : ''))
</script>

<template>
  <section class="skills cf-page">
    <header class="cf-page-head">
      <div><p class="cf-eyebrow">本地资源</p><h1>技能库</h1><p>在同一张列表里查找、预览和分类库内或本机安装的技能。</p></div>
      <div class="cf-actions">
        <button data-testid="skill-import-open" type="button" class="cf-button" aria-haspopup="dialog" @click="showImport = true">从 GitHub 导入</button>
        <button data-testid="skill-deploy-open" type="button" class="cf-button" aria-haspopup="dialog" @click="openDeploy()">部署全部</button>
        <button type="button" class="cf-button" aria-haspopup="dialog" @click="showContextGuide = true">从会话生成 Skill</button>
        <button data-testid="skill-create-open" type="button" class="cf-button cf-button--primary" aria-haspopup="dialog" @click="showCreate = true">＋ 新建技能</button>
      </div>
    </header>
    <p v-if="loadError !== null" data-testid="skills-load-error" class="error-bar">{{ loadError }}</p>
    <p v-if="installedError !== null" class="error-bar" role="status">{{ installedError }}</p>

    <!-- 工具栏：主操作 + 搜索（对齐流水线列表的 toolbar 形态） -->
    <div class="toolbar">
      <input
        v-model="search"
        data-testid="skill-search"
        type="search"
        placeholder="搜索名称 / 描述 / 内容…"
        aria-label="搜索技能"
      />
      <button type="button" class="cf-button" :disabled="installedLoading" @click="refreshInstalled">刷新本机安装</button>
    </div>

    <!-- 筛选条：分类/来源/状态三组单选 chip，与搜索框 AND 组合（客户端过滤） -->
    <div class="filter-bar" data-testid="skill-filters">
      <div class="filter-group" role="group" aria-label="按分类筛选">
        <span class="filter-label">分类</span>
        <button
          data-testid="skill-filter-category"
          type="button"
          class="chip"
          :class="{ 'is-on': filterCategory === 'all' }"
          @click="filterCategory = 'all'"
        >全部</button>
        <button
          v-for="c in distinctCategories"
          :key="c"
          data-testid="skill-filter-category"
          type="button"
          class="chip"
          :class="{ 'is-on': filterCategory === c }"
          :data-value="c"
          @click="filterCategory = c"
        >{{ c }}</button>
        <button
          data-testid="skill-filter-category"
          type="button"
          class="chip"
          :class="{ 'is-on': filterCategory === UNCATEGORIZED }"
          data-value="__uncategorized__"
          @click="filterCategory = UNCATEGORIZED"
        >未分类</button>
      </div>
      <div class="filter-group" role="group" aria-label="按来源筛选">
        <span class="filter-label">来源</span>
        <button
          v-for="opt in SOURCE_OPTIONS"
          :key="opt.value"
          data-testid="skill-filter-source"
          type="button"
          class="chip"
          :class="{ 'is-on': filterSource === opt.value }"
          :data-value="opt.value"
          @click="filterSource = opt.value"
        >{{ opt.label }}</button>
      </div>
      <div class="filter-group" role="group" aria-label="按来源仓库筛选">
        <span class="filter-label">仓库</span>
        <button
          data-testid="skill-filter-repo"
          type="button"
          class="chip"
          :class="{ 'is-on': filterRepo === 'all' }"
          data-value="all"
          @click="filterRepo = 'all'"
        >全部</button>
        <button
          v-for="r in distinctRepos"
          :key="r"
          data-testid="skill-filter-repo"
          type="button"
          class="chip"
          :class="{ 'is-on': filterRepo === r }"
          :data-value="r"
          :title="r"
          @click="filterRepo = r"
        >{{ r }}</button>
      </div>
      <div class="filter-group" role="group" aria-label="按状态筛选">
        <span class="filter-label">状态</span>
        <button
          v-for="opt in STATUS_OPTIONS"
          :key="opt.value"
          data-testid="skill-filter-status"
          type="button"
          class="chip"
          :class="{ 'is-on': filterStatus === opt.value }"
          :data-value="opt.value"
          @click="filterStatus = opt.value"
        >{{ opt.label }}</button>
      </div>
    </div>

    <ContextToSkillGuide :open="showContextGuide" @close="showContextGuide = false" @refresh="refreshSavedSkill" />
    <AppModal :open="showCreate" title="新建技能" description="填写技能名和 Markdown 正文。" wide :dismissible="!creating" @close="closeCreate">
      <form id="skill-create-form" class="form" @submit.prevent="onCreate">
        <label for="skill-create-name">技能名</label>
        <input
          id="skill-create-name"
          v-model="newName"
          data-testid="skill-create-name"
          type="text"
          placeholder="技能名（小写字母开头）"
          aria-label="技能名"
          :disabled="creating"
        />
        <label for="skill-create-body">技能正文</label>
        <textarea
          id="skill-create-body"
          v-model="newBody"
          data-testid="skill-create-body"
          rows="6"
          placeholder="markdown 正文（可带 description frontmatter）"
          aria-label="技能正文"
          :disabled="creating"
        ></textarea>
        <p v-if="nameHint !== null" data-testid="skill-create-hint" class="hint">{{ nameHint }}</p>
        <p v-if="createError !== null" data-testid="skill-create-error" class="error-bar">{{ createError }}</p>
      </form>
      <template #footer>
        <button type="button" class="cf-button" :disabled="creating" @click="closeCreate">取消</button>
        <button data-testid="skill-create-submit" type="submit" form="skill-create-form" class="cf-button cf-button--primary" :disabled="creating || newName.trim() === '' || nameHint !== null">{{ creating ? '创建中…' : '创建技能' }}</button>
      </template>
    </AppModal>

    <AppModal :open="showDeploy" :title="deployTitle" description="选择要写入的 CLI 技能目录。" wide :dismissible="!deploying && !bootstrapSaving" @close="closeDeploy">
      <div class="dialog-stack">
      <p class="hint">
        <template v-if="deploySkillName !== null">
          只部署技能 <strong>{{ deploySkillName }}</strong> 到所选 CLI（不触碰其他技能的产物）。
        </template>
        <template v-else-if="deploySelection.length > 0">
          只部署以下 {{ deploySelection.length }} 个技能。
        </template>
        <template v-else>
          将全部本地技能编译部署到所选 CLI（内置技能各 CLI 已自带，不需要部署；
          已禁用的技能跳过编译，且其已部署产物会被移除）。
        </template>
      </p>
      <ul v-if="deploySelection.length > 0" class="deploy-selection" aria-label="所选技能">
        <li v-for="name in deploySelection" :key="name">{{ name }}</li>
      </ul>
      <div class="chips" role="group" aria-label="部署目标">
        <button
          v-for="t in CLI_IDS"
          :key="t"
          data-testid="skill-deploy-target"
          type="button"
          class="chip"
          :class="{ 'is-on': selectedTargets.includes(t) }"
          :aria-pressed="selectedTargets.includes(t)"
          :disabled="deploying"
          @click="toggleTarget(t)"
        >{{ t }}</button>
      </div>
      <!-- 自动引导全局设置：部署面板内联（强度档即时生效，server 同步重写 AGENTS.md 托管段） -->
      <div v-if="bootstrapAvailable" data-testid="skill-bootstrap-box" class="bootstrap-box">
        <p class="hint">
          自动引导：CLI 会话启动时注入已部署技能清单（claude-code 走 SessionStart hook 动态注入；opencode 写入 AGENTS.md 托管段）。
          「严格」= 哪怕只有 1% 适用也必须先调用技能；「温和」= 任务开始前检查，命中再用；「关闭」= 全部不注入（技能仍可用 Skill 工具手动调用）。
        </p>
        <div class="chips" role="group" aria-label="自动引导默认档">
          <button
            v-for="opt in BOOTSTRAP_OPTIONS"
            :key="opt.value"
            data-testid="skill-bootstrap-option"
            type="button"
            class="chip"
            :class="{ 'is-on': bootstrapDefault === opt.value }"
            :data-value="opt.value"
            :disabled="bootstrapSaving || deploying"
            @click="onBootstrapDefault(opt.value)"
          >{{ opt.label }}</button>
        </div>
        <p v-if="bootstrapError !== null" data-testid="skill-bootstrap-error" class="error-bar">{{ bootstrapError }}</p>
      </div>
      <p v-if="deployError !== null" data-testid="skill-deploy-error" class="error-bar">{{ deployError }}</p>
      <div v-if="deployResult !== null" class="deploy-result">
        <p v-if="deployResult.unchanged === true" data-testid="skill-deploy-unchanged" class="ok-bar">
          所有文件均无变更——未写入任何内容
        </p>
        <template v-else>
          <ul>
            <li v-for="r in deployResult.results" :key="r.target" data-testid="skill-deploy-result">
              {{ r.target }}：已写入 {{ r.written }} 个文件
              <span v-if="r.backupDir !== null" class="backup">备份：{{ r.backupDir }}</span>
            </li>
          </ul>
          <p class="rollback-hint">回滚请执行 cli 命令：recastflow rollback</p>
        </template>
        <!-- 已禁用/已删除技能的产物回收：unchanged 与 planned 分支都可能出现（部署即收敛） -->
        <ul v-if="deployResult.removed !== undefined && deployResult.removed.length > 0" class="removed-list">
          <li v-for="r in deployResult.removed" :key="r.target" data-testid="skill-deploy-removed">
            {{ r.target }}：已移除已禁用/已删除技能 {{ r.skills.join('、') }} 的部署产物
          </li>
        </ul>
      </div>
      </div>
      <template #footer>
        <button v-if="deploySkillName !== null" data-testid="skill-deploy-mode-exit" type="button" class="cf-button" :disabled="deploying || bootstrapSaving" @click="openDeploy()">改为全部技能</button>
        <button type="button" class="cf-button" :disabled="deploying || bootstrapSaving" @click="closeDeploy">{{ deployResult ? '完成' : '取消' }}</button>
        <button data-testid="skill-deploy-button" type="button" class="cf-button cf-button--primary"
          :disabled="deploying || bootstrapSaving || selectedTargets.length === 0" @click="onDeploy">{{ deploying ? '部署中…' : deploySkillName !== null ? `部署 ${deploySkillName}` : deploySelection.length > 0 ? `部署 ${deploySelection.length} 个技能` : '部署全部技能' }}</button>
      </template>
    </AppModal>

    <AppModal :open="showImport" title="从 GitHub 导入技能" description="发现仓库中的技能，再选择要导入的条目。" wide :dismissible="!importDiscovering && !importSubmitting" @close="closeImport">
      <section data-testid="skill-import-panel" class="dialog-stack">
      <p class="hint">
        支持 owner/repo 或完整 URL（可带 /tree/分支/子目录）。发现后勾选导入——与内置同名或名字不合规的行禁选，本地同名需勾选「覆盖同名」。
      </p>
      <form id="skill-import-source" class="form import-source" @submit.prevent="onDiscover">
        <input
          v-model="importUrl"
          data-testid="skill-import-url"
          type="text"
          placeholder="owner/repo 或 https://github.com/owner/repo"
          aria-label="GitHub 仓库地址"
          :disabled="importDiscovering || importSubmitting"
        />
          <button
            data-testid="skill-import-discover"
            type="submit"
            class="cf-button"
            :disabled="importUrl.trim() === '' || importDiscovering || importSubmitting"
          >{{ importDiscovering ? '发现中…' : '发现技能' }}</button>
      </form>
      <p v-if="importWarnings.length > 0" data-testid="skill-import-warnings" class="hint">{{ importWarnings.join('；') }}</p>
      <p v-if="importError !== null" data-testid="skill-import-error" class="error-bar">{{ importError }}</p>
      <div v-if="importRows.length > 0" class="import-table-scroll" role="region" aria-label="发现的技能" tabindex="0">
      <table data-testid="skill-import-table" class="skill-table import-table">
        <thead>
          <tr>
            <th class="import-check-col"></th>
            <th>名称</th>
            <th>描述</th>
            <th>路径</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in importRows" :key="row.path" data-testid="skill-import-row" :class="{ 'is-blocked': rowBlocked(row) }">
            <td class="import-check-col">
              <input
                v-model="row.checked"
                data-testid="skill-import-check"
                type="checkbox"
                :disabled="rowBlocked(row) || importSubmitting"
                :aria-label="`导入 ${row.name}`"
              />
            </td>
            <td class="name-cell">
              <span class="name">{{ row.name }}</span>
              <span v-if="row.conflict === 'builtin'" data-testid="skill-import-conflict" class="source-badge disabled-badge">与内置冲突</span>
              <span v-else-if="row.conflict === 'local'" data-testid="skill-import-conflict" class="source-badge disabled-badge">本地同名</span>
              <span v-else-if="!row.valid" data-testid="skill-import-conflict" class="source-badge disabled-badge">名字不合规</span>
            </td>
            <td class="desc-cell" :title="row.description">{{ row.description }}</td>
            <td class="preview-cell" :title="row.path">{{ row.path }}</td>
          </tr>
        </tbody>
      </table>
      </div>
      <p v-else-if="!importDiscovering && importUrl.trim() !== '' && importError === null" class="hint">
        点「发现技能」获取仓库内的技能清单
      </p>
        <label v-if="importRows.length > 0 && (importNeedsOverwrite || importOverwrite)" class="overwrite-label">
          <input v-model="importOverwrite" data-testid="skill-import-overwrite" type="checkbox" :disabled="importSubmitting" />
          覆盖同名本地技能
        </label>
      <div v-if="importResult !== null" data-testid="skill-import-result" class="deploy-result">
        <p v-if="importResult.imported.length > 0" class="ok-bar">
          已导入 {{ importResult.imported.length }} 个技能：{{ importResult.imported.join('、') }}
        </p>
        <p v-else class="hint">没有导入任何技能</p>
        <ul v-if="importResult.skipped.length > 0" class="removed-list">
          <li v-for="s in importResult.skipped" :key="s.name" data-testid="skill-import-skipped">
            {{ s.name }}：已跳过（{{ SKIPPED_REASON_TEXT[s.reason] }}）
          </li>
        </ul>
      </div>
      </section>
      <template #footer>
        <button type="button" class="cf-button" :disabled="importDiscovering || importSubmitting" @click="closeImport">{{ importResult ? '完成' : '取消' }}</button>
        <button v-if="importRows.length > 0" data-testid="skill-import-submit" type="button" class="cf-button cf-button--primary"
          :disabled="importCheckedCount === 0 || importDiscovering || importSubmitting || discoveredRepo !== importUrl.trim()"
          @click="onImportSubmit">{{ importSubmitting ? '导入中…' : `导入所选（${importCheckedCount}）` }}</button>
      </template>
    </AppModal>

    <!-- 删除/开关/分类失败错误条：区块级展示位，独立于行内编辑器（未展开也可见） -->
    <p v-if="deleteError !== null" data-testid="skill-error" class="error-bar">{{ deleteError }}</p>
    <p v-if="toggleError !== null" data-testid="skill-toggle-error" class="error-bar">{{ toggleError }}</p>
    <p v-if="categoryError !== null" data-testid="skill-category-error" class="error-bar">{{ categoryError }}</p>

    <div v-if="selectedSkills.length > 0" class="selection-bar cf-actions">
      <span role="status">已选 {{ selectedSkills.length }} 个技能</span>
      <button type="button" class="cf-button" @click="selectedSkills = []">清空选择</button>
      <button data-testid="skill-deploy-selected" type="button" class="cf-button cf-button--primary" aria-haspopup="dialog" @click="openDeploy(null, selectedSkills)">部署所选（{{ selectedSkills.length }}）</button>
    </div>

    <!-- 列表（后台风格表格） -->
    <p v-if="!loading && !installedLoading && loadError === null && installedError === null && mergedItems.length === 0" data-testid="skills-empty" class="empty-state">
      暂无技能——点上方「＋ 新建技能」，或用 recastflow init 内置技能起步
    </p>
    <p v-else-if="!loading && !installedLoading && mergedItems.length > 0 && visibleItems.length === 0" data-testid="skills-filter-empty" class="empty-state">
      无匹配技能——换个关键词试试
    </p>
    <div v-else-if="!loading && visibleItems.length > 0" class="skill-table-scroll" role="region" aria-label="技能列表" tabindex="0">
    <table data-testid="skills-table" class="skill-table">
      <thead>
        <tr>
          <th class="select-col" aria-label="选择">
            <input type="checkbox" aria-label="选择本页可部署技能" :checked="pageSelected" :indeterminate="pageSelectedCount > 0 && !pageSelected" :disabled="selectablePage.length === 0" @change="togglePageSelection" />
          </th>
          <th class="name-col">名称</th>
          <th class="category-col">分类</th>
          <th class="origin-col">来源</th>
          <th class="repo-col">仓库</th>
          <th class="imported-col">已导入</th>
          <th class="desc-col">描述</th>
          <th class="preview-col">内容</th>
          <th class="actions-col">操作</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="s in pagedItems" :key="s.name">
          <tr data-testid="skill-card" class="row" :class="{ 'is-disabled': s.enabled === false }">
            <td class="select-col">
              <input v-if="canDeploy(s)" v-model="selectedSkills" type="checkbox" :value="s.name" :aria-label="`选择 ${s.name}`" />
            </td>
            <td class="name-cell">
                <button type="button" class="name skill-name-button" @click="openView(s)">{{ s.name }}</button>
              <span v-if="s.enabled === false" data-testid="skill-disabled-badge" class="source-badge disabled-badge">已禁用</span>
            </td>
            <!-- 分类列：独立成列（未标注显示 —）；行内编辑入口仍在操作列 -->
            <td class="category-cell">
              <span v-if="s.category !== undefined" data-testid="skill-category" class="source-badge category-badge">{{ s.category }}</span>
              <span v-else class="hint">—</span>
            </td>
            <!-- 来源列：内置/手动/导入徽标 -->
            <td class="origin-cell">
              <span data-testid="skill-source" class="source-badge" :data-source="derivedSource(s)">
                 {{ sourceLabel[derivedSource(s)] }}
               </span>
               <div v-if="s.installed" class="skill-hosts">
                 <span v-for="target in [...new Set(s.installed.installations.map(entry => entry.target))]" :key="target" class="source-badge skill-host">{{ hostLabel[target] }}</span>
               </div>
            </td>
            <!-- 仓库列：导入技能的 owner/repo（title 悬浮完整出处：仓库/分支/路径/时间）；其余 — -->
            <td class="repo-cell">
              <span v-if="s.origin !== undefined" data-testid="skill-origin" class="origin-repo" :title="originTitle(s)">{{ originLabel(s) }}</span>
              <span v-else class="hint">—</span>
            </td>
            <!-- 已导入列：有 origin（GitHub 导入在案）→ 绿色徽标；其余 — -->
            <td class="imported-cell">
              <span v-if="s.origin !== undefined" data-testid="skill-imported-flag" class="source-badge imported-flag">已导入</span>
              <span v-else class="hint">—</span>
            </td>
            <td class="desc-cell" :title="s.description">
              {{ s.description }}
              <small v-for="status in s.deployment" :key="status.target" class="hint" style="display: block">
                {{ status.target }} · {{ status.artifact }} · {{ status.injection }}
              </small>
            </td>
            <td class="preview-cell" :title="s.preview || s.installed?.preview">{{ s.preview || s.installed?.preview || (s.source === 'installed' ? '查看正文' : '—') }}</td>
            <td class="actions-cell">
              <button data-testid="skill-view" type="button" class="row-btn" @click="openView(s)">查看</button>
              <template v-if="s.source === 'local'">
                <button data-testid="skill-edit" type="button" class="row-btn" @click="startEdit(s)">编辑</button>
                <button
                  data-testid="skill-row-deploy"
                  type="button"
                  class="row-btn"
                  :disabled="s.enabled === false"
                  :title="s.enabled === false ? '已禁用——启用后再部署' : undefined"
                   @click="openDeploy(s.name)"
                >部署</button>
                <button
                   data-testid="skill-toggle"
                   type="button"
                   class="row-btn"
                   role="switch"
                   :aria-checked="s.enabled !== false"
                   :aria-label="`${s.name} 启用状态`"
                  :disabled="toggling !== null"
                  @click="onToggleEnabled(s)"
                >{{ s.enabled === false ? '启用' : '禁用' }}</button>
                <template v-if="deleteTarget === s.name">
                   <span class="confirm-text">确认删除 {{ s.name }}？技能目录将一并移除。</span>
                  <button data-testid="skill-delete-confirm" type="button" class="danger-btn" @click="onDeleteConfirm">确认删除</button>
                  <button type="button" class="row-btn" @click="deleteTarget = null">取消</button>
                </template>
                <button v-else data-testid="skill-delete" type="button" class="row-btn danger" @click="openDelete(s.name)">删除</button>
              </template>
              <template v-if="categorizing === s.name">
                <input v-model="categoryDraft" data-testid="skill-category-input" type="text" class="category-input"
                  placeholder="分类名（留空清除）" aria-label="技能分类" @keyup.enter="onCategorySave(s)" />
                <button data-testid="skill-category-save" type="button" class="row-btn" :disabled="categorySaving" @click="onCategorySave(s)">保存</button>
                <button data-testid="skill-category-cancel" type="button" class="row-btn" @click="closeCategory">取消</button>
               </template>
              <button v-else data-testid="skill-category-edit" type="button" class="row-btn" @click="openCategory(s)">分类</button>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
    </div>

    <AppModal :open="editing !== null" :title="`编辑 ${editing ?? ''}`" :dismissible="!editSaving" @close="closeEditor">
              <section data-testid="skill-editor" class="editor">
                <header class="editor-head">
                  <div class="head-tools">
                    <div class="mode-tabs" role="group" aria-label="编辑器模式">
                      <button
                        data-testid="skill-editor-tab-edit"
                        type="button"
                        class="tab"
                        :class="{ 'is-on': editorMode === 'edit' }"
                        :aria-pressed="editorMode === 'edit'"
                        @click="editorMode = 'edit'"
                      >编辑</button>
                      <button
                        data-testid="skill-editor-tab-preview"
                        type="button"
                        class="tab"
                        :class="{ 'is-on': editorMode === 'preview' }"
                        :aria-pressed="editorMode === 'preview'"
                        @click="editorMode = 'preview'"
                      >预览</button>
                    </div>
                    <button data-testid="skill-editor-close" type="button" class="row-btn" :disabled="editSaving" @click="closeEditor">关闭编辑器</button>
                  </div>
                </header>
                <p v-if="editLoading" class="hint">加载中…</p>
                <template v-else-if="editorMode === 'edit'">
                  <textarea
                    v-model="editText"
                    data-testid="skill-editor-body"
                    rows="10"
                    aria-label="技能正文编辑"
                  ></textarea>
                </template>
                <!-- 预览：渲染当前 editText（markdown 安全子集，原文不透传 HTML） -->
                <article
                  v-else
                  data-testid="skill-editor-preview"
                  class="md-body"
                  aria-label="技能正文预览"
                  v-html="editorHtml"
                ></article>
                <p v-if="editSaved" data-testid="skill-editor-saved" class="ok-bar">已保存</p>
                <p v-if="editError !== null" data-testid="skill-editor-error" class="error-bar">{{ editError }}</p>
                <div v-if="confirmDiscardEdit" class="cf-actions" role="alert">
                  <span>有未保存的修改。</span>
                  <button type="button" class="cf-button" @click="confirmDiscardEdit = false">继续编辑</button>
                  <button type="button" class="cf-button" @click="discardEditor">放弃修改</button>
                </div>
                <button data-testid="skill-editor-save" type="button" class="primary-btn" :disabled="editLoading || editSaving" @click="onSave">
                  {{ editSaving ? '保存中…' : '保存' }}
                </button>
              </section>
    </AppModal>

    <!-- 分页脚（仅多页时出现）：作用于筛选后的子集，搜索/筛选变更即回第一页 -->
    <nav v-if="totalPages > 1" class="pagination" data-testid="skill-pagination" aria-label="技能列表分页">
      <button
        data-testid="skill-page-prev"
        type="button"
        class="row-btn"
        :disabled="page === 1"
        @click="gotoPage(page - 1)"
      >上一页</button>
      <button
        v-for="n in totalPages"
        :key="n"
        data-testid="skill-page-chip"
        type="button"
        class="chip"
        :class="{ 'is-on': page === n }"
        :data-page="n"
        @click="gotoPage(n)"
      >{{ n }}</button>
      <button
        data-testid="skill-page-next"
        type="button"
        class="row-btn"
        :disabled="page === totalPages"
        @click="gotoPage(page + 1)"
      >下一页</button>
      <span data-testid="skill-page-info" class="hint">共 {{ visibleItems.length }} 个技能 · 第 {{ page }} / {{ totalPages }} 页</span>
    </nav>

    <!-- 查看抽屉：markdown 渲染预览（含内置技能） -->
    <div v-if="viewing !== null" class="drawer-overlay" @click.self="closeView">
      <aside class="drawer" data-testid="skill-viewer" role="dialog" aria-modal="true" :aria-label="`技能预览 ${viewing.name}`">
        <header class="drawer-head">
          <h3>
            {{ viewing.name }}
            <span data-testid="skill-viewer-source" class="source-badge" :data-source="viewSource">
              {{ sourceLabel[viewSource] }}
            </span>
            <span v-if="viewing.category !== undefined" data-testid="skill-viewer-category" class="source-badge category-badge">{{ viewing.category }}</span>
            <span v-if="viewPath === null && viewing.origin !== undefined" data-testid="skill-viewer-origin" class="origin-repo" :title="originTitle(viewing)">{{ originLabel(viewing) }}</span>
          </h3>
          <button data-testid="skill-viewer-close" type="button" class="row-btn" @click="closeView">关闭</button>
        </header>
        <div v-if="viewInstallations.length > 0" class="skill-locations">
          <label v-if="viewHasLibrary || viewInstallations.length > 1">版本
            <select v-model="viewPath">
              <option v-if="viewHasLibrary" :value="null">库内版本</option>
              <option v-for="entry in viewInstallations" :key="entry.path" :value="entry.path">{{ entry.optionLabel }}</option>
            </select>
          </label>
          <p v-else-if="viewInstallation" class="hint">{{ viewInstallation.label }}</p>
          <code v-if="viewInstallation" data-testid="skill-viewer-path">{{ viewInstallation.path }}</code>
        </div>
        <p v-if="viewLoading" class="hint" role="status">加载中…</p>
        <p v-else-if="viewError !== null" class="error-bar" role="alert">{{ viewError }}</p>
        <p v-else-if="!viewingHtml && viewPath !== null" class="hint">文件没有正文。</p>
        <!-- 渲染产物由 renderMarkdown 生成（原文已转义），v-html 无注入面 -->
        <article v-else data-testid="skill-viewer-body" class="md-body" v-html="viewingHtml"></article>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.skills {
  padding: var(--cf-space-3) var(--cf-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-3);
}
.page-head h1 {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
}
.page-sub {
  margin: var(--cf-space-1) 0 0;
  font-size: var(--cf-font-size-sm);
  color: var(--cf-text-tertiary);
}
.toolbar {
  display: flex;
  gap: var(--cf-space-2);
  align-items: center;
  flex-wrap: wrap;
}
.toolbar input[type='search'] {
  flex: 1;
  min-width: 180px;
  height: var(--cf-control-h);
  padding: 0 var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: var(--cf-font-size-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  box-sizing: border-box;
}
.toolbar input[type='search']:focus {
  outline: none;
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 3px var(--cf-ring-accent-soft);
}
/* —— 按钮体系：主操作实色 / 工具与行内幽灵 / 危险红字 —— */
.primary-btn {
  height: var(--cf-control-h);
  padding: 0 var(--cf-space-3);
  border: none;
  border-radius: var(--cf-radius-sm);
  background: var(--cf-accent-fill);
  color: var(--cf-text-on-fill);
  font-size: var(--cf-font-size-sm);
  cursor: pointer;
}
.primary-btn:hover {
  filter: brightness(1.08);
}
.primary-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  filter: none;
}
.tool-btn,
.row-btn {
  height: var(--cf-control-h-sm);
  padding: 0 var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  font-size: var(--cf-font-size-sm);
  cursor: pointer;
}
.tool-btn {
  height: var(--cf-control-h);
}
.tool-btn:hover,
.row-btn:hover {
  background: var(--cf-surface-muted);
  border-color: var(--cf-border-hover);
}
.row-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.row-btn.danger {
  color: var(--cf-danger);
}
.row-btn.danger:hover {
  background: var(--cf-danger-bg);
  border-color: var(--cf-danger);
}
.danger-btn {
  height: var(--cf-control-h-sm);
  padding: 0 var(--cf-space-2);
  border: 1px solid var(--cf-danger);
  border-radius: var(--cf-radius-sm);
  background: var(--cf-danger-bg);
  color: var(--cf-danger);
  font-size: var(--cf-font-size-sm);
  cursor: pointer;
}
.danger-btn:hover {
  background: var(--cf-failed-strong-bg);
}
.error-bar {
  background: var(--cf-danger-bg);
  border: 1px solid var(--cf-danger);
  color: var(--cf-danger);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: var(--cf-font-size-sm);
}
.ok-bar {
  background: var(--cf-success-bg);
  border: 1px solid var(--cf-success);
  color: var(--cf-success);
  padding: var(--cf-space-2) var(--cf-space-3);
  border-radius: var(--cf-radius-sm);
  margin: 0;
  font-size: var(--cf-font-size-sm);
}
.hint {
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-sm);
  margin: 0;
}
/* —— 操作弹窗和批量选择 —— */
.dialog-stack { display: grid; gap: 12px; min-width: 0; }
.form > label { font-weight: 650; color: var(--cf-text); }
.form input { min-height: 40px; }
.form.import-source { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
.import-source .cf-button { min-height: 40px; }
.import-table-scroll { overflow-x: auto; }
.deploy-selection { display: flex; flex-wrap: wrap; gap: 6px; list-style: none; margin: 0; padding: 0; }
.deploy-selection li { padding: 4px 8px; border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); overflow-wrap: anywhere; }
.selection-bar { padding: 8px 12px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius-sm); background: var(--cf-surface-muted); }
.selection-bar span { margin-inline-end: auto; font-size: 13px; }
.skill-table .select-col { width: 38px; text-align: center; }
.select-col input { width: 16px; height: 16px; margin: 0; accent-color: var(--cf-accent); }
@media (max-width: 480px) {
  .form.import-source { grid-template-columns: 1fr; }
  .form.import-source .cf-button { justify-self: end; }
}
.form {
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
.form input,
.form textarea,
.editor textarea {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: var(--cf-font-size-sm);
  font-family: var(--cf-font-mono);
  background: var(--cf-surface);
  color: var(--cf-text);
  box-sizing: border-box;
  width: 100%;
}
.form input {
  font-family: var(--cf-font);
}
.form input:focus,
.form textarea:focus,
.editor textarea:focus {
  outline: none;
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 3px var(--cf-ring-accent-soft);
}
.form textarea {
  resize: vertical;
}
.chips {
  display: flex;
  gap: var(--cf-space-2);
}
.chip {
  padding: var(--cf-space-1) var(--cf-space-3);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-pill);
  background: var(--cf-surface);
  color: var(--cf-text-secondary);
  font-size: var(--cf-font-size-sm);
  cursor: pointer;
}
.chip.is-on {
  background: var(--cf-accent-bg);
  border-color: var(--cf-accent);
  color: var(--cf-accent);
  font-weight: 600;
}
.deploy-result ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-1);
  font-size: var(--cf-font-size-sm);
}
.removed-list {
  color: var(--cf-text-secondary);
}
.backup {
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-xs);
  margin-left: var(--cf-space-2);
}
.rollback-hint {
  margin: var(--cf-space-1) 0 0;
  font-size: var(--cf-font-size-xs);
  color: var(--cf-text-tertiary);
}
/* —— 空态 —— */
.empty-state {
  margin: var(--cf-space-4) 0;
  padding: var(--cf-space-4);
  border: 1px dashed var(--cf-border-strong);
  border-radius: var(--cf-radius);
  text-align: center;
  color: var(--cf-text-tertiary);
  font-size: var(--cf-font-size-sm);
}
/* —— 表格（对齐流水线列表 compact 风格） —— */
.skill-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--cf-font-size-sm);
  background: var(--cf-surface);
  border: 1px solid var(--cf-border);
  border-radius: var(--cf-radius);
  overflow: hidden;
}
.skill-table th {
  text-align: left;
  font-size: var(--cf-font-size-xs);
  color: var(--cf-text-tertiary);
  font-weight: 600;
  padding: var(--cf-space-2);
  background: var(--cf-surface-muted);
  border-bottom: 1px solid var(--cf-border);
}
.skill-table td {
  padding: var(--cf-space-2) var(--cf-space-2);
  border-bottom: 1px solid var(--cf-border-soft);
  vertical-align: middle;
}
.skill-table tbody tr:last-child td {
  border-bottom: none;
}
.skill-table tbody tr.row:hover {
  background: var(--cf-surface-muted);
}
.row.is-disabled td {
  opacity: 0.55;
}
.name-cell {
  white-space: nowrap;
}
.name-cell .name {
  font-weight: 600;
  color: var(--cf-text);
}
.name-cell .source-badge {
  margin-left: var(--cf-space-1);
}
.desc-cell,
.preview-cell {
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--cf-text-secondary);
}
.preview-cell {
  font-family: var(--cf-font-mono);
  font-size: var(--cf-font-size-xs);
}
.actions-cell {
  white-space: nowrap;
  text-align: right;
}
.actions-cell .row-btn {
  margin-left: var(--cf-space-1);
}
.confirm-text {
  color: var(--cf-blocked);
  margin-right: var(--cf-space-1);
  font-size: var(--cf-font-size-xs);
}
.editor-cell {
  background: var(--cf-surface-muted);
  padding: var(--cf-space-3);
}
.source-badge {
  padding: 1px 8px;
  border-radius: var(--cf-radius-pill);
  font-size: 11px;
}
.disabled-badge {
  background: var(--cf-neutral-badge-bg);
  color: var(--cf-text-tertiary);
}
.category-badge {
  background: var(--cf-neutral-badge-bg);
  color: var(--cf-text-secondary);
}
/* —— 分类/来源/仓库/已导入/强度独立列 —— */
.category-cell,
.origin-cell,
.repo-cell,
.imported-cell,
.intensity-cell {
  white-space: nowrap;
}
.source-badge[data-source='builtin'] {
  background: var(--cf-neutral-badge-bg);
  color: var(--cf-text-secondary);
}
.source-badge[data-source='manual'] {
  background: var(--cf-neutral-badge-bg);
  color: var(--cf-text-secondary);
}
.source-badge[data-source='imported'] {
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
}
.imported-flag {
  background: var(--cf-success-bg);
  color: var(--cf-success);
}
.origin-repo {
  margin-left: var(--cf-space-1);
  font-family: var(--cf-font-mono);
  font-size: var(--cf-font-size-xs);
  color: var(--cf-text-secondary);
  display: inline-block;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: middle;
  cursor: help;
}
/* —— 筛选条（分类/来源/状态三组单选 chip） —— */
.filter-bar {
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-1);
}
.filter-group {
  display: flex;
  gap: var(--cf-space-1);
  align-items: center;
  flex-wrap: wrap;
}
.filter-group .chip {
  padding: 2px 10px;
  font-size: var(--cf-font-size-xs);
}
.filter-label {
  font-size: var(--cf-font-size-xs);
  color: var(--cf-text-tertiary);
  min-width: 28px;
}
/* —— 行内分类输入（操作列内联，仿删除确认形态） —— */
.category-input {
  width: 150px;
  height: var(--cf-control-h-sm);
  padding: 0 var(--cf-space-2);
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  font-size: var(--cf-font-size-sm);
  background: var(--cf-surface);
  color: var(--cf-text);
  box-sizing: border-box;
}
.category-input:focus {
  outline: none;
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 3px var(--cf-ring-accent-soft);
}
/* —— 引导强度 chip（名称列内联按钮） —— */
.intensity-chip {
  margin-left: var(--cf-space-1);
  padding: 1px 8px;
  border-radius: var(--cf-radius-pill);
  font-size: 11px;
  border: 1px solid var(--cf-border-strong);
  background: var(--cf-surface);
  color: var(--cf-text-secondary);
  cursor: pointer;
}
.intensity-chip.is-strict {
  background: var(--cf-accent-bg);
  border-color: var(--cf-accent);
  color: var(--cf-accent);
  font-weight: 600;
}
.intensity-chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* —— 部署面板内的引导设置区 —— */
.bootstrap-box {
  border-top: 1px dashed var(--cf-border);
  padding-top: var(--cf-space-2);
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
/* —— GitHub 导入面板 —— */
.import-table {
  margin-top: var(--cf-space-1);
}
.import-check-col {
  width: 32px;
  text-align: center;
}
.import-table tbody tr.is-blocked td {
  opacity: 0.55;
}
.import-table input[type='checkbox'] {
  accent-color: var(--cf-accent);
}
.overwrite-label {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
  font-size: var(--cf-font-size-sm);
  color: var(--cf-text-secondary);
  cursor: pointer;
}
.overwrite-label input {
  accent-color: var(--cf-accent);
}
.editor {
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
.editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.editor-head h3 {
  margin: 0;
  font-size: var(--cf-font-size-sm);
}
.editor textarea {
  font-size: var(--cf-font-size-xs);
  line-height: 18px;
  resize: vertical;
}
.editor .primary-btn {
  align-self: flex-start;
}
/* —— 编辑器头：模式 tab（编辑/预览） —— */
.head-tools {
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
}
.mode-tabs {
  display: flex;
  border: 1px solid var(--cf-border-strong);
  border-radius: var(--cf-radius-sm);
  overflow: hidden;
}
.tab {
  padding: var(--cf-space-1) var(--cf-space-2);
  border: none;
  background: var(--cf-surface);
  color: var(--cf-text-secondary);
  font-size: var(--cf-font-size-xs);
  cursor: pointer;
}
.tab.is-on {
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
  font-weight: 600;
}
/* —— 分页脚（仅多页时出现） —— */
.pagination {
  display: flex;
  gap: var(--cf-space-1);
  align-items: center;
  flex-wrap: wrap;
}
.pagination .chip {
  padding: 2px 9px;
  font-size: var(--cf-font-size-xs);
  min-width: 26px;
  text-align: center;
}
.pagination .hint {
  margin-left: var(--cf-space-2);
}
/* —— markdown 渲染排版（预览 tab 与查看抽屉共用） —— */
.md-body {
  font-size: var(--cf-font-size-sm);
  line-height: 1.7;
  color: var(--cf-text);
  overflow-wrap: break-word;
}
.md-body h1,
.md-body h2,
.md-body h3,
.md-body h4,
.md-body h5,
.md-body h6 {
  margin: var(--cf-space-3) 0 var(--cf-space-1);
  line-height: 1.4;
}
.md-body h1 {
  font-size: 18px;
}
.md-body h2 {
  font-size: 16px;
}
.md-body h3 {
  font-size: var(--cf-font-size-md);
}
.md-body h4,
.md-body h5,
.md-body h6 {
  font-size: var(--cf-font-size-sm);
}
.md-body p {
  margin: var(--cf-space-2) 0;
}
.md-body ul,
.md-body ol {
  margin: var(--cf-space-2) 0;
  padding-left: 20px;
}
.md-body li {
  margin: var(--cf-space-1) 0;
}
.md-body blockquote {
  margin: var(--cf-space-2) 0;
  padding: var(--cf-space-1) var(--cf-space-3);
  border-left: 3px solid var(--cf-border-strong);
  color: var(--cf-text-secondary);
  background: var(--cf-surface-muted);
  border-radius: 0 var(--cf-radius-sm) var(--cf-radius-sm) 0;
}
.md-body pre {
  margin: var(--cf-space-2) 0;
  padding: var(--cf-space-2) var(--cf-space-3);
  background: var(--cf-surface-muted);
  border: 1px solid var(--cf-border-soft);
  border-radius: var(--cf-radius-sm);
  overflow-x: auto;
}
.md-body pre code {
  font-family: var(--cf-font-mono);
  font-size: var(--cf-font-size-xs);
}
.md-body code {
  font-family: var(--cf-font-mono);
  font-size: var(--cf-font-size-xs);
  background: var(--cf-accent-bg);
  color: var(--cf-accent);
  padding: 1px 5px;
  border-radius: var(--cf-radius-sm);
}
.md-body pre code {
  background: none;
  color: var(--cf-text);
  padding: 0;
}
.md-body a {
  color: var(--cf-accent);
}
.md-body hr {
  border: none;
  border-top: 1px solid var(--cf-border);
  margin: var(--cf-space-3) 0;
}
/* —— 查看抽屉（对齐 DeployDrawer 的形态） —— */
.drawer-overlay {
  position: fixed;
  inset: 0;
  background: var(--cf-overlay);
  z-index: 40;
}
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 540px;
  max-width: 90vw;
  overflow-y: auto;
  background: var(--cf-surface);
  border-left: 1px solid var(--cf-border);
  box-shadow: var(--cf-shadow-lg);
  padding: var(--cf-space-4);
  display: flex;
  flex-direction: column;
  gap: var(--cf-space-2);
}
.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--cf-space-2);
}
.drawer-head h3 {
  margin: 0;
  font-size: 16px;
  display: flex;
  align-items: center;
  gap: var(--cf-space-2);
}
</style>

<style scoped>
.skills.cf-page { padding: var(--cf-gutter); gap: 16px; }
.skill-hosts { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px; }
.skill-host { color: var(--cf-accent); background: var(--cf-accent-bg); }
.skill-locations { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
.skill-locations label { display: grid; gap: 6px; min-width: 0; }
.skill-locations select { max-width: 100%; min-height: 36px; font: inherit; color: var(--cf-text); background: var(--cf-surface); border: 1px solid var(--cf-border-strong); border-radius: var(--cf-radius-sm); }
.skill-locations > code { color: var(--cf-text-secondary); }
.skill-table.import-table { display: block; max-width: 100%; overflow-x: auto; }
.skills .toolbar, .skills .filter-bar { padding: 9px 12px; background: var(--cf-surface); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); }
.skill-table .desc-cell { max-width: 380px; }
.skill-table .name-cell { max-width: 235px; white-space: normal; }
.skill-table .actions-cell { min-width: 108px; white-space: normal; }
.skill-table .actions-cell .row-btn { margin-block: 2px; }
.skill-table-scroll { min-width: 0; overflow-x: auto; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface); }
.skill-name-button { background: transparent; color: var(--cf-accent); border: 0; padding: 4px 0; font: inherit; font-weight: 650; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.skill-name-button:hover { text-decoration: underline; }
</style>
