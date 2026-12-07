/**
 * @file @tyrese_guo_peng/recastflow-server 的 fastify 骨架与 /api/pipelines REST。
 *
 * 本地服务姿态：进程只应 listen 在 127.0.0.1（见 src/index.ts 入口）——
 * REST 无鉴权且能写 pipelines、deploy 会真实写盘（需显式 confirm:true），
 * 绝不能绑定 0.0.0.0 暴露公网。日志关闭（logger:false），错误统一走
 * setErrorHandler 收敛为 { error } 响应体。
 *
 * 职责分层：本文件只做"HTTP 形状"（参数守卫、状态码分派、DTO 裁剪）——
 * DSL 校验在 @tyrese_guo_peng/recastflow-core（loadPipeline），编译调度/模板闸门/diff/写盘
 * 在 @tyrese_guo_peng/recastflow-adapters（flow.ts 的 planDeploy/executePlans），与 cli deploy
 * 共用同一编排链路，保证两条入口行为一致。模板存在性校验（checkTemplates）
 * 由 planDeploy 内部执行，故 validate 端点（DSL-only）不含模板检查——那是
 * diff/deploy 闸门的职责（spec §2）。
 *
 * name 守卫：URL 参数 :name 一律先过 ID_PATTERN（小写字母开头的 [a-z0-9-]），
 * 路径穿越（..%2F..%2Fetc 解码后含 ../）与非合法 id 在触碰文件系统之前即被
 * 400 拒绝——:name 永远只拼进 `<root>/pipelines/<name>.cf.yaml`。
 */
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import chokidar, { type FSWatcher } from 'chokidar'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, basename, resolve } from 'node:path'
import { ID_PATTERN, loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import type { CliId, CompiledFile, FileDiff, NodeState, Pipeline, SessionRun, Target, ValidationIssue } from '@tyrese_guo_peng/recastflow-core'
import {
  ADAPTERS,
  BUILTIN_AGENT_TEMPLATES, BUILTIN_PIPELINES, BUILTIN_SKILLS,
  executePlans, hasProjectMarker, listLocalSkills, LOCAL_SKILLS_DIR, parseSkillMarkdown, planDeploy, planSkillsDeploy,
  scanProjectRoots,
} from '@tyrese_guo_peng/recastflow-adapters'
import type { DeployPlan } from '@tyrese_guo_peng/recastflow-adapters'
import { stringify } from 'yaml'
import { SessionStore } from './sessions.js'
import { buildCentralServer } from './central-server.js'
import { SERVER_VERSION } from './version.js'
import { validateSkillDeploySelection } from './skill-deploy-selection.js'
import { deploymentFingerprint } from './deployment-preview.js'
import { streamSession } from './session-stream.js'

export { findWebDist } from './web-dist.js'

/**
 * 测试与诊断接缝：buildServer 把 SessionStore 挂为实例装饰（SSE 集成测试
 * 经它直接喂事件；生产入口无感知）。
 */
declare module 'fastify' {
  interface FastifyInstance {
    sessionsStore: SessionStore
  }
}

/** buildServer 选项：projectRoot 为用户项目根（pipelines/ 所在地）；webDist 可选托管 UI 静态产物。 */
export type ServerOptions = {
  /** 旧单项目/激活制模式；与 dataRoot 同时提供时以 dataRoot 为准。 */
  projectRoot?: string
  /** 集中存储根；未显式提供 projectRoot 时也可由 CAESARFLOW_HOME 启用。 */
  dataRoot?: string
  /** 已构建的前端产物目录（Plan 4）；提供且目录存在时注册 @fastify/static */
  webDist?: string
  /** 用户级部署根（全局库模式的 deploy 落盘根，默认 HOME；测试注入 tmpdir）。 */
  deployRoot?: string
  /**
   * 额外的可切换项目根（Plan 5 多项目，激活制）：缺省时单项目模式，行为与
   * 既往版本完全一致。不存在的路径跳过不注册；id（目录名）冲突先到先得
   * ——主根最先注册，永远压掉同名候选。
   */
  projects?: string[]
  /**
   * 扫描目录本身（Plan 6 observe 免摩擦注册）：提供时启动即扫描注册一次，
   * 且每次 GET /api/projects 重扫 `scanProjectRoots(projectsDir)` 合并进
   * 注册表——observe 装完浏览器刷新即见新项目，免 server 重启。缺省时
   * 行为与既往版本完全一致（静态注册表：仅 projects 数组决定注册）。
   */
  projectsDir?: string
  /** GitHub 技能导入通道的 fetch 注入点（dataRoot 模式透传给 central server；
   * 缺省 globalThis.fetch，测试注入 mock 离线跑）。 */
  fetchFn?: typeof fetch
}

/**
 * 带 HTTP 状态码的领域错误：payload 提供时由错误处理器原样作为响应体
 * （用于下发自定义形状，如 422 的 invalid-dsl 判别载荷），否则回退
 * { error: message }。业务失败一律 throw 而非手写 reply.code(...).send(...)，
 * 让 handler 主体保持"返回成功载荷"的单一形状。
 */
class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message)
  }
}

/** 合法会话 id：sessions/<id>.jsonl 的文件名主体（URL 参数守卫用） */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/

/**
 * diff 响应的计划 DTO：剥离 write 子集（executePlans 的内部输入，客户端
 * 不应也无需拿到）；files（含编译产物全文）与 diffs（逐文件 before/after）
 * 保留——diff 预览 UI 直接消费，避免二次请求。
 */
type PlanDTO = {
  target: Target
  files: CompiledFile[]
  diffs: FileDiff[]
  counts: DeployPlan['counts']
}

/**
 * 会话列表 DTO：剔除 events 大数组（逐会话全量事件由 /api/sessions/:id 或
 * SSE 流按需拉取，列表接口随会话数线性膨胀，绝不能全量下发）。
 */
type SessionSummary = {
  parentId?: string
  id: string
  pipeline: string
  cli: CliId | null
  startedAt: number | null
  nodeStates: Record<string, NodeState>
}

