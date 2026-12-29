/**
 * @file server REST 的类型化 fetch 封装——web 各屏与 composable 的唯一
 * server 交互入口。
 *
 * 设计约定：
 * - 相对路径请求（/api/...）：生产形态由 fastify 同源托管 dist，dev 形态由
 *   vite proxy 转发到 127.0.0.1:4317——两种形态都无需配置 base URL。
 * - 错误归一：非 2xx 一律 throw {@link ApiError}（status + message +
 *   payload 透传），调用方只 catch 一种类型；message 依次取 body.error
 *   （字符串）→ body.error.message（嵌套对象）→ statusText 兜底。422 的
 *   判别载荷（invalid-dsl / invalid-targets / missing-templates）与 400 的
 *   confirm 提示都完整挂在 payload 上，UI 按需收窄渲染。
 * - 204 无响应体 → resolve undefined（仅 DELETE）。
 * - DTO 类型：能从 @recastflow/core 导入的（FileDiff/ValidationIssue/
 *   SessionRun 等）直接导入；server 裁剪层特有的形状（PlanDTO/
 *   SessionSummary/TemplateDTO）按 server.ts 的定义镜像声明——server 包
 *   内部类型未导出，避免 web 依赖 server 运行时。
 */
import type { CliId, CompiledFile, FileDiff, NodeState, Pipeline, SessionEvent, SessionRun, SessionStatus, Target, ValidationIssue } from '@recastflow/core'


/**
 * GET /api/pipelines 列表项：读侧不校验，valid:false 表示盘上文件解析失败
 * （此时 nodes/targets 键缺省——稀疏形态，键的存在即 valid 信号）。
 */
export type PipelineSummary = {
  file: string
  name: string
  /** DSL description（server 列表透传；缺省省键）。列表页搜索与卡片展示用。 */
  description?: string
  valid: boolean
  /** valid:true 时附带：节点数（列表卡片展示）。 */
  nodes?: number
  /** valid:true 时附带：编译目标列表（列表卡片标签展示）。 */
  targets?: Target[]
  error?: string
  manifestHash?: string
  projectId?: string
  managed?: ManagedTarget[]
}

type ManagedTarget = { target: Target; supported: boolean; error?: string }
export type ManifestDetail = { name: string; projectId: string; manifest: { manifestHash: string; pipeline: Pipeline };
  managed: ManagedTarget[] }
export type ManagedSummary = { id: string; createdAt: number; target: Target; status: string; pipeline: string; manifestHash: string }
export type ManagedRun = Omit<ManagedSummary, 'pipeline' | 'manifestHash'> & {
  manifest: ManifestDetail['manifest']; error?: string;
  tasks: { id: string; status: string; sessionId?: string; exitCode?: number }[]
}

export function startManagedRun(name: string, body: { manifestHash: string; target: Target; inputs: Record<string, string | string[]> }, projectId?: string) {
  return rawRequest('POST', projectPath(`/api/pipelines/${encodeURIComponent(name)}/runs`, projectId), body).then(expectData<ManagedRun>)
}
export function listManagedRuns(projectId?: string) {
  return rawRequest('GET', projectPath('/api/runs', projectId)).then(expectData<ManagedSummary[]>)
}
function runPath(id: string, suffix: string, projectId?: string) {
  return projectPath(`/api/runs/${encodeURIComponent(id)}${suffix}`, projectId)
}
export function getManagedRun(id: string, projectId?: string) {
  return rawRequest('GET', runPath(id, '', projectId)).then(expectData<ManagedRun>)
}
export function managedRunStream(id: string, projectId?: string) {
  return runPath(id, '/stream', projectId)
}
export function actOnManagedRun(id: string, action: 'cancel' | 'approval' | 'retry', projectId?: string, decision?: { approved: boolean; taskId: string }) {
  return rawRequest('POST', runPath(id, `/${action}`, projectId),
    action === 'approval' ? decision : action === 'retry' ? { confirm: true } : {}).then(expectData<ManagedRun>)
}

export function getPipelineManifest(name: string, projectId?: string): Promise<ManifestDetail> {
  return rawRequest('GET', projectPath(`/api/pipelines/${encodeURIComponent(name)}`, projectId)).then(expectData<ManifestDetail>)
}
export function getPipelineSourceCount(projectId?: string) {
  return rawRequest('GET', projectPath('/api/pipeline-sources', projectId)).then(expectData<{ count: number }>)
}

