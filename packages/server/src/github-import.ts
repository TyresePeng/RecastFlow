/**
 * @file GitHub 技能导入的网络编排层：discover（仓库 → 技能清单预览）与
 * import（重拉所选内容 → 回调落盘）。纯函数化——fetch 通过参数注入
 * （buildCentralServer opts.fetchFn，缺省 globalThis.fetch），测试离线跑。
 *
 * 通道：GitHub REST API（仓库元数据 + git tree recursive）+
 * raw.githubusercontent.com（SKILL.md 原文）。零 git 依赖；unauthenticated
 * API 限流 60 次/h（discover 固定消耗 2 次），token 经环境变量注入提额
 * （CAESARFLOW_GITHUB_TOKEN ?? GITHUB_TOKEN，路由层读取）。
 *
 * 容错纪律：单文件 raw 拉取失败不阻断整体（description 用技能名兜底）；
 * 仓库级错误（404/限流/网络）归一为带 HTTP 语义的 GitHubImportError。
 */
import { parseSkillMarkdown } from '@tyrese_guo_peng/recastflow-adapters'
import type { GitHubSource } from '@tyrese_guo_peng/recastflow-adapters'

export type GitHubImportErrorShape = { status: number; message: string }
export class GitHubImportError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'GitHubImportError'
  }
}

export type DiscoveredSkill = { name: string; path: string; description: string }
export type DiscoverResult = { ref: string; skills: DiscoveredSkill[]; warnings: string[] }

/** 单仓库发现上限：预览列表与 import 批量都以此封顶（常驻内存与限流预算）。 */
export const MAX_IMPORT_SKILLS = 60
/** raw 并发拉取数：压时间又不触发 CDN 侧异常。 */
const RAW_CONCURRENCY = 8
const REQUEST_TIMEOUT_MS = 10_000
const API_BASE = 'https://api.github.com'

export function githubTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.CAESARFLOW_GITHUB_TOKEN ?? env.GITHUB_TOKEN
  return token !== undefined && token.trim() !== '' ? token.trim() : undefined
}

function ghHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'caesarflow-skill-import',
  }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  return headers
}