/** SessionRun → 列表 DTO 裁剪：只保留列表/画布首屏所需字段。 */
function toSessionSummary(r: SessionRun): SessionSummary {
  return { id: r.id, ...(r.parentId === undefined ? {} : { parentId: r.parentId }), pipeline: r.pipeline, cli: r.cli, startedAt: r.startedAt, nodeStates: r.nodeStates }
}

function contentRevision(yaml: string): string {
  return createHash('sha256').update(yaml).digest('hex')
}

/**
 * 从未知形状的错误对象中探测 fastify 内建错误的 statusCode（坏 JSON body 等
 * 400 类转发原状态码）；没有合法 4xx/5xx 状态码时兜底 500。
 */
function errorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'statusCode' in err) {
    const code = (err as { statusCode?: unknown }).statusCode
    if (typeof code === 'number' && code >= 400) return code
  }
  return 500
}

/** 模板条目 DTO：canvas 左侧面板/新建流程只消费 name + description（v1 最小集）。 */
type TemplateDTO = { name: string; description?: string }

/** description 缺省时省略键（而非 undefined 值），保证响应 JSON 往返恒等。 */
function toTemplateDTO(name: string, description: string | undefined): TemplateDTO {
  return description === undefined ? { name } : { name, description }
}

/**
 * 内置模板目录的 JSON 安全快照：三张表在 adapters 模块初始化时已被深冻结，
 * 构建期一次映射即可，运行期零开销（响应恒为纯对象，无冻结对象外泄）。
 */
const BUILTIN_TEMPLATES = {
  pipelines: Object.entries(BUILTIN_PIPELINES).map(([name, p]) => toTemplateDTO(name, p.description)),
  agents: Object.entries(BUILTIN_AGENT_TEMPLATES).map(([name, t]) => toTemplateDTO(name, t.description)),
  skills: Object.entries(BUILTIN_SKILLS).map(([name, t]) => toTemplateDTO(name, t.description)),
}

/**
 * 创建接口 yaml/template 均缺省时的最小骨架。schema 要求 nodes ≥ 1（nodes: []
 * 过不了 loadPipeline），故放单个 command 占位节点 start（starter 命令待用户在
 * 画布改写）；无 edges——单节点图豁免孤儿检测，骨架 warnings 为空。targets 取
 * claude-code（DSL 必填 min(1)，无缺省）。文本以换行结尾（文件常规形态）。
 */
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

/**
 * 创建 fastify 实例并挂载全部路由。同步工厂（不 await ready）：插件注册
 * 与路由挂载在首次 inject()/listen() 时统一完成。
 */