/** pipeline 请求的项目上下文；缺省保持旧的“激活项目”语义。 */
export type PipelineRequestOptions = { projectId?: string }

/** Active project fallback for catalog, deployment, and managed run requests. */
let pipelineProjectContext: string | undefined

export function setPipelineProjectContext(projectId?: string): void {
  pipelineProjectContext = projectId
}

function projectPath(path: string, projectId?: string): string {
  const resolved = projectId ?? pipelineProjectContext
  return resolved === undefined ? path : `${path}?projectId=${encodeURIComponent(resolved)}`
}

/** 模板条目：canvas 左侧面板/新建流程只消费 name + description。 */
export type TemplateEntry = { name: string; description?: string }

/** GET /api/templates：三张内置模板表（pipelines/agents/skills）。 */
export type Templates = {
  pipelines: TemplateEntry[]
  agents: TemplateEntry[]
  skills: TemplateEntry[]
}

/**
 * diff 响应的单 target 计划（server.ts PlanDTO 的镜像）：剥离了 write 子集，
 * files（编译产物全文）与 diffs（逐文件 before/after）供预览 UI 直接渲染。
 */
export type PlanDTO = {
  target: Target
  files: CompiledFile[]
  diffs: FileDiff[]
  counts: { create: number; modify: number; unchanged: number }
}

/** POST diff 成功载荷：plans + loader warnings（孤儿节点等非阻断问题）。 */
export type DiffResult = { plans: PlanDTO[]; warnings: ValidationIssue[]; fingerprint: string }

/**
 * diff/deploy 的 422 判别载荷（server 原样透传 planDeploy 的失败分支），
 * UI 以 status 收窄渲染（missing-templates 带 issues 明细）。
 */
export type DeployBlockPayload =
  | { status: 'invalid-dsl'; error: string }
  | { status: 'invalid-targets'; error: string }
  | { status: 'missing-templates'; issues: { node: string; template: string }[] }

/** deploy 单 target 写入结果。 */
export type DeployWriteResult = { target: Target; written: number; backupDir: string | null }

/** POST deploy 成功载荷：unchanged 仅在全无变更时为 true（results 为空）。 */
export type DeployRunResult = {
  results: DeployWriteResult[]
  warnings: ValidationIssue[]
  unchanged?: true
}

/** GET /api/skills 列表项：来源（本地/内置）+ 解析出的 description（server 三级回退保证非空）。 */
export type SkillOrigin = {
  owner: string
  repo: string
  ref: string
  path: string
  /** ISO 时间戳——导入落盘时刻（server 生成） */
  importedAt: string
}

/** GET /api/skills 列表项：来源（本地/内置）+ 解析出的 description（server 三级回退保证非空）。
 * category/origin 仅在已标注时携带（旧 server / 未标注的技能键缺省——optional 保旧契约）。 */
export type SkillSummary = {
  name: string
  source: 'local' | 'builtin'
  description: string
  enabled?: boolean
  /** 正文预览（去 frontmatter、压平空白、截断 ~100 字）——表格「内容」列与搜索命中用 */
  preview?: string
  deployment?: { target: Target; artifact: string; injection: string }[]
  /** 自由分类词（server 侧 library.skills-meta.json；未标注省键 → UI 归「未分类」桶） */
  category?: string
  /** GitHub 导入出处（导入时落盘；手动创建/删除时清除——「手动/导入」筛选判别依据） */
  origin?: SkillOrigin
}

/** GET /api/skills/:name：SKILL.md 原文（本地）或内置表正文（编辑器原文回填）。 */
export type SkillDetail = { name: string; source: 'local' | 'builtin'; body: string }

export type InstalledSkill = { name: string; description: string; preview?: string; category?: string; installations: {
  target: Target; scope: 'user' | 'project'; path: string; project?: string; compatibility?: true
}[] }

export function listInstalledSkills(): Promise<InstalledSkill[]> {
  return rawRequest('GET', '/api/installed-skills').then(expectData<InstalledSkill[]>)
}