/** 统一的 API GET + 错误归一（404/401/403/超时/非 JSON）。 */
async function ghFetchJson(fetchFn: typeof fetch, url: string, token: string | undefined): Promise<unknown> {
  let res: Response
  try {
    res = await fetchFn(url, { headers: ghHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (e: unknown) {
    throw new GitHubImportError(502, `GitHub request failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status === 404) throw new GitHubImportError(404, 'GitHub repo or ref not found (private repos need a GITHUB_TOKEN)')
  if (res.status === 401 || res.status === 403) {
    throw new GitHubImportError(429, 'GitHub refused the request (rate limited or token rejected) — retry later or set GITHUB_TOKEN')
  }
  if (!res.ok) throw new GitHubImportError(502, `unexpected GitHub response: HTTP ${res.status}`)
  try {
    return await res.json()
  } catch {
    throw new GitHubImportError(502, 'GitHub response is not valid JSON')
  }
}

/** raw 原文拉取：失败直接 throw（调用方决定单文件失败是否兜底）。 */
async function fetchRawText(fetchFn: typeof fetch, url: string, token: string | undefined): Promise<string> {
  let res: Response
  try {
    res = await fetchFn(url, { headers: ghHeaders(token), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (e: unknown) {
    throw new GitHubImportError(502, `raw fetch failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!res.ok) throw new GitHubImportError(502, `raw fetch failed: HTTP ${res.status}`)
  return res.text()
}

const RAW_TIMEOUT_MS = 8_000
/** raw 重试次数：该域在部分网络下间歇性超时（SNI 干扰），短重试显著提升成功率。 */
const RAW_RETRIES = 2

/**
 * SKILL.md 原文获取（网络韧性通道）：
 * 1. raw.githubusercontent.com 优先（不限流；失败重试 {@link RAW_RETRIES} 次）；
 * 2. 仍失败回退 contents API（`GET /repos/{o}/{r}/contents/{path}?ref=`，
 *    Accept: application/vnd.github.raw 直接回原文）——api.github.com 在
 *    raw 被干扰的网络下通常仍可达，代价是消耗限流预算（unauth 60/h）。
 * 两通道都失败抛最后一个错误；404 在回退通道确认后保持 404 语义。
 */
async function fetchSkillText(
  fetchFn: typeof fetch,
  owner: string,
  repo: string,
  ref: string,
  path: string,
  token: string | undefined,
): Promise<string> {
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`
  let lastError: GitHubImportError | undefined
  for (let attempt = 0; attempt < RAW_RETRIES; attempt++) {
    try {
      return await fetchRawText(fetchFn, rawUrl, token)
    } catch (e: unknown) {
      lastError = e instanceof GitHubImportError ? e : new GitHubImportError(502, String(e))
    }
  }
  const apiUrl = `${API_BASE}/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`
  let res: Response
  try {
    res = await fetchFn(apiUrl, {
      headers: { ...ghHeaders(token), accept: 'application/vnd.github.raw' },
      signal: AbortSignal.timeout(RAW_TIMEOUT_MS),
    })
  } catch {
    throw lastError ?? new GitHubImportError(502, 'skill fetch failed')
  }
  if (res.status === 403) throw new GitHubImportError(429, 'GitHub refused the request (rate limited or token rejected) — retry later or set GITHUB_TOKEN')
  if (!res.ok) throw new GitHubImportError(res.status === 404 ? 404 : 502, `skill fetch failed: HTTP ${res.status}`)
  return res.text()
}

/** 有界并发 map（保持输入顺序）。 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  const indices = items.map((_, index) => index)
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (let index = indices.shift(); index !== undefined; index = indices.shift()) {
      const item = items[index]
      if (item !== undefined) results[index] = await fn(item)
    }
  })
  await Promise.all(workers)
  return results
}

type TreeEntry = { path?: unknown; type?: unknown }

/**
 * 发现仓库内的技能：全树过滤 `SKILL.md`（目录名 = 技能名；仓库根单文件
 * SKILL.md → 技能名 = repo 名）→ 并发拉取原文解析 description。ref 缺省
 * 用仓库 default_branch。上限 {@link MAX_IMPORT_SKILLS}（超出省略 + warning）。
 */
export async function discoverGitHubSkills(options: {
  source: GitHubSource
  fetchFn: typeof fetch
  token?: string
}): Promise<DiscoverResult> {
  const { source, fetchFn, token } = options
  // ref 显式给出时零元数据调用（省 API 预算）；缺省才探测 default_branch
  let ref = source.ref
  if (ref === undefined) {
    const meta = (await ghFetchJson(fetchFn, `${API_BASE}/repos/${source.owner}/${source.repo}`, token)) as {
      default_branch?: unknown
    }
    ref = typeof meta.default_branch === 'string' && meta.default_branch !== '' ? meta.default_branch : 'main'
  }
  const tree = (await ghFetchJson(
    fetchFn,
    `${API_BASE}/repos/${source.owner}/${source.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    token,
  )) as { tree?: TreeEntry[]; truncated?: unknown }

  const warnings: string[] = []
  if (tree.truncated === true) {
    warnings.push('repo tree too large — GitHub returned a truncated listing; some skills may be missing')
  }
  const entries = (tree.tree ?? []).filter(
    (entry): entry is { path: string } =>
      entry.type === 'blob' && typeof entry.path === 'string'
      && (entry.path === 'SKILL.md' || entry.path.endsWith('/SKILL.md')),
  )
  const scoped = source.path !== undefined
    ? entries.filter((entry) => entry.path === `${source.path}/SKILL.md` || entry.path.startsWith(`${source.path}/`))
    : entries

  // path → 技能名（去重：同名目录树深层 SKILL.md 取最浅者）
  const seen = new Set<string>()
  const picked: Array<{ name: string; path: string }> = []
  let omitted = 0
  for (const entry of scoped) {
    const name = entry.path === 'SKILL.md' ? source.repo : entry.path.split('/').at(-2) ?? ''
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    if (picked.length >= MAX_IMPORT_SKILLS) {
      omitted += 1
      continue
    }
    picked.push({ name, path: entry.path })
  }
  if (omitted > 0) warnings.push(`${omitted} skills omitted (limit ${MAX_IMPORT_SKILLS} per repo)`)

  const skills = await mapLimit(picked, RAW_CONCURRENCY, async (skill): Promise<DiscoveredSkill> => {
    let description = skill.name
    try {
      const text = await fetchSkillText(fetchFn, source.owner, source.repo, ref, skill.path, token)
      description = parseSkillMarkdown(text, skill.name).description || skill.name
    } catch {
      // 单文件失败兜底为技能名——预览不全不阻断发现
    }
    return { name: skill.name, path: skill.path, description }
  })
  return { ref, skills, warnings }
}

export type ImportSkippedReason = 'builtin' | 'exists' | 'not-found' | 'fetch-failed'
export type ImportOutcome = {
  imported: string[]
  skipped: Array<{ name: string; reason: ImportSkippedReason }>
  warnings: string[]
  /** 实际生效的分支（URL 缺省时 = 仓库 default_branch）——来源追溯落盘用 */
  ref: string
}

/**
 * 导入所选技能：重新 discover 取 name→path 映射（上游两调用的 API 预算）
 * → 逐个拉原文 → 冲突判定 → {@link ImportOptions.writeSkill} 回调落盘。
 * 落盘语义（写文件 + untombstone + 启用 + 来源记录）留在路由层闭包——本
 * 模块不感知库状态；writeSkill 第三参透传仓库内 path（来源追溯用）。
 * 单技能失败只 skip 不阻断。
 */
export async function importGitHubSkills(options: {
  source: GitHubSource
  names: string[]
  overwrite: boolean
  fetchFn: typeof fetch
  token?: string
  writeSkill: (name: string, body: string, path: string) => void
  localNames: ReadonlySet<string>
  builtinNames: ReadonlySet<string>
}): Promise<ImportOutcome> {
  const { source, names, overwrite, fetchFn, token, writeSkill, localNames, builtinNames } = options
  const discovered = await discoverGitHubSkills({ source, fetchFn, token })
  const byName = new Map(discovered.skills.map((skill) => [skill.name, skill.path]))

  const imported: string[] = []
  const skipped: Array<{ name: string; reason: ImportSkippedReason }> = []
  for (const name of names) {
    const path = byName.get(name)
    if (path === undefined) {
      skipped.push({ name, reason: 'not-found' })
      continue
    }
    if (builtinNames.has(name)) {
      skipped.push({ name, reason: 'builtin' })
      continue
    }
    if (localNames.has(name) && !overwrite) {
      skipped.push({ name, reason: 'exists' })
      continue
    }
    try {
      const text = await fetchSkillText(fetchFn, source.owner, source.repo, discovered.ref, path, token)
      writeSkill(name, text, path)
      imported.push(name)
    } catch {
      skipped.push({ name, reason: 'fetch-failed' })
    }
  }
  return { imported, skipped, warnings: discovered.warnings, ref: discovered.ref }
}