export function buildServer(opts: ServerOptions): FastifyInstance {
  const dataRoot = opts.dataRoot ?? (opts.projectRoot === undefined ? process.env.CAESARFLOW_HOME : undefined)
  if (dataRoot !== undefined && dataRoot !== '') {
    return buildCentralServer({
      dataRoot,
      ...(opts.webDist !== undefined ? { webDist: opts.webDist } : {}),
      ...(opts.deployRoot !== undefined ? { deployRoot: opts.deployRoot } : {}),
      ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}),
    })
  }
  if (opts.projectRoot === undefined) {
    throw new Error('projectRoot or dataRoot (CAESARFLOW_HOME) is required')
  }
  const app = Fastify({ logger: false })

  // —— 多项目注册表（激活制，Plan 5）：id = 目录名 → 绝对路径。路径统一
  // resolve：注册时是什么，GET /api/projects 就回什么，不随调用方 cwd 漂移。
  // 主根最先注册（先到先得）；候选根不存在则跳过。activate 只改 activeRoot
  // 一个变量，其余全部路由按它现算路径。
  const mainRoot = resolve(opts.projectRoot)
  const projects = new Map<string, string>([[basename(mainRoot), mainRoot]])
  for (const p of opts.projects ?? []) {
    const abs = resolve(p)
    if (!existsSync(abs)) continue
    const id = basename(abs)
    if (!projects.has(id)) projects.set(id, abs)
  }
  // projectsDir 启动即播种一次：注册表在首次 GET 前就完整（curl 直接打
  // activate 不依赖先 GET 列表），后续增量（observe 装出的新根）由 GET 的
  // 重扫负责。与 projects 数组同一去重纪律（先到先得，主根恒胜）。
  if (opts.projectsDir !== undefined) {
    for (const p of scanProjectRoots(opts.projectsDir)) {
      const id = basename(p)
      if (!projects.has(id)) projects.set(id, p)
    }
  }
  /** 当前激活根：所有文件系统读写的唯一基准（diff/deploy 也跟随它）。 */
  let activeRoot = mainRoot

  /** 激活根下的 pipelines 目录。每次现算而非闭包常量——切换激活根后所有路由必须跟随新根。 */
  function pipelinesDir(): string {
    return join(activeRoot, 'pipelines')
  }

  /** 激活根下的 skills 目录（本地技能约定见 adapters 的 LOCAL_SKILLS_DIR）。同上现算跟随激活根。 */
  function skillsDir(): string {
    return join(activeRoot, LOCAL_SKILLS_DIR)
  }

  // 统一错误出口：领域错误（HttpError）按携带状态码下发；fastify 内建错误
  // （如坏 JSON body，statusCode 400）原状态码转发；其余意外异常 → 500
  // { error }——不向客户端吐堆栈。服务器仅本地回环可达，泄露错误消息可接受。
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      reply.code(err.statusCode).send(err.payload !== undefined ? err.payload : { error: err.message })
      return
    }
    const message = err instanceof Error ? err.message : String(err)
    reply.code(errorStatus(err)).send({ error: message })
  })

  // web 托管：仅在 webDist 提供且目录存在时注册（前端未构建是常态而非错误）。
  // register 不 await——插件在 ready（inject/listen）时加载完成。
  const webDist = opts.webDist !== undefined && existsSync(opts.webDist) ? opts.webDist : undefined
  if (webDist !== undefined) {
    app.register(fastifyStatic, { root: webDist })
  }

  // 404 兜底：已托管 web dist 时，非 /api 的 GET 回退 index.html（SPA 前端路由，
  // 如 /pipelines/example 直达详情页）；未托管时仅对页面路由提示"前端未构建"
  // （是常态而非服务故障）；/api 未命中路由始终是常规 JSON 404。
  app.setNotFoundHandler((req, reply) => {
    const isPageRoute = req.method === 'GET' && !req.url.startsWith('/api')
    if (webDist !== undefined && isPageRoute) {
      return reply.sendFile('index.html')
    }
    if (webDist === undefined && isPageRoute) {
      return reply.code(404).send({ error: 'web ui not built' })
    }
    return reply.code(404).send({ error: 'not found' })
  })

  /** name 守卫：不过 ID_PATTERN（含路径穿越 ../、大写、下划线）一律 400。 */
  function guardName(name: string): void {
    if (!ID_PATTERN.test(name)) throw new HttpError(400, 'invalid pipeline name')
  }

  /** skill name 守卫：与 pipeline 同一 ID_PATTERN，消息指明 skill 语境。 */
  function guardSkillName(name: string): void {
    if (!ID_PATTERN.test(name)) throw new HttpError(400, 'invalid skill name')
  }

  /**
   * sessionId 守卫：sessions/<id>.jsonl 的文件名主体只允许 [A-Za-z0-9_-]。
   * 与 guardName 同理——路径穿越（../）与非法字符在触碰任何 Map/fs 之前
   * 即被 400 拒绝。注意比 ID_PATTERN 宽：会话 id 由 hooks/CLI 生成（含
   * 时间戳与随机段、大小写混合），不能沿用 pipeline 的小写约束。
   */
  function guardSessionId(id: string): void {
    if (!SESSION_ID_PATTERN.test(id)) throw new HttpError(400, 'invalid session id')
  }

  /** 读 `<name>.cf.yaml` 原文；缺失 → 404。调用前必须已过 guardName。 */
  function requirePipelineFile(name: string): string {
    const file = join(pipelinesDir(), `${name}.cf.yaml`)
    if (!existsSync(file)) throw new HttpError(404, `pipeline not found: ${name}`)
    return readFileSync(file, 'utf8')
  }

  // —— 会话聚合（设计文档 §5.3）：启动时全量重放磁盘日志，运行期由
  // chokidar 增量喂送（awaitWriteFinish 滤掉写盘抖动）。watch 逻辑抽成
  // 局部函数供 activate 复用——切换激活根时关旧建新，事件处理绝不漂移。
  const sessionsStore = new SessionStore()
  sessionsStore.reloadFromDisk(activeRoot)

  /**
   * watch root 的 sessions 目录并挂接事件：目录缺失先建（hooks 首次写入前
   * server 也要能 watch，mkdir 幂等）；add（新会话文件出现）/ change（追加
   * 日志）统一走增量摄取，非 .jsonl 路径由 ingestFile 自行忽略——摄取任何
   * 异常都在 store 内静默兜底；watcher 自身错误（如 sessions 目录运行中被
   * 删除）同样吞掉——FSWatcher 的 'error' 事件无监听会直接抛出，回调绝不能
   * 拖垮 server。
   */
  function watchSessions(root: string): FSWatcher {
    const dir = join(root, '.caesarflow', 'sessions')
    mkdirSync(dir, { recursive: true })
    const watcher = chokidar.watch(dir, {
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    })
    watcher.on('add', (path) => sessionsStore.ingestFile(path))
    watcher.on('change', (path) => sessionsStore.ingestFile(path))
    watcher.on('unlink', (path) => sessionsStore.removeFile(path))
    watcher.on('error', () => {})
    return watcher
  }

  // 可变引用：activate 换 watcher 后 onClose 必须关到"当前"这个——读 let
  // 变量而非闭包快照，否则旧 watcher 泄漏（句柄挂住优雅停机）。
  let sessionsWatcher = watchSessions(activeRoot)
  app.addHook('onClose', async () => {
    await sessionsWatcher.close()
  })
  app.decorate('sessionsStore', sessionsStore)

  // 劫持的 SSE 响应集合：它们脱离了 fastify 的连接管理，Node 的
  // server.close() 会一直等待其结束（心跳还持有事件循环句柄）。
  const sseClients = new Set<import('node:http').ServerResponse>()
  // 优雅停机终结 SSE 连接。必须用 preClose（先于 server.close 执行）——
  // fastify 的 onClose 钩子在连接排空之后才运行，在那里 end 客户端将
  // 永远等不到排空完成（死锁）。
  app.addHook('preClose', async () => {
    for (const client of sseClients) {
      client.end()
      const sock = client.socket
      // keep-alive 语义下响应 end 不会关闭 TCP——显式终结服务端套接字，
      // 让 server.close() 无条件立刻排空（socket 已销毁/已结束则跳过）
      if (sock && !sock.destroyed && !sock.writableEnded) sock.end()
    }
  })

  /**
   * 读文件并解析为 Pipeline；盘上内容非法 → 422（invalid-dsl 判别载荷）。
   * loader 的 warnings（ORPHAN_NODE 等非阻断问题）随 pipeline 一起返回——
   * diff/deploy 响应必须透传，与 cli deploy 语义一致（warnings 不阻断）。
   */
  function requirePipeline(name: string): { pipeline: Pipeline; warnings: ValidationIssue[] } {
    const loaded = loadPipeline(requirePipelineFile(name))
    if (!loaded.ok) {
      throw new HttpError(422, loaded.error, { status: 'invalid-dsl', error: loaded.error })
    }
    return { pipeline: loaded.pipeline, warnings: loaded.warnings }
  }

  /** 请求体 targets 可选校验：缺省 undefined（= 全部 pipeline.targets），非法形状 400。 */
  function parseTargets(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined
    if (!Array.isArray(raw) || !raw.every((t: unknown) => typeof t === 'string')) {
      throw new HttpError(400, 'targets must be an array of strings')
    }
    return raw as string[]
  }

  /** 计划 → DTO：剥离 write 子集，其余原样（files/diffs/counts 供预览 UI）。 */
  function toPlanDTO(p: DeployPlan): PlanDTO {
    return { target: p.target, files: p.files, diffs: p.diffs, counts: p.counts }
  }

  // 内置模板目录：canvas 左侧节点面板（agent/skill）与「新建 pipeline」流程
  // （pipeline 模板）的数据源。静态快照，直接返回构建期常量。
  app.get('/api/health', async () => ({ ok: true as const, pid: process.pid, version: SERVER_VERSION }))
  app.get('/api/templates', async () => BUILTIN_TEMPLATES)
  // 适配器能力元数据（扩展点）：注册表静态快照透传，前端收敛 CLI 值域硬编码。
  // capabilities 缺席的旧实现回退 target 原文（displayName 用 target 兜底）。
  app.get('/api/capabilities', async () =>
    Object.entries(ADAPTERS).map(([target, adapter]) => ({
      target,
      displayName: adapter.capabilities?.displayName ?? target,
      nodeTypes: adapter.capabilities?.nodeTypes ?? [],
      edgeConditions: adapter.capabilities?.edgeConditions ?? [],
      observe: adapter.capabilities?.observe ?? false,
    })),
  )

  // —— 多项目（Plan 5 激活制）：列表只读、切换走显式 POST。GET 无磁盘
  // 副作用；注册表仅内存追加（append-only，见下方重扫）。
  // 激活状态是 server 全局的（多标签页共享）——本地单用户可接受，README 记录。
  // 主根恒在首位（它最先注册，id 冲突时压掉同名候选），其余按 id 排序；
  // valid = pipelines/ 或 .caesarflow/ 任一存在（编排标记或监控标记）——
  // 监控-only 根（observe 未 deploy）也是合法项目，前端据此在切换器标记。
  app.get('/api/projects', async () => {
    // projectsDir 重扫（Plan 6 observe 免摩擦注册）：observe 装完浏览器刷新
    // 即见新项目，注册窗口绝不要求重启 server。合并纪律与启动播种一致：
    // 按 id 去重先到先得（主根与既有注册者恒胜，扫描结果只增不改），
    // 新增根追加进 Map（响应顺序仍由下方"主根首位 + 其余按 id 排序"决定）。
    // 同步 fs：成本一次 readdir，无需异步；扫描失败返回 [] 无副作用
    // （scanProjectRoots 容错契约）。
    //
    // append-only 是有意取舍（墓碑声明）：目录改名/删除后，旧 entry 以
    // valid:false（标记目录已不在，hasProjectMarker 为假）驻留注册表，
    // 切换器里表现为一个带"无 pipelines"后缀的死选项——本地工具的外观
    // 问题，不实现惰性剔除（剔除要引入"上次扫描集 diff"状态与注册来源
    // 追踪，复杂度远超收益）；误注册由用户重启 server 自愈。
    if (opts.projectsDir !== undefined) {
      for (const p of scanProjectRoots(opts.projectsDir)) {
        const id = basename(p)
        if (!projects.has(id)) projects.set(id, p)
      }
    }
    const toDTO = (id: string, path: string): { id: string; path: string; valid: boolean } => ({
      id,
      path,
      // 与 scanProjectRoots 共用一份标记语义（adapters hasProjectMarker）：
      // pipelines/ 或 .caesarflow/ 以**目录**形态存在——同名文件占位不算，
      // 否则文件占位根会带着 valid:true 注册、激活后 sessions mkdir 500
      valid: hasProjectMarker(path),
    })
    const mainId = basename(mainRoot)
    return [
      toDTO(mainId, mainRoot),
      ...[...projects.entries()]
        .filter(([id]) => id !== mainId)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, path]) => toDTO(id, path)),
    ]
  })

  /**
   * 激活互斥链：activate 的切换是异步多步的（await watcher.close() 是挂起点），
   * 两个并发 activate 在此交错会双双拿到同一个旧 watcher 并各自 close（双重
   * 关闭），随后先后创建各自的新 watcher——先创建者被后创建者覆盖引用而永久
   * 泄漏：泄漏的 watcher 继续摄取旧根会话（跨根污染新根列表），onClose 只关
   * 引用上的最后一个，泄漏句柄还会挂住优雅停机。因此把每次切换包成 work 排进
   * 链尾（`.then(work, work)`：无论上一次成败都接续），同一时刻最多一个切换
   * 在途，并发调用排队执行而非拒绝。链本身恒 fulfill（拒绝被吞掉）——否则
   * 最后一次失败的切换若无后续请求跟随，就是悬挂的 unhandledRejection。
   */
  let activation: Promise<unknown> = Promise.resolve()

  // 切换激活根。守卫顺序：非法 id（分隔符/..）400 → 未注册 404 → 幂等短路。
  // 分隔符/穿越守卫 + 注册表查找是双保险：注册表 id 恒为纯目录名，Map.get
  // 只做精确匹配、本就拒绝模糊路径——守卫的价值不在安全兜底（那是注册表的
  // 职责），而在坏 id 于触碰任何状态前以 400 快速失败，给出与"未注册"（404）
  // 不同的明确语义。短路判定放在互斥段内：排队等待期间激活根可能已被先入队
  // 的切换改变，到达时再判定才不会漏切。
  //
  // 切换序列：停旧 watcher（不再摄取旧根）→ 换根 → reset 清内存态（runs+偏移，
  // listeners 保留——SSE 客户端不掉线，旧 id 404、新根事件才推送）→ 全量重放
  // 新根 → 起新 watcher。任一步失败即回滚到原根（activeRoot/store/watcher
  // 三者还原）再以 500 抛出——半切换态（根已前移但 watcher/store 半残）绝不
  // 对外暴露；回滚完成后重试是安全的（幂等短路不再掩盖残态）。
  app.post<{ Params: { id: string } }>('/api/projects/:id/activate', async (req) => {
    const id = req.params.id
    // 注册表 id 恒为纯目录名：含分隔符或 .. 的一律 400，绝不触碰文件系统
    // （与 :name/:id 守卫同纪律）
    if (id.includes('/') || id.includes('\\') || id.includes('..')) {
      throw new HttpError(400, 'invalid project id')
    }
    const target = projects.get(id)
    if (target === undefined) throw new HttpError(404, 'project not found')

    const switchRoot = async (): Promise<{ ok: true; id: string }> => {
      // 到达互斥段时再判定幂等（排队期间 activeRoot 可能已变）
      if (target === activeRoot) return { ok: true, id }
      const previousRoot = activeRoot
      const previousWatcher = sessionsWatcher
      try {
        await previousWatcher.close()
        activeRoot = target
        sessionsStore.reset()
        sessionsStore.reloadFromDisk(activeRoot)
        sessionsWatcher = watchSessions(activeRoot)
        return { ok: true, id }
      } catch (err) {
        // 失败回滚：close 已发生且不可逆（旧 watcher 已死、必须弃用），再补
        // 一次 close 兜底半关状态（对已 close 的 watcher 再 close 立即完成），
        // 确保任何失败路径都不留未关句柄。原根在注册表内必有、其 sessions
        // 目录此前可读，回滚各步预期成功；若回滚自身抛错（外部干扰盘上状态），
        // 该错误顶替原错误收敛为 500，但 500 语义不变，重试仍会再做一次完整
        // 尝试（activeRoot 尚未前移到失败目标）。
        await previousWatcher.close().catch(() => {})
        activeRoot = previousRoot
        sessionsStore.reset()
        sessionsStore.reloadFromDisk(previousRoot)
        sessionsWatcher = watchSessions(previousRoot)
        throw err
      }
    }
    const result = activation.then(switchRoot, switchRoot)
    activation = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  })

  // 列表：readdir 逐个解析（读侧不校验、不阻断——valid:false + 文件名兜底
  // name 让 UI 能展示坏文件并引导修复）；按文件名排序保证响应稳定。
  // statSync().isFile() 过滤目录：同名目录（dir.cf.yaml/）会触发 EISDIR，直接忽略。
  // valid 时附带 nodes/targets（节点数与目标列表，UI 列表卡片展示）；
  // invalid 保持 { file, name, valid } 稀疏形态——键的缺省即"解析失败"信号
  app.get('/api/pipelines', async () => {
    if (!existsSync(pipelinesDir())) return []
    const files = readdirSync(pipelinesDir())
      .filter((f) => f.endsWith('.cf.yaml'))
      .filter((f) => statSync(join(pipelinesDir(), f)).isFile())
      .sort()
    return files.map((file) => {
      const loaded = loadPipeline(readFileSync(join(pipelinesDir(), file), 'utf8'))
      if (loaded.ok) {
        return {
          file,
          name: loaded.pipeline.name,
          // description 缺省省键（响应 JSON 往返恒等，前端 optional 判存）
          ...(loaded.pipeline.description === undefined ? {} : { description: loaded.pipeline.description }),
          valid: true,
          nodes: loaded.pipeline.nodes.length,
          targets: [...loaded.pipeline.targets],
        }
      }
      return { file, name: file.replace(/\.cf\.yaml$/, ''), valid: false }
    })
  })

  // 单个：返回原文与解析出的 name（坏文件时兜底为 URL 名）——UI 编辑器
  // 需要原文与标题分置
  app.get<{ Params: { name: string } }>('/api/pipelines/:name', async (req) => {
    guardName(req.params.name)
    const text = requirePipelineFile(req.params.name)
    const loaded = loadPipeline(text)
    return {
      yaml: text,
      name: loaded.ok ? loaded.pipeline.name : req.params.name,
      revision: contentRevision(text),
    }
  })

  // 保存：先 loadPipeline（YAML 语法 + schema + 图三类全拦）再落盘——
  // 拒绝把非法 DSL 写进用户项目；盘上永远是合法或原样不变
  app.put<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name', async (req) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { yaml?: unknown; baseRevision?: unknown }
    if (typeof body.yaml !== 'string') {
      throw new HttpError(400, 'body must include a string "yaml" field')
    }
    if (body.baseRevision !== undefined && typeof body.baseRevision !== 'string') {
      throw new HttpError(400, 'baseRevision must be a string')
    }
    const file = join(pipelinesDir(), `${req.params.name}.cf.yaml`)
    if (body.baseRevision !== undefined) {
      const currentYaml = requirePipelineFile(req.params.name)
      const currentRevision = contentRevision(currentYaml)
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
    // 首次写入（pipelines 目录尚不存在）也能成功——手工新建 pipeline 的入口
    mkdirSync(pipelinesDir(), { recursive: true })
    writeFileSync(file, body.yaml)
    return { ok: true }
  })

  // 创建：body { name, yaml?, template? }。内容三选一——yaml（原文）/
  // template（内置模板实例化，name 替换为 body.name）/ 都缺省（最小骨架）；
  // yaml 与 template 互斥。守卫顺序——name 缺失/非法 400（穿越路径绝不触碰
  // 文件系统）→ yaml 类型 400 → 互斥 400 → 未知模板 400 → 冲突 409 → DSL
  // 校验 422 → 一致性 422 → 落盘 201。与 PUT 同纪律：先 loadPipeline 再写盘
  // （盘上永远是合法 DSL）。yaml 内 name 字段必须与 body.name 一致——文件名
  // 与 DSL name 永远对齐；template/skeleton 路径的 name 由 body.name 生成，
  // 天然通过该检查。422 复用 diff/deploy 的 invalid-dsl 判别载荷形状。
  app.post<{ Body: unknown }>('/api/pipelines', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; yaml?: unknown; template?: unknown }
    if (typeof body.name !== 'string') {
      throw new HttpError(400, 'body must include a string "name" field')
    }
    guardName(body.name)
    if (body.yaml !== undefined && typeof body.yaml !== 'string') {
      throw new HttpError(400, 'yaml must be a string')
    }
    if (body.yaml !== undefined && body.template !== undefined) {
      throw new HttpError(400, 'provide either yaml or template, not both')
    }
    let text: string
    if (body.template !== undefined) {
      if (typeof body.template !== 'string' || !(body.template in BUILTIN_PIPELINES)) {
        throw new HttpError(400, 'unknown template')
      }
      // 深拷贝内置表条目（deep-freeze，克隆体不含冻结对象）并替换 name——
      // 共享常量绝不被触碰（与 cli init 的 buildPipelineYaml 同一套约定）
      const pipeline: Pipeline = structuredClone(BUILTIN_PIPELINES[body.template])
      pipeline.name = body.name
      text = stringify(pipeline)
    } else if (typeof body.yaml === 'string') {
      text = body.yaml
    } else {
      text = skeletonYaml(body.name)
    }
    const file = join(pipelinesDir(), `${body.name}.cf.yaml`)
    if (existsSync(file)) throw new HttpError(409, 'pipeline already exists')
    const loaded = loadPipeline(text)
    if (!loaded.ok) {
      throw new HttpError(422, loaded.error, { status: 'invalid-dsl', error: loaded.error })
    }
    if (loaded.pipeline.name !== body.name) {
      const message = 'yaml name does not match "name"'
      throw new HttpError(422, message, { status: 'invalid-dsl', error: message })
    }
    // 首次创建（pipelines 目录尚不存在）也能成功
    mkdirSync(pipelinesDir(), { recursive: true })
    writeFileSync(file, text)
    return reply.code(201).send({ file: `pipelines/${body.name}.cf.yaml`, name: body.name })
  })

  // 删除：不做回收站（v1）。name 守卫在前；缺失 → 404；同名目录（不可删的
  // 非法形态）→ 400 而非 EISDIR 500；成功 → 204 无响应体
  app.delete<{ Params: { name: string } }>('/api/pipelines/:name', async (req, reply) => {
    guardName(req.params.name)
    const file = join(pipelinesDir(), `${req.params.name}.cf.yaml`)
    if (!existsSync(file)) throw new HttpError(404, 'pipeline not found')
    if (!statSync(file).isFile()) throw new HttpError(400, 'not a file')
    rmSync(file)
    return reply.code(204).send()
  })

  // 校验（DSL-only，只读）：形状 + 图语义；ok:false 也是"校验结论"，200 下发
  // （请求本身没错）。不含 checkTemplates——模板存在性属 deploy 闸门，
  // ghost 模板 yaml 必须在此通过。
  // 草稿校验：body.yaml 为非空字符串时直接校验该文本（画布编辑防抖链路——
  // 未落盘的草稿也能拿到结论，盘上文件不被触碰）；缺省/空串回退盘上文件
  // （无请求体的旧契约不变）。yaml 类型非法 → 400。
  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/validate', async (req) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { yaml?: unknown }
    if (body.yaml !== undefined && typeof body.yaml !== 'string') {
      throw new HttpError(400, 'yaml must be a string')
    }
    const text = typeof body.yaml === 'string' && body.yaml !== ''
      ? body.yaml
      : requirePipelineFile(req.params.name)
    const loaded = loadPipeline(text)
    return loaded.ok ? { ok: true, warnings: loaded.warnings } : { ok: false, error: loaded.error }
  })

  // 部署预览（只读）：planDeploy 编排 targets 校验 → 模板闸门 → compile + diff，
  // 零落盘。loader warnings（孤儿节点等非阻断问题）随 200 载荷透传，与 cli
  // deploy 语义一致。错误状态（invalid-dsl/invalid-targets/missing-templates）
  // → 422 判别载荷原样下发；planned/unchanged → 200 { plans, warnings }（DTO
  // 裁剪）。compile 抛错（路径安全闸门等）不经 catch——冒泡至
  // setErrorHandler → 500 { error }
  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/diff', async (req, reply) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { targets?: unknown }
    const targets = parseTargets(body.targets)
    const { pipeline, warnings } = requirePipeline(req.params.name)
    const result = planDeploy(activeRoot, pipeline, targets ?? pipeline.targets)
    if (result.status === 'planned' || result.status === 'unchanged') {
      return { plans: result.plans.map(toPlanDTO), warnings, fingerprint: deploymentFingerprint(activeRoot, req.params.name, result.plans) }
    }
    return reply.code(422).send(result)
  })

  // 部署执行（写盘）：REST 无交互确认，前端先 diff 后带 confirm:true 调用；
  // confirm 缺失/false 一律 400（要求的工作不发生）。planned → executePlans
  // （唯一写盘入口，覆盖前自动备份）；unchanged → 空结果 + 标记，不重复写盘；
  // loader warnings 随 200 载荷透传（与 cli deploy 语义一致）。
  // compile 抛错 → 500 { error }（同 diff）
  app.post<{ Params: { name: string }; Body: unknown }>('/api/pipelines/:name/deploy', async (req, reply) => {
    guardName(req.params.name)
    const body = (req.body ?? {}) as { confirm?: unknown; targets?: unknown; fingerprint?: unknown }
    if (body.confirm !== true) throw new HttpError(400, 'deploy requires confirm: true')
    const targets = parseTargets(body.targets)
    const { pipeline, warnings } = requirePipeline(req.params.name)
    const result = planDeploy(activeRoot, pipeline, targets ?? pipeline.targets)
    if ((result.status === 'planned' || result.status === 'unchanged') &&
        body.fingerprint !== deploymentFingerprint(activeRoot, req.params.name, result.plans)) {
      throw new HttpError(409, '部署内容已变化，请重新生成预览')
    }
    if (result.status === 'planned') {
      return { results: executePlans(activeRoot, result.plans), warnings }
    }
    if (result.status === 'unchanged') {
      return { results: [], unchanged: true, warnings }
    }
    return reply.code(422).send(result)
  })

  // —— 技能 CRUD（Plan 6 Task 4，web 技能库的数据面）：全部作用于激活根。
  // 解析完全复用 adapters（listLocalSkills / parseSkillMarkdown / BUILTIN_SKILLS
  // 与 compile/deploySkills 同一套约定），server 只做 HTTP 形状。
  //
  // 本地覆盖内置是"编译读侧"的行为（resolveSkillContent 先本地后内置）；写侧
  // 纪律更严：POST 禁止创建与内置同名的本地技能——显式冲突优于隐式遮蔽，
  // 创建成功即意味着"这是纯本地技能"。而 PUT/DELETE 对"本地与内置同名"的
  // 既有盘面（用户手工放置）按本地处理——文件既已存在，操作对象就是它。
  //
  // 与 pipelines 的形态差异：技能条目单位是"目录 + SKILL.md"（pipeline 是
  // 单文件）。删除即整目录 rmSync；杂散的非目录占位对 GET/PUT/DELETE 不可见
  // （skills/<name>/SKILL.md 不存在 → 与"皆无"同路，且 listLocalSkills 的
  // 目录过滤同样跳过它），仅 POST 给出 400 not a directory——把 mkdirSync
  // 潜在的 EEXIST 500 收敛为明确语义（pipelines 的 not-a-file 守卫在此的
  // 镜像：那边是"文件名被目录占用"，这边是"目录名被文件占用"）。

  // 列表：内置表全量 + 本地（listLocalSkills 已过滤非目录/不安全名并排序），
  // 同名本地覆盖内置（与 compile 读侧顺序一致）；最终按 name 排序保证响应
  // 稳定。description 两类来源都必有值：内置表自带，本地经 parseSkillMarkdown
  // 三级回退（frontmatter → 首行 → 名字）兜底，故 DTO 恒含该键。
  // skills 目录缺失时本地为空数组（GET 只读，绝不建目录）。
  app.get('/api/skills', async () => {
    const byName = new Map<string, { name: string; source: 'local' | 'builtin'; description: string }>()
    for (const [name, s] of Object.entries(BUILTIN_SKILLS)) {
      byName.set(name, { name, source: 'builtin', description: s.description })
    }
    for (const name of listLocalSkills(activeRoot)) {
      const text = readFileSync(join(skillsDir(), name, 'SKILL.md'), 'utf8')
      byName.set(name, { name, source: 'local', description: parseSkillMarkdown(text, name).description })
    }
    return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  })

  // 单个：本地返回 SKILL.md 原文（编辑器原文回填，frontmatter 原样保留——
  // 列表 DTO 的 description 才走 parseSkillMarkdown）；内置返回内置表正文
  // （prompt 即内置技能的 markdown 正文，与 resolveSkillContent 读侧一致）；
  // 皆无 → 404。
  app.get<{ Params: { name: string } }>('/api/skills/:name', async (req) => {
    guardSkillName(req.params.name)
    const file = join(skillsDir(), req.params.name, 'SKILL.md')
    if (existsSync(file)) {
      return { name: req.params.name, source: 'local', body: readFileSync(file, 'utf8') }
    }
    // Object.hasOwn 而非 in / 直接索引：ID_PATTERN 合法的 'constructor' 等
    // 继承属性名会被原型链查找误判为内置（GET 误 200、POST 误 409）
    const builtin = Object.hasOwn(BUILTIN_SKILLS, req.params.name) ? BUILTIN_SKILLS[req.params.name] : undefined
    if (builtin !== undefined) {
      return { name: req.params.name, source: 'builtin', body: builtin.prompt }
    }
    throw new HttpError(404, `skill not found: ${req.params.name}`)
  })

  // 创建本地技能：name 类型/守卫 → body 类型 → 内置同名 409（创建期禁止
  // 遮蔽内置）→ 非目录占位 400 → 本地已存在 409 → 落盘 201。body 原样写入
  // （不做 frontmatter 校验——parseSkillMarkdown 容错已定，写入即合法）；
  // skills 目录缺失时 mkdir 递归补建（写路由建目录与 pipelines PUT 同纪律，
  // GET 只读不建）。
  app.post<{ Body: unknown }>('/api/skills', async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; body?: unknown }
    if (typeof body.name !== 'string') {
      throw new HttpError(400, 'body must include a string "name" field')
    }
    guardSkillName(body.name)
    if (typeof body.body !== 'string') throw new HttpError(400, 'body must be a string')
    if (Object.hasOwn(BUILTIN_SKILLS, body.name)) {
      throw new HttpError(409, 'skill name conflicts with a builtin skill')
    }
    const dir = join(skillsDir(), body.name)
    if (existsSync(dir) && !statSync(dir).isDirectory()) {
      throw new HttpError(400, 'not a directory')
    }
    const file = join(dir, 'SKILL.md')
    if (existsSync(file)) throw new HttpError(409, 'skill already exists')
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, body.body)
    return reply.code(201).send({ file: `${LOCAL_SKILLS_DIR}/${body.name}/SKILL.md`, name: body.name })
  })

  // 更新（仅本地）：本地 SKILL.md 存在才可写；不存在但名字命中内置表 →
  // 400 只读（内置技能没有盘面文件，无"本地"可改）；皆无 → 404。body 原样
  // 写回——skill 正文是自由 markdown，无 loadPipeline 式的合法性闸门。
  app.put<{ Params: { name: string }; Body: unknown }>('/api/skills/:name', async (req) => {
    guardSkillName(req.params.name)
    const body = (req.body ?? {}) as { body?: unknown }
    if (typeof body.body !== 'string') throw new HttpError(400, 'body must be a string')
    const file = join(skillsDir(), req.params.name, 'SKILL.md')
    if (!existsSync(file)) {
      if (Object.hasOwn(BUILTIN_SKILLS, req.params.name)) throw new HttpError(400, 'builtin skills are read-only')
      throw new HttpError(404, `skill not found: ${req.params.name}`)
    }
    writeFileSync(file, body.body)
    return { ok: true }
  })

  // 删除（仅本地）：整目录 rmSync（skills/<name>/ 是自包含单元）。内置 →
  // 400 只读；皆无 → 404；成功 → 204 无响应体。判定基准与列表/读取一致
  // （SKILL.md 存在即本地技能），目录里的其余杂散文件随整目录一并清除。
  app.delete<{ Params: { name: string } }>('/api/skills/:name', async (req, reply) => {
    guardSkillName(req.params.name)
    const dir = join(skillsDir(), req.params.name)
    if (!existsSync(join(dir, 'SKILL.md'))) {
      if (Object.hasOwn(BUILTIN_SKILLS, req.params.name)) throw new HttpError(400, 'builtin skills are read-only')
      throw new HttpError(404, `skill not found: ${req.params.name}`)
    }
    rmSync(dir, { recursive: true })
    return reply.code(204).send()
  })

  // —— 技能部署（Plan 6 Task 7，web 技能库「部署到 targets」的数据面）：——
  // 与 pipelines deploy 的 confirm 纪律差异（这里无 confirm 门槛）是有意为之：
  // 1. 无 pipeline 语义参与——产物只是 standalone markdown 的机械转换（无 DSL
  //    校验/模板闸门/diff 预览可省），不存在"部署半成品"的风险面；
  // 2. 误部署可回滚——覆盖已有文件前 deployFiles 自动备份到 .caesarflow/backup/
  //    （与 pipeline 产物共用同一条备份/回滚通道，cli rollback 原样可用）；
  // 3. 纯增量——只写本地技能产物（内置技能不落盘），绝不触碰项目其他文件。
  // 因此前端一次调用直接 plan → execute；targets 缺省 = 全部已知 CLI（与 cli
  // observe 缺省语义一致，planSkillsDeploy 以空数组表达该语义）；unknown
  // target → 422 invalid-targets 判别载荷（与 pipelines diff 的形状一致）。
  app.post<{ Body: unknown }>('/api/skills/deploy', async (req) => {
    const body = (req.body ?? {}) as { targets?: unknown; skills?: unknown }
    const targets = parseTargets(body.targets) ?? []
    const selection = body.skills === undefined ? undefined : validateSkillDeploySelection(activeRoot, body.skills)
    if (selection !== undefined && 'error' in selection) throw new HttpError(selection.status, selection.error)
    const planned = planSkillsDeploy(activeRoot, targets, selection === undefined ? {} : { only: selection.names })
    if (planned.status === 'invalid-targets') {
      throw new HttpError(422, planned.error, planned)
    }
    if (planned.status === 'unchanged') {
      return { results: [], unchanged: true }
    }
    return { results: executePlans(activeRoot, planned.plans), warnings: [] }
  })

  // 会话列表：按 startedAt 降序（最近开始在前）的 summary DTO——不含
  // events 大数组，全量事件由 :id / SSE 按需拉取
  app.get('/api/sessions', async () => {
    return sessionsStore.list().map(toSessionSummary)
  })

  // 增量事件页：cursor 是稳定追加时间线中的偏移；旧 :id 全量详情保持不变。
  app.get<{ Params: { id: string }; Querystring: { cursor?: string; limit?: string } }>(
    '/api/sessions/:id/events',
    async (req) => {
      guardSessionId(req.params.id)
      const run = sessionsStore.get(req.params.id)
      if (run === undefined) throw new HttpError(404, 'session not found')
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

  // 单会话完整状态：含 events 时间线（画布重放/详情页用）；未知 id → 404
  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req) => {
    guardSessionId(req.params.id)
    const run = sessionsStore.get(req.params.id)
    if (run === undefined) throw new HttpError(404, 'session not found')
    return run
  })

  // 旧客户端仍接收快照；delta=1 在初始快照之后按游标推送。
  app.get<{ Params: { id: string }; Querystring: { delta?: string } }>('/api/sessions/:id/stream', async (req, reply) => {
    guardSessionId(req.params.id)
    if (sessionsStore.get(req.params.id) === undefined) {
      throw new HttpError(404, 'session not found')
    }
    reply.hijack()
    const raw = reply.raw
    sseClients.add(raw)
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    // 客户端半途断开后仍可能有迟到的 notify 写入——吞掉写入错误，绝不外溢
    raw.on('error', () => {})
    const stream = streamSession(raw, () => sessionsStore.get(req.params.id), req.query.delta === '1')
    const onUpdate = (updatedId: string): void => {
      if (updatedId === req.params.id) stream.send()
    }
    sessionsStore.onUpdate(onUpdate)
    req.raw.on('close', () => {
      stream.close()
      sessionsStore.offUpdate(onUpdate)
      sseClients.delete(raw)
      raw.end()
    })
    stream.send()
  })

  // SSE 全局会话列表流：与 per-id 流同构（hijack/心跳/preClose 终结），但
  // 每次 store.onUpdate 都重推**整份列表快照**（忽略回调的会话 id）。快照
  // 而非增量——客户端随时中途接入（新开标签页/断线重连/项目切换后 remount），
  // 无需补发历史即可拿到与 GET /api/sessions 同形的一致列表；列表规模
  // （数十条 summary）下全量重推远比增量协议（增/删/改 diff）简单可靠。
  // 无 id 参数：404 守卫不适用，空列表也是合法快照（新项目首连即空）。
  app.get('/api/sessions/stream', async (req, reply) => {
    reply.hijack()
    const raw = reply.raw
    sseClients.add(raw)
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    raw.on('error', () => {})
    const send = (): void => {
      // preClose/end 终结连接后仍可能有迟到的 notify——writableEnded 时
      // 短路，避免 write-after-end（上方 error 监听已兜底，此处纯防御）
      if (raw.writableEnded) return
      raw.write(`data: ${JSON.stringify(sessionsStore.list().map(toSessionSummary))}\n\n`)
    }
    // 列表快照对"哪个会话变了"不感兴趣——任何变更都意味着列表可能已过期
    const onUpdate = (_updatedId: string): void => send()
    sessionsStore.onUpdate(onUpdate)
    const heartbeat = setInterval(() => raw.write(': ping\n\n'), 15_000)
    req.raw.on('close', () => {
      clearInterval(heartbeat)
      sessionsStore.offUpdate(onUpdate)
      sseClients.delete(raw)
      raw.end()
    })
    send()
  })

  return app
}