export function getPipelineTemplate(name: string): Promise<Pipeline> {
  return rawRequest('GET', `/api/pipeline-templates/${encodeURIComponent(name)}`).then(expectData<Pipeline>)
}

export function applyPipelineTemplate(name: string, projectId: string): Promise<{ name: string; projectId: string }> {
  return rawRequest('POST', projectPath(`/api/pipeline-templates/${encodeURIComponent(name)}/apply`, projectId),
    { confirm: true }).then(expectData<{ name: string; projectId: string }>)
}

export function getInstalledSkill(name: string, path: string): Promise<{ path: string; body: string }> {
  return rawRequest('GET', `/api/installed-skills/detail?${new URLSearchParams({ name, path })}`)
    .then(expectData<{ path: string; body: string }>)
}

export function updateInstalledSkillCategory(name: string, category: string | null): Promise<{ ok: true; name: string; category: string | null }> {
  return rawRequest('PATCH', `/api/installed-skills/category?${new URLSearchParams({ name })}`, { category })
    .then(expectData<{ ok: true; name: string; category: string | null }>)
}

/**
 * POST /api/skills/deploy 成功载荷：results 形状与 pipelines deploy 一致；
 * warnings 仅 planned 分支携带（技能部署无 DSL loader，恒为空数组——键
 * optional 让 unchanged 分支的稀疏形状合法）；unchanged 仅全无变更时 true；
 * removed 携带被禁用技能的产物回收情况（部署即收敛——disabled 不参与编译
 * 但已落盘的产物会被移除），仅实际发生了回收的 target 才出现在数组里。
 */
export type SkillsDeployRunResult = {
  results: DeployWriteResult[]
  warnings?: ValidationIssue[]
  unchanged?: true
  removed?: Array<{ target: string; skills: string[] }>
}

/**
 * 会话列表 DTO（central-server SessionSummary 的镜像）：剔除 events 大数组。
 * 全局观察模式下附带 projectId/projectName（单项目旧 server 无这两个键——
 * optional 保旧契约）；列表 UI 以 projectName 区分来源项目。status/lastEventAt
 * 同为 central 模式附加（单项目旧 server 无）——列表 UI 优先用 server 派生的
 * 终态，缺位时回退节点状态近似。
 */
export type SessionSummary = {
  id: string
  parentId?: string
  pipeline: string
  cli: CliId | null
  startedAt: number | null
  nodeStates: Record<string, NodeState>
  projectId?: string
  projectName?: string
  projectRoot?: string
  status?: SessionStatus
  lastEventAt?: number | null
}

/** GET /api/sessions/:id/events 分页帧：事件切片 + 下一游标（null = 尾页）。 */
export type SessionEventsPage = {
  events: SessionEvent[]
  nextCursor: string | null
}

/**
 * GET /api/projects 列表项：id = 目录名（注册表恒为纯目录名），valid =
 * 根下含 pipelines/ 目录（可注册但无效的根，切换器据此加标记）。server
 * 保证主根恒在首位、其余按 id 序；无多根时只返回主根本身。
 */
export type ProjectSummary = { id: string; path: string; valid: boolean; name?: string; root?: string; templateWritable?: boolean }

/**
 * 归一化的 API 错误：所有非 2xx 响应都抛本类型。payload 是服务端响应体的
 * 原样 JSON（判别载荷/confirm 提示透传给 UI）；非 JSON 响应体时 payload
 * 为 undefined。
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** 内部原始响应：status 判定 + 已解析的 JSON（解析失败/空体为 undefined）。 */
type RawResponse = { status: number; statusText: string; parsed: unknown }

/** 从响应体提取错误 message：body.error 字符串 → body.error.message → statusText 兜底。 */
function errorMessage(res: Omit<RawResponse, 'parsed'>, parsed: unknown): string {
  const err = typeof parsed === 'object' && parsed !== null ? (parsed as { error?: unknown }).error : undefined
  if (typeof err === 'string') return err
  if (typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message
  }
  return res.statusText !== '' ? res.statusText : `HTTP ${res.status}`
}

