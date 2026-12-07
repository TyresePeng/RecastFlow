/** dataRoot 集中模式：项目显式寻址，所有项目的会话始终同时聚合。 */
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify'
import fastifyStatic from '@fastify/static'
import { summarizeSkillUsage } from './skill-usage.js'
import { readClaudeOtlp, summarizeTokenUsage, usageRange } from './token-usage.js'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  deriveSessionStatus,
  ID_PATTERN,
  loadPipeline,
  sessionLastEventAt,
} from '@tyrese_guo_peng/recastflow-core'
import type {
  CliId,
  CompiledFile,
  FileDiff,
  NodeState,
  Pipeline,
  SessionStatus,
  Target,
  ValidationIssue,
} from '@tyrese_guo_peng/recastflow-core'
import {
  ADAPTERS,
  BUILTIN_AGENT_TEMPLATES,
  BUILTIN_PIPELINES,
  BUILTIN_SKILLS,
  executePlans,
  listLocalSkills,
  LOCAL_SKILLS_DIR,
  parseGitHubSource,
  parseSkillMarkdown,
  planDeploy,
  planSkillsDeploy,
  readBootstrapState,
  skillArtifactPath,
  syncOpencodeBootstrap,
  toUserScope,
  writeBootstrapState,
} from '@tyrese_guo_peng/recastflow-adapters'
import type { DeployPlan, GitHubSource } from '@tyrese_guo_peng/recastflow-adapters'
import {
  discoverGitHubSkills,
  githubTokenFromEnv,
  GitHubImportError,
  importGitHubSkills,
  MAX_IMPORT_SKILLS,
} from './github-import.js'
import { stringify } from 'yaml'
import { CentralProjectRegistry, type CentralProject, type ProjectSession } from './central.js'
import { SERVER_VERSION } from './version.js'
import { validateSkillDeploySelection } from './skill-deploy-selection.js'
import { deploymentFingerprint } from './deployment-preview.js'
import { streamSession } from './session-stream.js'

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly payload?: unknown) {
    super(message)
  }
}

type RequestWithProject = {
  query: unknown
  body: unknown
}

type SessionSummary = {
  parentId?: string
  id: string
  projectId: string
  projectName: string
  projectRoot: string
  pipeline: string
  cli: CliId | null
  startedAt: number | null
  nodeStates: Record<string, NodeState>
  status: SessionStatus
  lastEventAt: number | null
}

type PlanDTO = {
  target: Target
  files: CompiledFile[]
  diffs: FileDiff[]
  counts: DeployPlan['counts']
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/
const PROJECT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const BUILTIN_TEMPLATES = {
  pipelines: Object.entries(BUILTIN_PIPELINES).map(([name, pipeline]) => ({
    name,
    ...(pipeline.description === undefined ? {} : { description: pipeline.description }),
  })),
  agents: Object.entries(BUILTIN_AGENT_TEMPLATES).map(([name, template]) => ({
    name,
    ...(template.description === undefined ? {} : { description: template.description }),
  })),
  skills: Object.entries(BUILTIN_SKILLS).map(([name, template]) => ({
    name,
    ...(template.description === undefined ? {} : { description: template.description }),
  })),
}

function errorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const code = (error as { statusCode?: unknown }).statusCode
    if (typeof code === 'number' && code >= 400) return code
  }
  return 500
}

function guardName(name: string): void {
  if (!ID_PATTERN.test(name)) throw new HttpError(400, 'invalid pipeline name')
}

function guardSkillName(name: string): void {
  if (!ID_PATTERN.test(name)) throw new HttpError(400, 'invalid skill name')
}

function guardSessionId(id: string): void {
  if (!SESSION_ID_PATTERN.test(id)) throw new HttpError(400, 'invalid session id')
}

function guardProjectId(id: string): void {
  if (!PROJECT_ID_PATTERN.test(id)) throw new HttpError(400, 'invalid project id')
}

function projectIdField(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('projectId' in value)) return undefined
  return (value as { projectId?: unknown }).projectId
}

/** query 与 body 均可传 projectId；同时传递时必须一致，避免读写目标歧义。 */
function requestedProjectId(req: RequestWithProject): string | undefined {
  const fromQuery = projectIdField(req.query)
  const fromBody = projectIdField(req.body)
  for (const value of [fromQuery, fromBody]) {
    if (value !== undefined && typeof value !== 'string') throw new HttpError(400, 'projectId must be a string')
  }
  if (fromQuery !== undefined && fromBody !== undefined && fromQuery !== fromBody) {
    throw new HttpError(400, 'query and body projectId must match')
  }
  const id = (fromQuery ?? fromBody) as string | undefined
  if (id !== undefined) guardProjectId(id)
  return id
}

function revisionOf(yaml: string): string {
  return createHash('sha256').update(yaml).digest('hex')
}

function parseTargets(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((target: unknown) => typeof target === 'string')) {
    throw new HttpError(400, 'targets must be an array of strings')
  }
  return raw as string[]
}

function toPlanDTO(plan: DeployPlan): PlanDTO {
  return { target: plan.target, files: plan.files, diffs: plan.diffs, counts: plan.counts }
}

/** 列表内容预览：压平空白后截断（表格「内容」列与搜索命中都用它）。 */
function skillPreview(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat
}

function toSessionSummary(match: ProjectSession): SessionSummary {
  const { project, run } = match
  return {
    id: run.id,
    ...(run.parentId === undefined ? {} : { parentId: run.parentId }),
    projectId: project.id,
    projectName: project.name,
    projectRoot: project.root,
    pipeline: run.pipeline,
    cli: run.cli,
    startedAt: run.startedAt,
    nodeStates: run.nodeStates,
    status: deriveSessionStatus(run),
    lastEventAt: sessionLastEventAt(run),
  }
}

function skeletonYaml(name: string): string {
  return [
    'apiVersion: caesarflow/v1',
    `name: ${name}`,
    'targets: [claude-code]',
    'nodes:',
    '  - id: start',
    '    type: command',
    "    command: echo 'replace me'",
    'edges: []',
  ].join('\n') + '\n'
}

function startSse(reply: FastifyReply): import('node:http').ServerResponse {
  reply.hijack()
  const raw = reply.raw
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  raw.on('error', () => {})
  return raw
}