/** 发起请求并解析 JSON：空体/非 JSON → parsed 为 undefined（不抛解析错误）。 */
async function rawRequest(method: string, path: string, body?: unknown): Promise<RawResponse> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
  } catch {
    // fetch 网络层失败（断网 / server 未起）：fetch 抛原生 TypeError——归一为
    // status 0 的 ApiError，调用方只需 catch 一种类型即可区分网络态
    throw new ApiError(0, 'network error')
  }
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : (JSON.parse(text) as unknown)
  } catch {
    parsed = undefined
  }
  return { status: res.status, statusText: res.statusText, parsed }
}

/** 非 2xx → ApiError（payload 挂响应体 JSON）；2xx → 返回解析结果。 */
function expectData<T>(res: RawResponse): T {
  if (res.status >= 400) {
    throw new ApiError(
      res.status,
      errorMessage(res, res.parsed),
      typeof res.parsed === 'object' && res.parsed !== null ? res.parsed : undefined,
    )
  }
  return res.parsed as T
}

/** 同 expectData 但丢弃成功响应体（204 无体；失败路径照常抛 ApiError）。 */
function expectNoContent(res: RawResponse): void {
  expectData<unknown>(res)
}

/** Project catalog, including diagnostics for invalid manifests. */
export function listPipelines(options: PipelineRequestOptions = {}): Promise<PipelineSummary[]> {
  return rawRequest('GET', projectPath('/api/pipelines', options.projectId)).then((r) => expectData<PipelineSummary[]>(r))
}

/** 部署预览（只读）：targets 走请求体（缺省 = 全部 pipeline.targets）。 */
export function diffPipeline(name: string, targets?: string[], options: PipelineRequestOptions = {}): Promise<DiffResult> {
  return rawRequest(
    'POST',
    projectPath(`/api/pipelines/${encodeURIComponent(name)}/diff`, options.projectId),
    targets === undefined ? undefined : { targets },
  ).then((r) => expectData<DiffResult>(r))
}

/** 部署执行（写盘）：confirm 必须 true（server 400 拒绝），targets/projectId 可选。 */
export function deployPipeline(
  name: string,
  opts: { confirm: boolean; targets?: string[]; projectId?: string; fingerprint?: string },
): Promise<DeployRunResult> {
  const body = { confirm: opts.confirm, targets: opts.targets, fingerprint: opts.fingerprint }
  return rawRequest('POST', projectPath(`/api/pipelines/${encodeURIComponent(name)}/deploy`, opts.projectId), body).then((r) =>
    expectData<DeployRunResult>(r),
  )
}

/** 会话列表（startedAt 降序 summary，不含 events；全局模式聚合全部项目）。 */
export function listSessions(): Promise<SessionSummary[]> {
  return rawRequest('GET', '/api/sessions').then((r) => expectData<SessionSummary[]>(r))
}

export type SkillUsage = {
  daily: Record<string, number>
  skills: Array<{ name: string; calls: number; confirmedLoads: number; daily: Record<string, number>; sessions: Array<{ id: string; projectId: string; projectName: string; calls: number }> }>
}

export function getSkillUsage(filters: { days: string; projectId: string; cli: string }, signal?: AbortSignal): Promise<SkillUsage> {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== ''))
  return fetch(`/api/skill-usage?${query}`, { signal }).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json() as SkillUsage
  })
}

export function getTokenUsage(filters: { days?: string; from?: string; to?: string; projectId: string; cli: string; model: string }, signal?: AbortSignal): Promise<import('@recastflow/core').TokenUsageReport> {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => Boolean(value)))
  return fetch(`/api/token-usage?${query}`, { signal }).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json() as import('@recastflow/core').TokenUsageReport
  })
}

/**
 * 会话事件游标分页：cursor 起始下标、limit 单页上限（server 1..200）。
 * 服务于时间线增量加载——全量 getSession 保留兼容，长会话走本接口。
 */
export function listSessionEvents(id: string, cursor = 0, limit = 50): Promise<SessionEventsPage> {
  return rawRequest('GET', `/api/sessions/${encodeURIComponent(id)}/events?cursor=${cursor}&limit=${limit}`).then((r) =>
    expectData<SessionEventsPage>(r),
  )
}

/** GET /api/health：连接状态探针（App 壳侧栏实时指示灯用）。 */
type Health = { ok: true; pid: number; version: string; scope?: 'global'; projectId?: string }
export function getHealth(): Promise<Health> {
  return rawRequest('GET', '/api/health').then((r) => expectData<Health>(r))
}

/** 单 CLI 的只读能力元数据（GET /api/capabilities 条目：target + registry 透传）。 */
export type CliCapabilities = {
  target: string
  displayName: string
  nodeTypes: string[]
  edgeConditions: string[]
  observe: boolean
}

/** GET /api/capabilities：adapters 注册表能力快照，前端收敛 CLI 硬编码值域。 */
export function getCapabilities(): Promise<CliCapabilities[]> {
  return rawRequest('GET', '/api/capabilities').then((r) => expectData<CliCapabilities[]>(r))
}

/** 单会话完整状态（含 events 时间线）；未知 id → ApiError 404。 */
export function getSession(id: string): Promise<SessionRun> {
  return rawRequest('GET', `/api/sessions/${encodeURIComponent(id)}`).then((r) => expectData<SessionRun>(r))
}

/** 内置模板目录：三张表（pipelines/agents/skills）。 */
export function getTemplates(): Promise<Templates> {
  return rawRequest('GET', '/api/templates').then((r) => expectData<Templates>(r))
}

/** 项目列表（主根恒首位；多项目激活制的发现入口）。 */
export function listProjects(): Promise<ProjectSummary[]> {
  return rawRequest('GET', '/api/projects').then((r) => expectData<ProjectSummary[]>(r))
}

/**
 * 切换激活根：激活状态是 server 全局的（幂等短路；并发切换由 server 排队
 * 串行化）。成功 200 → resolve undefined；未知 id → ApiError 404，非法 id
 * → ApiError 400。成功后调用方须重载当前屏数据（App 以 epoch remount 实现）。
 */
export function activateProject(id: string): Promise<void> {
  return rawRequest('POST', `/api/projects/${encodeURIComponent(id)}/activate`).then(expectNoContent)
}

// —— 技能库（Plan 6 Task 7）：CRUD + 独立部署，全部作用于激活根 ——

/** 技能列表（内置 + 本地，同名本地覆盖内置；按 name 序）。 */
export function listSkills(): Promise<SkillSummary[]> {
  return rawRequest('GET', '/api/skills').then((r) => expectData<SkillSummary[]>(r))
}

/** 单个技能原文（本地 SKILL.md 全文含 frontmatter / 内置表正文）；皆无 → ApiError 404。 */
export function getSkill(name: string): Promise<SkillDetail> {
  return rawRequest('GET', `/api/skills/${encodeURIComponent(name)}`).then((r) => expectData<SkillDetail>(r))
}

/** 创建本地技能（内置同名遮蔽 / 已存在 → ApiError 409）。 */
export function createSkill(name: string, body: string): Promise<{ file: string; name: string }> {
  return rawRequest('POST', '/api/skills', { name, body }).then((r) =>
    expectData<{ file: string; name: string }>(r),
  )
}

/** 保存本地技能正文（内置只读 → ApiError 400）。 */
export function updateSkill(name: string, body: string): Promise<{ ok: true }> {
  return rawRequest('PUT', `/api/skills/${encodeURIComponent(name)}`, { body }).then((r) =>
    expectData<{ ok: true }>(r),
  )
}

/** 删除本地技能（整目录）；成功 204 → undefined。 */
export function deleteSkill(name: string): Promise<void> {
  return rawRequest('DELETE', `/api/skills/${encodeURIComponent(name)}`).then(expectNoContent)
}

/** 启用/禁用技能（内置也可切——仅状态位；禁用的技能部署时跳过并回收产物）。 */
export function updateSkillEnabled(name: string, enabled: boolean): Promise<{ ok: true; name: string; enabled: boolean }> {
  return rawRequest('PATCH', `/api/skills/${encodeURIComponent(name)}`, { enabled }).then((r) =>
    expectData<{ ok: true; name: string; enabled: boolean }>(r),
  )
}

/**
 * 部署所选技能（省略 skills = 全部本地技能）到 targets（缺省 = 全部已知 CLI，server 侧与 cli observe
 * 缺省语义一致）。技能部署无 confirm 门槛——纯增量产物 + 覆盖自动备份可
 * 回滚（理由见 server.ts 端点注释）。
 */