/**
 * dataRoot 集中模式：项目显式寻址，所有项目的会话始终同时聚合。
 *
 * 流水线 / 技能库是**用户级资产**（Plan 6 全局库决策）：库本体存放在
 * dataRoot（`<dataRoot>/pipelines/`、`<dataRoot>/skills/`），与项目解耦——
 * 相关路由不再依赖 projectId/激活态，零项目也完全可用。deploy 则把库内容
 * 分发到**用户级 CLI 目录**（deployRoot，默认 HOME）：agent/command/skill
 * 对所有项目生效；观察器产物（claude settings/hooks、opencode 插件）在
 * 用户级被 userScopePath 剔除——它们由 `bind --global` 托管，部署不得触碰。
 */
/**
 * @param opts.fetchFn GitHub 导入通道的 fetch 注入点（缺省 globalThis.fetch
 * ——生产直连 api.github.com/raw；测试注入 mock 离线跑）。
 */
export function buildCentralServer(opts: { dataRoot: string; webDist?: string; deployRoot?: string; fetchFn?: typeof fetch }): FastifyInstance {
  const app = Fastify({ logger: false })
  const registry = new CentralProjectRegistry(opts.dataRoot)
  // 全局库：流水线 yaml 与技能正文都直接存放在 dataRoot 下（与 recorder 的
  // projects/ 会话存储同根互不干扰）；deployRoot 是用户级 CLI 目录的根。
  const libraryRoot = opts.dataRoot
  const deployRoot = opts.deployRoot ?? homedir()
  const fetchImpl = opts.fetchFn ?? globalThis.fetch
  const sseClients = new Set<import('node:http').ServerResponse>()

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof HttpError) {
      reply.code(error.statusCode).send(error.payload !== undefined ? error.payload : { error: error.message })
      return
    }
    reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : String(error) })
  })

  const webDist = opts.webDist !== undefined && existsSync(opts.webDist) ? opts.webDist : undefined
  if (webDist !== undefined) app.register(fastifyStatic, { root: webDist })
  app.setNotFoundHandler((req, reply) => {
    const page = req.method === 'GET' && !req.url.startsWith('/api')
    if (webDist !== undefined && page) return reply.sendFile('index.html')
    if (page) return reply.code(404).send({ error: 'web ui not built' })
    return reply.code(404).send({ error: 'not found' })
  })

  app.addHook('preClose', async () => {
    for (const client of sseClients) {
      client.end()
      const socket = client.socket
      if (socket && !socket.destroyed && !socket.writableEnded) socket.end()
    }
  })
  app.addHook('onClose', async () => registry.close())

  function requireProject(projectId: string): CentralProject {
    guardProjectId(projectId)
    const project = registry.get(projectId)
    if (project === undefined) throw new HttpError(404, 'project not found')
    return project
  }

  function requireSession(req: RequestWithProject & { params: { id: string } }): ProjectSession {
    guardSessionId(req.params.id)
    const projectId = requestedProjectId(req)
    if (projectId !== undefined) {
      const project = requireProject(projectId)
      const run = registry.getSession(project.id, req.params.id)
      if (run === undefined) throw new HttpError(404, 'session not found')
      return { project, run }
    }
    const matches = registry.findSessions(req.params.id)
    if (matches.length === 0) throw new HttpError(404, 'session not found')
    if (matches.length > 1) throw new HttpError(400, 'projectId is required for an ambiguous session id')
    return matches[0]
  }

  /**
   * 项目本地 → 全局库的幂等导入：已升级到全局库后，项目里历史上创建的
   * pipelines/skills 若库中缺位则复制进来（文件名缺位才复制，库内容恒
   * 优先——用户在库里改过的不被项目旧副本回冲）。在库列表路由上调用，
   * 项目经 watcher 迟到出现时无需重启即可收敛。
   *
   * 墓碑（tombstones）：库中显式删除的条目记录在
   * `<dataRoot>/library.tombstones.json`，导入跳过——否则每次列表请求都会
   * 把刚删掉的技能/流水线从项目旧副本里"复活"回来，删除形同虚设。墓碑在
   * 同名条目经 POST 重建时撤销（用户明确要回了它）。
   */
  const tombstoneFile = join(opts.dataRoot, 'library.tombstones.json')

  function readTombstones(): Set<string> {
    try {
      const raw = JSON.parse(readFileSync(tombstoneFile, 'utf8')) as unknown
      if (!Array.isArray(raw)) return new Set()
      return new Set(raw.filter((value): value is string => typeof value === 'string'))
    } catch {
      return new Set()
    }
  }

  function writeTombstones(names: Set<string>): void {
    const sorted = [...names].sort()
    if (sorted.length === 0) {
      try { rmSync(tombstoneFile, { force: true }) } catch {}
      return
    }
    mkdirSync(opts.dataRoot, { recursive: true })
    writeFileSync(tombstoneFile, JSON.stringify(sorted, null, 2) + '\n', 'utf8')
  }

  function tombstone(name: string): void {
    const names = readTombstones()
    names.add(name)
    writeTombstones(names)
  }

  function untombstone(name: string): void {
    const names = readTombstones()
    if (!names.delete(name)) return
    writeTombstones(names)
  }

  /**
   * 技能级启用/禁用状态（web 技能库的开关）：`<dataRoot>/library.disabled.json`
   * 记录被禁用的技能名——缺省即启用（文件缺失/损坏按全启用兜底，与墓碑同
   * 纪律）。禁用语义：
   * - 部署编译跳过禁用的本地技能（planSkillsDeploy 的 disabled 名单）；
   * - 部署时**回收**禁用技能已落盘的产物（部署即收敛：禁用后点部署，
   *   CLI 里该技能随之消失；重新启用再部署则恢复）；
   * - 对内置技能仅是状态位（内置技能不落盘，禁用无部署副作用，列表/筛选
   *   语义上仍然可见）。
   */
  const disabledFile = join(opts.dataRoot, 'library.disabled.json')

  function readDisabled(): Set<string> {
    try {
      const raw = JSON.parse(readFileSync(disabledFile, 'utf8')) as unknown
      if (!Array.isArray(raw)) return new Set()
      return new Set(raw.filter((value): value is string => typeof value === 'string'))
    } catch {
      return new Set()
    }
  }

  function writeDisabled(names: Set<string>): void {
    const sorted = [...names].sort()
    if (sorted.length === 0) {
      try { rmSync(disabledFile, { force: true }) } catch {}
      return
    }
    mkdirSync(opts.dataRoot, { recursive: true })
    writeFileSync(disabledFile, JSON.stringify(sorted, null, 2) + '\n', 'utf8')
  }

  function setSkillEnabled(name: string, enabled: boolean): void {
    const names = readDisabled()
    if (enabled) {
      if (!names.delete(name)) return
    } else {
      if (names.has(name)) return
      names.add(name)
    }
    writeDisabled(names)
  }

  /**
   * 技能元数据（分类 + 来源追溯）：`<dataRoot>/library.skills-meta.json`。
   * categories：name → 自由分类词（≤32 字符，UI 动态聚合筛选 chip，存量
   * 未标记的归「未分类」桶）；origins：name → GitHub 导入出处——import
   * 落盘时记录（owner/repo/ref/path + importedAt），手动创建（POST）与
   * 删除（DELETE）时清除，使「手动 / 导入」筛选始终可判别。文件缺失/损坏
   * 按空表兜底（与墓碑/禁用表同纪律）；双表皆空时整文件移除。
   */
  type SkillOrigin = { owner: string; repo: string; ref: string; path: string; importedAt: string }
  type SkillsMeta = { categories: Record<string, string>; origins: Record<string, SkillOrigin> }

  const MAX_SKILL_CATEGORY_LENGTH = 32
  const skillsMetaFile = join(opts.dataRoot, 'library.skills-meta.json')

  /** GET /api/skills 列表条目：category/origin 仅在已标注时携带（键缺省）。 */
  type SkillListItem = {
    name: string
    source: 'local' | 'builtin'
    description: string
    enabled: boolean
    preview: string
    intensity: 'normal' | 'strict'
    category?: string
    origin?: SkillOrigin
  }

  function readSkillsMeta(): SkillsMeta {
    try {
      const raw = JSON.parse(readFileSync(skillsMetaFile, 'utf8')) as unknown
      if (raw === null || typeof raw !== 'object') return { categories: {}, origins: {} }
      const record = raw as Record<string, unknown>
      const categories: Record<string, string> = {}
      if (record.categories !== null && typeof record.categories === 'object') {
        for (const [name, value] of Object.entries(record.categories as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim() !== '') categories[name] = value
        }
      }
      const origins: Record<string, SkillOrigin> = {}
      if (record.origins !== null && typeof record.origins === 'object') {
        for (const [name, value] of Object.entries(record.origins as Record<string, unknown>)) {
          if (value === null || typeof value !== 'object') continue
          const o = value as Record<string, unknown>
          if (typeof o.owner !== 'string' || typeof o.repo !== 'string') continue
          origins[name] = {
            owner: o.owner,
            repo: o.repo,
            ref: typeof o.ref === 'string' ? o.ref : '',
            path: typeof o.path === 'string' ? o.path : '',
            importedAt: typeof o.importedAt === 'string' ? o.importedAt : '',
          }
        }
      }
      return { categories, origins }
    } catch {
      return { categories: {}, origins: {} }
    }
  }

  function writeSkillsMeta(meta: SkillsMeta): void {
    const sortEntries = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    const payload = { categories: sortEntries(meta.categories), origins: sortEntries(meta.origins) }
    if (Object.keys(payload.categories).length === 0 && Object.keys(payload.origins).length === 0) {
      try { rmSync(skillsMetaFile, { force: true }) } catch {}
      return
    }
    mkdirSync(opts.dataRoot, { recursive: true })
    writeFileSync(skillsMetaFile, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  }

  /** 设置/清除分类（category 为 null 即清除；返回值供 PATCH 回执）。 */
  function setSkillCategory(name: string, category: string | null): string | null {
    const meta = readSkillsMeta()
    if (category === null) {
      if (!(name in meta.categories)) return null
      delete meta.categories[name]
      writeSkillsMeta(meta)
      return null
    }
    meta.categories[name] = category
    writeSkillsMeta(meta)
    return category
  }

  /** 记录/清除导入来源（origin 为 null 即清除；无变更不落盘）。 */
  function setSkillOrigin(name: string, origin: SkillOrigin | null): void {
    const meta = readSkillsMeta()
    if (origin === null) {
      if (!(name in meta.origins)) return
      delete meta.origins[name]
    } else {
      meta.origins[name] = origin
    }
    writeSkillsMeta(meta)
  }

  /** 删除技能时随墓碑一并清掉元数据条目（无条目不落盘）。 */
  function clearSkillsMeta(name: string): void {
    const meta = readSkillsMeta()
    if (!(name in meta.categories) && !(name in meta.origins)) return
    delete meta.categories[name]
    delete meta.origins[name]
    writeSkillsMeta(meta)
  }

  function importProjectLibraries(): void {
    const deleted = readTombstones()
    for (const project of registry.list()) {
      const projectPipelineDir = join(project.root, 'pipelines')
      if (existsSync(projectPipelineDir)) {
        mkdirSync(join(libraryRoot, 'pipelines'), { recursive: true })
        for (const file of readdirSync(projectPipelineDir)) {
          if (!file.endsWith('.cf.yaml')) continue
          if (deleted.has(file)) continue
          const source = join(projectPipelineDir, file)
          const target = join(libraryRoot, 'pipelines', file)
          if (statSync(source).isFile() && !existsSync(target)) copyFileSync(source, target)
        }
      }
      for (const name of listLocalSkills(project.root)) {
        if (deleted.has(name)) continue
        const target = join(libraryRoot, LOCAL_SKILLS_DIR, name, 'SKILL.md')
        if (existsSync(target)) continue
        mkdirSync(join(libraryRoot, LOCAL_SKILLS_DIR, name), { recursive: true })
        copyFileSync(join(project.root, LOCAL_SKILLS_DIR, name, 'SKILL.md'), target)
      }
    }
  }

  function pipelinePath(name: string): string {
    return join(libraryRoot, 'pipelines', `${name}.cf.yaml`)
  }

  function requirePipelineFile(name: string): string {
    const file = pipelinePath(name)
    if (!existsSync(file)) throw new HttpError(404, `pipeline not found: ${name}`)
    return readFileSync(file, 'utf8')
  }

  function requirePipeline(name: string): { pipeline: Pipeline; warnings: ValidationIssue[] } {
    const loaded = loadPipeline(requirePipelineFile(name))
    if (!loaded.ok) throw new HttpError(422, loaded.error, { status: 'invalid-dsl', error: loaded.error })
    return { pipeline: loaded.pipeline, warnings: loaded.warnings }
  }

  app.get('/api/health', async () => ({ ok: true as const, pid: process.pid, version: SERVER_VERSION, scope: 'global' as const }))
  app.get('/api/templates', async () => BUILTIN_TEMPLATES)
  // 适配器能力元数据（扩展点）：注册表静态快照透传，前端收敛 CLI 值域硬编码。
  app.get('/api/capabilities', async () =>
    Object.entries(ADAPTERS).map(([target, adapter]) => ({
      target,
      displayName: adapter.capabilities?.displayName ?? target,
      nodeTypes: adapter.capabilities?.nodeTypes ?? [],
      edgeConditions: adapter.capabilities?.edgeConditions ?? [],
      observe: adapter.capabilities?.observe ?? false,
    })),
  )
  app.get('/api/projects', async () => registry.list())

  // 兼容端点：全局库模式下流水线/技能与项目解耦，激活不再改变任何路由的
  // 寻址——仅校验项目存在并回显（web 项目切换器仍调用它做存在性确认）。
  app.post<{ Params: { id: string } }>('/api/projects/:id/activate', async (req) => {
    const project = requireProject(req.params.id)
    return { ok: true, id: project.id }
  })

  async function pause(req: { params: { id: string } }, paused: boolean): Promise<CentralProject> {
    const project = requireProject(req.params.id)
    return registry.setPaused(project.id, paused) ?? (() => { throw new HttpError(404, 'project not found') })()
  }

  app.patch<{ Params: { id: string }; Body: unknown }>('/api/projects/:id', async (req) => {
    const body = (req.body ?? {}) as { paused?: unknown }
    if (typeof body.paused !== 'boolean') throw new HttpError(400, 'body must include a boolean "paused" field')
    return pause(req, body.paused)
  })
  app.post<{ Params: { id: string } }>('/api/projects/:id/pause', async (req) => pause(req, true))
  app.post<{ Params: { id: string } }>('/api/projects/:id/resume', async (req) => pause(req, false))

  app.get('/api/pipelines', async () => {
    importProjectLibraries()
    const directory = join(libraryRoot, 'pipelines')
    if (!existsSync(directory)) return []
    const files = readdirSync(directory)
      .filter((file) => file.endsWith('.cf.yaml'))
      .filter((file) => statSync(join(directory, file)).isFile())
      .sort()
    return files.map((file) => {
      const loaded = loadPipeline(readFileSync(join(directory, file), 'utf8'))
      if (!loaded.ok) return { file, name: file.replace(/\.cf\.yaml$/, ''), valid: false }
      return {
        file,
        name: loaded.pipeline.name,
        // description 缺省省键（与单项目 server 同形，前端 optional 判存）
        ...(loaded.pipeline.description === undefined ? {} : { description: loaded.pipeline.description }),
        valid: true,
        nodes: loaded.pipeline.nodes.length,
        targets: [...loaded.pipeline.targets],
      }
    })
  })

  app.get<{ Params: { name: string } }>('/api/pipelines/:name', async (req) => {
    guardName(req.params.name)
    const yaml = requirePipelineFile(req.params.name)
    const loaded = loadPipeline(yaml)
    return {
      yaml,
      name: loaded.ok ? loaded.pipeline.name : req.params.name,
      revision: revisionOf(yaml),
    }
  })

  app.put<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name', async (req) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { yaml?: unknown; baseRevision?: unknown }
    if (typeof body.yaml !== 'string') throw new HttpError(400, 'body must include a string "yaml" field')
    if (body.baseRevision !== undefined && typeof body.baseRevision !== 'string') {
      throw new HttpError(400, 'baseRevision must be a string')
    }
    const file = pipelinePath(req.params.name)
    if (body.baseRevision !== undefined) {
      const currentYaml = requirePipelineFile(req.params.name)
      const currentRevision = revisionOf(currentYaml)
      if (currentRevision !== body.baseRevision) {
        throw new HttpError(409, 'pipeline revision conflict', {
          error: 'pipeline revision conflict',
          revision: currentRevision,
          yaml: currentYaml,
        })
      }
    }
    const loaded = loadPipeline(body.yaml)
    if (!loaded.ok) throw new HttpError(400, loaded.error)
    mkdirSync(join(libraryRoot, 'pipelines'), { recursive: true })
    writeFileSync(file, body.yaml)
    return { ok: true }
  })

  app.post<{ Body: unknown }>('/api/pipelines', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; yaml?: unknown; template?: unknown }
    if (typeof body.name !== 'string') throw new HttpError(400, 'body must include a string "name" field')
    guardName(body.name)
    if (body.yaml !== undefined && typeof body.yaml !== 'string') throw new HttpError(400, 'yaml must be a string')
    if (body.yaml !== undefined && body.template !== undefined) {
      throw new HttpError(400, 'provide either yaml or template, not both')
    }
    let text: string
    if (body.template !== undefined) {
      if (typeof body.template !== 'string' || !Object.hasOwn(BUILTIN_PIPELINES, body.template)) {
        throw new HttpError(400, 'unknown template')
      }
      const pipeline: Pipeline = structuredClone(BUILTIN_PIPELINES[body.template])
      pipeline.name = body.name
      text = stringify(pipeline)
    } else {
      text = typeof body.yaml === 'string' ? body.yaml : skeletonYaml(body.name)
    }
    const file = pipelinePath(body.name)
    if (existsSync(file)) throw new HttpError(409, 'pipeline already exists')
    const loaded = loadPipeline(text)
    if (!loaded.ok) throw new HttpError(422, loaded.error, { status: 'invalid-dsl', error: loaded.error })
    if (loaded.pipeline.name !== body.name) {
      const message = 'yaml name does not match "name"'
      throw new HttpError(422, message, { status: 'invalid-dsl', error: message })
    }
    mkdirSync(join(libraryRoot, 'pipelines'), { recursive: true })
    writeFileSync(file, text)
    untombstone(`${body.name}.cf.yaml`)
    return reply.code(201).send({ file: `pipelines/${body.name}.cf.yaml`, name: body.name })
  })

  app.delete<{ Params: { name: string } }>('/api/pipelines/:name', async (req, reply) => {
    guardName(req.params.name)
    const file = pipelinePath(req.params.name)
    if (!existsSync(file)) throw new HttpError(404, 'pipeline not found')
    if (!statSync(file).isFile()) throw new HttpError(400, 'not a file')
    rmSync(file)
    tombstone(`${req.params.name}.cf.yaml`)
    return reply.code(204).send()
  })

  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/validate', async (req) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { yaml?: unknown }
    if (body.yaml !== undefined && typeof body.yaml !== 'string') throw new HttpError(400, 'yaml must be a string')
    const text = typeof body.yaml === 'string' && body.yaml !== ''
      ? body.yaml
      : requirePipelineFile(req.params.name)
    const loaded = loadPipeline(text)
    return loaded.ok ? { ok: true, warnings: loaded.warnings } : { ok: false, error: loaded.error }
  })

  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/diff', async (req, reply) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { targets?: unknown }
    const targets = parseTargets(body.targets)
    const { pipeline, warnings } = requirePipeline(req.params.name)
    // 用户级部署规划：产物路径改写到用户目录（托管文件剔除），diff 以
    // deployRoot 为根——预览即用户实际将看到的落盘位置
    const result = planDeploy(libraryRoot, pipeline, targets ?? pipeline.targets, { deployRoot })
    if (result.status === 'planned' || result.status === 'unchanged') {
      return { plans: result.plans.map(toPlanDTO), warnings, fingerprint: deploymentFingerprint(deployRoot, req.params.name, result.plans) }
    }
    return reply.code(422).send(result)
  })

  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/deploy', async (req, reply) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { confirm?: unknown; targets?: unknown; fingerprint?: unknown }
    if (body.confirm !== true) throw new HttpError(400, 'deploy requires confirm: true')
    const targets = parseTargets(body.targets)
    const { pipeline, warnings } = requirePipeline(req.params.name)
    const result = planDeploy(libraryRoot, pipeline, targets ?? pipeline.targets, { deployRoot })
    if ((result.status === 'planned' || result.status === 'unchanged') &&
        body.fingerprint !== deploymentFingerprint(deployRoot, req.params.name, result.plans)) {
      throw new HttpError(409, '部署内容已变化，请重新生成预览')
    }
    if (result.status === 'planned') return { results: executePlans(deployRoot, result.plans), warnings }
    if (result.status === 'unchanged') return { results: [], unchanged: true, warnings }
    return reply.code(422).send(result)
  })

  app.get('/api/skills', async () => {
    importProjectLibraries()
    const disabled = readDisabled()
    const bootstrapState = readBootstrapState(opts.dataRoot)
    const meta = readSkillsMeta()
    const byName = new Map<string, SkillListItem>()
    for (const [name, skill] of Object.entries(BUILTIN_SKILLS)) {
      const entry: SkillListItem = { name, source: 'builtin', description: skill.description, enabled: !disabled.has(name), preview: skillPreview(skill.prompt), intensity: bootstrapState.skills[name] ?? 'normal' }
      if (meta.categories[name] !== undefined) entry.category = meta.categories[name]
      if (meta.origins[name] !== undefined) entry.origin = meta.origins[name]
      byName.set(name, entry)
    }
    for (const name of listLocalSkills(libraryRoot)) {
      const text = readFileSync(join(libraryRoot, LOCAL_SKILLS_DIR, name, 'SKILL.md'), 'utf8')
      const parsed = parseSkillMarkdown(text, name)
      const entry: SkillListItem = { name, source: 'local', description: parsed.description, enabled: !disabled.has(name), preview: skillPreview(parsed.body), intensity: bootstrapState.skills[name] ?? 'normal' }
      if (meta.categories[name] !== undefined) entry.category = meta.categories[name]
      if (meta.origins[name] !== undefined) entry.origin = meta.origins[name]
      byName.set(name, entry)
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  })

  app.get<{ Params: { name: string } }>('/api/skills/:name', async (req) => {
    guardSkillName(req.params.name)
    const file = join(libraryRoot, LOCAL_SKILLS_DIR, req.params.name, 'SKILL.md')
    if (existsSync(file)) return { name: req.params.name, source: 'local', body: readFileSync(file, 'utf8') }
    const builtin = Object.hasOwn(BUILTIN_SKILLS, req.params.name) ? BUILTIN_SKILLS[req.params.name] : undefined
    if (builtin !== undefined) return { name: req.params.name, source: 'builtin', body: builtin.prompt }
    throw new HttpError(404, `skill not found: ${req.params.name}`)
  })

  app.post<{ Body: unknown }>('/api/skills', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; body?: unknown }
    if (typeof body.name !== 'string') throw new HttpError(400, 'body must include a string "name" field')
    guardSkillName(body.name)
    if (typeof body.body !== 'string') throw new HttpError(400, 'body must be a string')
    if (Object.hasOwn(BUILTIN_SKILLS, body.name)) throw new HttpError(409, 'skill name conflicts with a builtin skill')
    const directory = join(libraryRoot, LOCAL_SKILLS_DIR, body.name)
    if (existsSync(directory) && !statSync(directory).isDirectory()) throw new HttpError(400, 'not a directory')
    const file = join(directory, 'SKILL.md')
    if (existsSync(file)) throw new HttpError(409, 'skill already exists')
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, body.body)
    untombstone(body.name)
    // 重建即启用：同名技能曾被禁用/删除，重新创建的用户意图明确是"要回它"
    setSkillEnabled(body.name, true)
    // 手动创建清除同名 stale origin——来源回到「手动」（分类保留：用户
    // 策展的归类不随重建丢失）
    setSkillOrigin(body.name, null)
    return reply.code(201).send({ file: `${LOCAL_SKILLS_DIR}/${body.name}/SKILL.md`, name: body.name })
  })

  app.put<{ Params: { name: string }; Body: unknown }>('/api/skills/:name', async (req) => {
    guardSkillName(req.params.name)
    const body = (req.body ?? {}) as { body?: unknown }
    if (typeof body.body !== 'string') throw new HttpError(400, 'body must be a string')
    const file = join(libraryRoot, LOCAL_SKILLS_DIR, req.params.name, 'SKILL.md')
    if (!existsSync(file)) {
      if (Object.hasOwn(BUILTIN_SKILLS, req.params.name)) throw new HttpError(400, 'builtin skills are read-only')
      throw new HttpError(404, `skill not found: ${req.params.name}`)
    }
    writeFileSync(file, body.body)
    return { ok: true }
  })

  app.delete<{ Params: { name: string } }>('/api/skills/:name', async (req, reply) => {
    guardSkillName(req.params.name)
    const directory = join(libraryRoot, LOCAL_SKILLS_DIR, req.params.name)
    if (!existsSync(join(directory, 'SKILL.md'))) {
      if (Object.hasOwn(BUILTIN_SKILLS, req.params.name)) throw new HttpError(400, 'builtin skills are read-only')
      throw new HttpError(404, `skill not found: ${req.params.name}`)
    }
    rmSync(directory, { recursive: true })
    tombstone(req.params.name)
    // 元数据随墓碑一并清除（分类 + 来源）：重建后按新身份重新标注
    clearSkillsMeta(req.params.name)
    return reply.code(204).send()
  })

  /**
   * PATCH /api/skills/:name：启停开关 / 引导强度 / 分类（body `{ enabled?,
   * intensity?, category? }`——至少一项）。内置技能允许切换与打标（仅元
   * 数据位，无部署副作用）；三者都不是的名称 404。intensity 变更同步重写
   * opencode AGENTS.md 引导段；category 为 null/空串清除，非空 trim 后
   * ≤32 字符落盘（自由命名，UI 动态聚合筛选 chip）。
   */
  app.patch<{ Params: { name: string }; Body: unknown }>('/api/skills/:name', async (req) => {
    guardSkillName(req.params.name)
    const body = (req.body ?? {}) as { enabled?: unknown; intensity?: unknown; category?: unknown }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'body "enabled" must be a boolean')
    }
    if (body.intensity !== undefined && body.intensity !== 'normal' && body.intensity !== 'strict') {
      throw new HttpError(400, 'body "intensity" must be "normal" or "strict"')
    }
    if (body.category !== undefined && body.category !== null && typeof body.category !== 'string') {
      throw new HttpError(400, 'body "category" must be a string or null')
    }
    if (body.enabled === undefined && body.intensity === undefined && body.category === undefined) {
      throw new HttpError(400, 'body must include "enabled" (boolean), "intensity" ("normal"|"strict") or "category" (string|null)')
    }
    const file = join(libraryRoot, LOCAL_SKILLS_DIR, req.params.name, 'SKILL.md')
    if (!existsSync(file) && !Object.hasOwn(BUILTIN_SKILLS, req.params.name)) {
      throw new HttpError(404, `skill not found: ${req.params.name}`)
    }
    const response: { ok: true; name: string; enabled?: boolean; intensity?: 'normal' | 'strict'; category?: string | null } = { ok: true, name: req.params.name }
    if (body.enabled !== undefined) {
      setSkillEnabled(req.params.name, body.enabled)
      response.enabled = body.enabled
    }
    if (body.intensity !== undefined) {
      const state = readBootstrapState(opts.dataRoot)
      state.skills[req.params.name] = body.intensity
      writeBootstrapState(opts.dataRoot, state)
      syncOpencodeBootstrap({ home: deployRoot, dataRoot: opts.dataRoot })
      response.intensity = body.intensity
    }
    if (body.category !== undefined) {
      const raw = body.category
      if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
        response.category = setSkillCategory(req.params.name, null)
      } else {
        const normalized = (raw as string).trim()
        if (normalized.length > MAX_SKILL_CATEGORY_LENGTH) {
          throw new HttpError(400, `body "category" must be at most ${MAX_SKILL_CATEGORY_LENGTH} characters`)
        }
        response.category = setSkillCategory(req.params.name, normalized)
      }
    }
    return response
  })

  /** 引导全局设置：默认强度档（off = 一键关闭注入，技能级覆盖也失效）。 */
  app.get('/api/bootstrap', async () => ({ default: readBootstrapState(opts.dataRoot).default }))

  app.patch<{ Body: unknown }>('/api/bootstrap', async (req) => {
    const body = (req.body ?? {}) as { default?: unknown }
    if (body.default !== 'off' && body.default !== 'normal' && body.default !== 'strict') {
      throw new HttpError(400, 'body "default" must be "off" | "normal" | "strict"')
    }
    const state = readBootstrapState(opts.dataRoot)
    state.default = body.default
    writeBootstrapState(opts.dataRoot, state)
    syncOpencodeBootstrap({ home: deployRoot, dataRoot: opts.dataRoot })
    return { ok: true, default: body.default }
  })

  function deploySkillSelection(names: unknown, targets: string[]) {
    const selection = validateSkillDeploySelection(libraryRoot, names, readDisabled())
    if ('error' in selection) throw new HttpError(selection.status, selection.error)
    const planned = planSkillsDeploy(libraryRoot, targets, { deployRoot, only: selection.names })
    if (planned.status === 'invalid-targets') throw new HttpError(422, planned.error, planned)
    if (planned.status === 'unchanged') return { results: [], unchanged: true, warnings: [] }
    const results = executePlans(deployRoot, planned.plans)
    syncOpencodeBootstrap({ home: deployRoot, dataRoot: opts.dataRoot })
    return { results, warnings: [] }
  }

  app.post<{ Body: unknown }>('/api/skills/deploy', async (req) => {
    const body = (req.body ?? {}) as { targets?: unknown; skills?: unknown }
    const targets = parseTargets(body.targets) ?? []
    if (body.skills !== undefined) return deploySkillSelection(body.skills, targets)
    const disabled = readDisabled()
    const planned = planSkillsDeploy(libraryRoot, targets, { deployRoot, disabled: [...disabled] })
    if (planned.status === 'invalid-targets') throw new HttpError(422, planned.error, planned)
    // 残留产物回收（部署即收敛的另一半）：禁用技能（不参与编译）与已删除
    // 技能（墓碑在案、库中已无源）的旧产物都不该继续留在 CLI 目录里——
    // 每 target 用与编译相同的路径映射（skillArtifactPath + toUserScope，
    // 防两套路径漂移）定位产物目录，存在即整目录移除——产物与 SKILL.md
    // 等附属文件一并消失。墓碑里以 `.cf.yaml` 结尾的是 pipeline 条目，跳过；
    // 同名重建的技能已 untombstone 且在库中，不在回收名单里（禁用技能仍
    // 在库中，守卫只对墓碑名单生效）。
    const localNames = new Set(listLocalSkills(libraryRoot))
    const stale = new Set([
      ...disabled,
      ...[...readTombstones()]
        .filter((name) => !name.endsWith('.cf.yaml'))
        .filter((name) => !localNames.has(name) && !Object.hasOwn(BUILTIN_SKILLS, name)),
    ])
    const removed = planned.plans
      .map((plan) => {
        const artifactPath = (name: string) =>
          toUserScope(plan.target, [{ path: skillArtifactPath(plan.target, name), content: '' }])[0].path
        const names = [...stale].filter((name) => existsSync(join(deployRoot, artifactPath(name))))
        for (const name of names) {
          rmSync(join(deployRoot, dirname(artifactPath(name))), { recursive: true })
        }
        return { target: plan.target, skills: names }
      })
      .filter((entry) => entry.skills.length > 0)
    if (planned.status === 'unchanged') {
      // removed 非空时同样带 unchanged——"unchanged"只描述编译侧（无写入），
      // 回收是独立的收敛动作，两者可并存（UI 两块反馈各自渲染）
      if (removed.length === 0) return { results: [], unchanged: true }
      syncOpencodeBootstrap({ home: deployRoot, dataRoot: opts.dataRoot })
      return { results: [], unchanged: true, removed, warnings: [] }
    }
    const results = executePlans(deployRoot, planned.plans)
    syncOpencodeBootstrap({ home: deployRoot, dataRoot: opts.dataRoot })
    return { results, removed, warnings: [] }
  })

  /**
   * POST /api/skills/:name/deploy：单技能部署（body `{ targets? }`，缺省
   * 全部 target）。与整库部署同一编译/执行通道，only 白名单锁定单个技能
   * ——只写这一个技能的产物，不触碰其他技能；禁用技能显式拒绝（启停与
   * 部署语义互斥：禁用即"不生效"，绕过开关的单点部署会破坏心智模型）。
   */
  app.post<{ Params: { name: string }; Body: unknown }>('/api/skills/:name/deploy', async (req) => {
    guardSkillName(req.params.name)
    const body = (req.body ?? {}) as { targets?: unknown }
    return deploySkillSelection([req.params.name], parseTargets(body.targets) ?? [])
  })

  // —— GitHub 技能导入：discover（预览）→ import（勾选落盘） ——

  /** GitHubImportError → HttpError（404/429/502 语义原样透传给客户端）。 */
  async function runGitHubImport<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (e: unknown) {
      if (e instanceof GitHubImportError) throw new HttpError(e.status, e.message)
      throw e
    }
  }

  function parseImportBody(body: { repo?: unknown; ref?: unknown; path?: unknown }): GitHubSource {
    if (typeof body.repo !== 'string' || body.repo.trim() === '') {
      throw new HttpError(400, 'body must include a "repo" field (owner/repo or a github.com URL)')
    }
    const ref = typeof body.ref === 'string' && body.ref.trim() !== '' ? body.ref.trim() : undefined
    const path = typeof body.path === 'string' && body.path.trim() !== '' ? body.path.trim() : undefined
    const parsed = parseGitHubSource(body.repo, { ref, path })
    if (!parsed.ok) throw new HttpError(400, parsed.error)
    return parsed.source
  }

  /**
   * POST /api/skills/import/discover：仓库技能发现（body `{ repo, ref?,
   * path? }`）。skills 逐条标注 conflict（builtin=与内置同名，禁选；local=
   * 本地同名，需 overwrite 才可导入）与 valid（ID_PATTERN，非法名禁选）
   * ——预览即勾选状态，import 阶段按同名仓库参数重拉内容。
   */
  app.post<{ Body: unknown }>('/api/skills/import/discover', async (req) => {
    const body = (req.body ?? {}) as { repo?: unknown; ref?: unknown; path?: unknown }
    const source = parseImportBody(body)
    const result = await runGitHubImport(() =>
      discoverGitHubSkills({ source, fetchFn: fetchImpl, token: githubTokenFromEnv() }))
    const skills = result.skills.map((skill) => ({
      ...skill,
      conflict: Object.hasOwn(BUILTIN_SKILLS, skill.name)
        ? ('builtin' as const)
        : existsSync(join(libraryRoot, LOCAL_SKILLS_DIR, skill.name, 'SKILL.md'))
          ? ('local' as const)
          : null,
      valid: ID_PATTERN.test(skill.name),
    }))
    return { repo: source, ref: result.ref, skills, warnings: result.warnings }
  })

  /**
   * POST /api/skills/import：导入所选技能（body `{ repo, ref?, path?,
   * skills: string[], overwrite? }`）。落盘复用 POST /api/skills 的完整
   * 语义（untombstone + 重建即启用）；单技能失败 skip 不阻断，内置同名
   * 与未勾 overwrite 的本地同名跳过——返回 imported/skipped 双清单供 UI
   * 逐条反馈。导入成功的技能随后记录来源（origins：owner/repo/ref/path
   * + importedAt）——「手动 / 导入」筛选的判别依据；覆盖导入同样刷新出处。
   */
  app.post<{ Body: unknown }>('/api/skills/import', async (req) => {
    const body = (req.body ?? {}) as { repo?: unknown; ref?: unknown; path?: unknown; skills?: unknown; overwrite?: unknown }
    const source = parseImportBody(body)
    if (!Array.isArray(body.skills) || body.skills.length === 0 || body.skills.length > MAX_IMPORT_SKILLS
      || !body.skills.every((name): name is string => typeof name === 'string')) {
      throw new HttpError(400, `body "skills" must be a non-empty string array (limit ${MAX_IMPORT_SKILLS})`)
    }
    const names = body.skills
    for (const name of names) guardSkillName(name)
    const overwrite = body.overwrite === true
    // writeSkill 回调只负责内容落盘；path 经闭包暂存，导入完成后随
    // outcome.ref 一起写 origin（一次元数据写入而非逐技能两阶段）
    const importedPaths = new Map<string, string>()
    const result = await runGitHubImport(() => importGitHubSkills({
      source,
      names,
      overwrite,
      fetchFn: fetchImpl,
      token: githubTokenFromEnv(),
      writeSkill: (name, content, path) => {
        const directory = join(libraryRoot, LOCAL_SKILLS_DIR, name)
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'SKILL.md'), content)
        untombstone(name)
        // 与 POST /api/skills 重建语义一致：导入意图明确是"要回它"
        setSkillEnabled(name, true)
        importedPaths.set(name, path)
      },
      localNames: new Set(listLocalSkills(libraryRoot)),
      builtinNames: new Set(Object.keys(BUILTIN_SKILLS)),
    }))
    for (const name of result.imported) {
      setSkillOrigin(name, {
        owner: source.owner,
        repo: source.repo,
        ref: result.ref,
        path: importedPaths.get(name) ?? '',
        importedAt: new Date().toISOString(),
      })
    }
    return result
  })

  app.get('/api/sessions', async () => registry.listSessions().map(toSessionSummary))

  app.get<{ Querystring: { days?: string; from?: string; to?: string; projectId?: string; cli?: string; model?: string } }>('/api/token-usage', async req => {
    const { projectId, cli, model } = req.query
    const range = usageRange(req.query)
    if (!range) throw new HttpError(400, 'use 7 or 30 days, or an inclusive UTC date range of up to 366 days')
    if (cli !== undefined && cli !== 'claude-code' && cli !== 'opencode') throw new HttpError(400, 'unknown CLI')
    if (projectId !== undefined && (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId))) throw new HttpError(400, 'invalid project id')
    if (model !== undefined && (typeof model !== 'string' || !model || model.length > 256)) throw new HttpError(400, 'invalid model')
    return summarizeTokenUsage(registry.listSessions(), { ...range, projectId, cli, model })
  })

  app.post('/api/token-usage/otlp/v1/logs', { bodyLimit: 2 * 1024 * 1024 }, async req => {
    const unmatched = registry.recordClaudeUsage(readClaudeOtlp(req.body))
    return unmatched ? { partialSuccess: { rejectedLogRecords: String(unmatched), errorMessage: 'No uniquely matched, active Claude Code session' } } : {}
  })

  app.get<{ Querystring: { days?: string; projectId?: string; cli?: string } }>('/api/skill-usage', async req => {
    const { days, projectId, cli } = req.query
    if (days !== undefined && days !== '7' && days !== '30') throw new HttpError(400, 'days must be 7 or 30')
    if (cli !== undefined && cli !== 'claude-code' && cli !== 'opencode') throw new HttpError(400, 'unknown CLI')
    const midnight = new Date().setUTCHours(0, 0, 0, 0)
    const since = midnight - (days === '30' ? 29 : 6) * 86_400_000
    return summarizeSkillUsage(registry.listSessions().filter(({ project, run }) =>
      (projectId === undefined || project.id === projectId) && (cli === undefined || run.cli === cli)), since)
  })

  app.get<{ Params: { id: string }; Querystring: { cursor?: string; limit?: string } }>(
    '/api/sessions/:id/events',
    async (req) => {
      const { run } = requireSession(req)
      const cursorText = req.query.cursor ?? '0'
      const limitText = req.query.limit ?? '50'
      if (!/^\d+$/.test(cursorText)) throw new HttpError(400, 'cursor must be a non-negative integer')
      if (!/^\d+$/.test(limitText)) throw new HttpError(400, 'limit must be a positive integer')
      const cursor = Number(cursorText)
      const limit = Number(limitText)
      if (!Number.isSafeInteger(cursor)) throw new HttpError(400, 'cursor is too large')
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new HttpError(400, 'limit must be between 1 and 200')
      }
      const events = run.events.slice(cursor, cursor + limit)
      const next = cursor + events.length
      return { events, nextCursor: next < run.events.length ? String(next) : null }
    },
  )

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req) => requireSession(req).run)

  app.get<{ Params: { id: string }; Querystring: { delta?: string } }>('/api/sessions/:id/stream', async (req, reply) => {
    const match = requireSession(req)
    const raw = startSse(reply)
    sseClients.add(raw)
    const stream = streamSession(raw, () => registry.getSession(match.project.id, match.run.id), req.query.delta === '1')
    const onUpdate = (projectId: string, sessionId: string | null): void => {
      if (projectId === match.project.id && (sessionId === null || sessionId === match.run.id)) stream.send()
    }
    registry.onUpdate(onUpdate)
    req.raw.on('close', () => {
      stream.close()
      registry.offUpdate(onUpdate)
      sseClients.delete(raw)
      raw.end()
    })
    stream.send()
  })

  app.get('/api/sessions/stream', async (req, reply) => {
    // 列表流也可按 projectId 过滤；不传时始终是全项目聚合，与 GET 同形。
    const projectId = requestedProjectId(req)
    if (projectId !== undefined) requireProject(projectId)
    const raw = startSse(reply)
    sseClients.add(raw)
    const send = (): void => {
      if (raw.writableEnded) return
      const sessions = registry.listSessions()
        .filter((match) => projectId === undefined || match.project.id === projectId)
        .map(toSessionSummary)
      raw.write(`data: ${JSON.stringify(sessions)}\n\n`)
    }
    const onUpdate = (changedProjectId: string, _sessionId: string | null): void => {
      if (projectId === undefined || projectId === changedProjectId) send()
    }
    registry.onUpdate(onUpdate)
    const heartbeat = setInterval(() => raw.write(': ping\n\n'), 15_000)
    req.raw.on('close', () => {
      clearInterval(heartbeat)
      registry.offUpdate(onUpdate)
      sseClients.delete(raw)
      raw.end()
    })
    send()
  })

  return app
}