export function deploySkills(targets?: Target[], skills?: string[]): Promise<SkillsDeployRunResult> {
  return rawRequest('POST', '/api/skills/deploy', targets === undefined && skills === undefined ? undefined : { targets, skills }).then((r) =>
    expectData<SkillsDeployRunResult>(r),
  )
}

/**
 * 部署单个技能（targets 缺省 = 全部）。与整库部署同响应形状（无 removed
 * ——单技能部署不做产物回收）；禁用技能 server 400 拒绝。
 */
export function deployOneSkill(name: string, targets?: Target[]): Promise<SkillsDeployRunResult> {
  return rawRequest('POST', `/api/skills/${encodeURIComponent(name)}/deploy`, targets === undefined ? undefined : { targets }).then((r) =>
    expectData<SkillsDeployRunResult>(r),
  )
}

// —— 技能自动引导（强度分级）：全局默认档 + 技能级覆盖 ——

/** GET /api/bootstrap：全局默认档（off = 一键关闭注入）。 */
export function getBootstrapSettings(): Promise<{ default: 'off' | 'normal' | 'strict' }> {
  return rawRequest('GET', '/api/bootstrap').then((r) =>
    expectData<{ default: 'off' | 'normal' | 'strict' }>(r),
  )
}

/** PATCH /api/bootstrap：设置全局默认档（server 侧同步重写 AGENTS.md 托管段）。 */
export function updateBootstrapDefault(defaultIntensity: 'off' | 'normal' | 'strict'): Promise<{ ok: true; default: 'off' | 'normal' | 'strict' }> {
  return rawRequest('PATCH', '/api/bootstrap', { default: defaultIntensity }).then((r) =>
    expectData<{ ok: true; default: 'off' | 'normal' | 'strict' }>(r),
  )
}

/**
 * PATCH /api/skills/:name 的 category 变体（同一端点）：category 非 null
 * 即设置（trim 后 ≤32 字符，server 校验），null 清除。内置技能也可打标
 * （仅元数据位）。旧 server 无该语义 → ApiError（400/404）由调用方透出。
 */
export function updateSkillCategory(name: string, category: string | null): Promise<{ ok: true; name: string; category: string | null }> {
  return rawRequest('PATCH', `/api/skills/${encodeURIComponent(name)}`, { category }).then((r) =>
    expectData<{ ok: true; name: string; category: string | null }>(r),
  )
}

// —— GitHub 技能导入：discover（预览勾选）→ import（落盘）——

/** discover 结果行：conflict/valid 由 server 标注（UI 据此禁选/徽标）。 */
export type GitHubImportSkill = {
  name: string
  path: string
  description: string
  /** 'builtin'=与内置同名禁选；'local'=本地同名需覆盖开关；null=无冲突 */
  conflict?: 'builtin' | 'local' | null
  /** false = 名字不满足 ID_PATTERN（禁选） */
  valid?: boolean
}

export type GitHubDiscoverResult = {
  repo: { owner: string; repo: string; ref?: string; path?: string }
  /** 实际生效的分支（URL 缺省时 = 仓库 default_branch，server 解析回传） */
  ref: string
  skills: GitHubImportSkill[]
  warnings: string[]
}

export type GitHubImportResult = {
  imported: string[]
  skipped: Array<{ name: string; reason: 'builtin' | 'exists' | 'not-found' | 'fetch-failed' }>
  warnings?: string[]
}

export type GitHubImportBody = { repo: string; ref?: string; path?: string; skills: string[]; overwrite?: boolean }

/** 发现仓库内技能（预览不落盘；404/429/502 经 ApiError 透传 server 消息）。 */
export function discoverGitHubSkills(body: { repo: string; ref?: string; path?: string }): Promise<GitHubDiscoverResult> {
  return rawRequest('POST', '/api/skills/import/discover', body).then((r) => expectData<GitHubDiscoverResult>(r))
}

/** 导入所选技能（落盘 + 重建即启用；单技能失败 skip 不阻断）。 */
export function importGitHubSkills(body: GitHubImportBody): Promise<GitHubImportResult> {
  return rawRequest('POST', '/api/skills/import', body).then((r) => expectData<GitHubImportResult>(r))
}
