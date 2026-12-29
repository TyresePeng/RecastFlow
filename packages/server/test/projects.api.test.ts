/**
 * @file 多项目（激活制）REST 集成测试：projects 注册表 + activate 切换 +
 * watcher 跟随。fixture：三个独立 tmpdir 项目根——A 主根（pipelines +
 * sessions）、B 候选根（不同 pipeline + 不同 session）、C 候选根（无
 * pipelines，valid:false 形状断言用）。核心断言：activate 后一切路由
 * （pipelines / sessions / 详情）读新根；watcher 必须跟到新根——真实写盘 →
 * chokidar 增量摄取 → 列表出现新会话（awaitWriteFinish 有稳定窗口，轮询
 * 重试，仿 sse.test.ts）。另覆盖两类切换健壮性：并发 activate 必须排队
 * 串行（挂起点交错会泄漏 watcher 并跨根污染列表）与切换半途失败的回滚
 * （旧根数据可访问、修复后重试可成功）。
 *
 * 句柄纪律：每个用例把 server 赋给模块级 server 变量，afterEach 统一
 * close——activate 会创建/替换 chokidar watcher，不关就是残留句柄（挂住
 * 进程退出，也掩盖 watcher 泄漏回归）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'
import { buildServer } from '../src/server.js'

let rootA: string
let rootB: string
let rootC: string
let server: FastifyInstance | undefined

const SESSIONS_DIR = (root: string): string => join(root, '.caesarflow', 'sessions')

const SESSION_START = (ts: number, pipeline: string): string =>
  JSON.stringify({ ts, event: 'session_start', pipeline, cli: 'claude-code' })
const NODE_START = (ts: number, node: string): string =>
  JSON.stringify({ ts, event: 'node_start', node })

function seedManifest(root: string, name: string): void {
  const dir = join(root, 'pipelines', 'generated')
  mkdirSync(dir, { recursive: true })
  const manifest = compilePipelineManifest({
    apiVersion: 'caesarflow/v1', name, targets: ['claude-code'],
    nodes: [{ id: 'review', type: 'gate', mode: 'human' }],
  })
  writeFileSync(join(dir, `${name}.manifest.json`), formatPipelineManifest(manifest))
}

beforeEach(() => {
  rootA = mkdtempSync(join(tmpdir(), 'cf-proj-a-'))
  rootB = mkdtempSync(join(tmpdir(), 'cf-proj-b-'))
  rootC = mkdtempSync(join(tmpdir(), 'cf-proj-c-'))
  // A：主根，pipelines + sessions 双备（activate 前列表有数据可断言）
  seedManifest(rootA, 'alpha')
  mkdirSync(SESSIONS_DIR(rootA), { recursive: true })
  writeFileSync(join(SESSIONS_DIR(rootA), 'sa.jsonl'), [SESSION_START(1, 'alpha-flow'), NODE_START(2, 'plan')].join('\n'))
  // B：候选根，不同 pipeline + 不同 session（activate 后数据源必须换成 B）
  seedManifest(rootB, 'beta')
  mkdirSync(SESSIONS_DIR(rootB), { recursive: true })
  writeFileSync(join(SESSIONS_DIR(rootB), 'sb.jsonl'), [SESSION_START(1, 'beta-flow'), NODE_START(2, 'impl')].join('\n'))
  // C：候选根但不建 pipelines/ 目录（valid:false）
})

afterEach(async () => {
  if (server) await server.close().catch(() => {})
  server = undefined
  for (const r of [rootA, rootB, rootC]) rmSync(r, { recursive: true, force: true })
})

describe('GET /api/projects', () => {
  it('rejects a scoped session link after activation changes to a root with the same session ID', async () => {
    writeFileSync(join(SESSIONS_DIR(rootB), 'sa.jsonl'), SESSION_START(2, 'beta-flow'))
    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const url = '/api/sessions/sa'
    const scope = `?projectId=${encodeURIComponent(basename(rootA))}`
    expect((await server.inject(`${url}${scope}`)).json().pipeline).toBe('alpha-flow')
    expect((await server.inject({ method: 'POST', url: `/api/projects/${basename(rootB)}/activate` })).statusCode).toBe(200)
    for (const suffix of ['', '/events', '/stream']) expect((await server.inject(`${url}${suffix}${scope}`)).statusCode).toBe(404)
    expect((await server.inject(url)).json().pipeline).toBe('beta-flow')
  })
  it('lists only the main root when no projects option is given (single-root regression)', async () => {
    server = buildServer({ projectRoot: rootA })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([{ id: basename(rootA), path: rootA, valid: true }])
  })

  it('lists main root first, extra roots sorted by id, valid reflecting pipelines/ presence', async () => {
    // 故意乱序传入：响应顺序由 server 决定（主根在前，其余按 id 排序）
    server = buildServer({ projectRoot: rootA, projects: [rootC, rootB] })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { id: basename(rootA), path: rootA, valid: true },
      { id: basename(rootB), path: rootB, valid: true },
      { id: basename(rootC), path: rootC, valid: false },
    ])
  })

  it('skips non-existent project paths (never registered)', async () => {
    server = buildServer({ projectRoot: rootA, projects: [rootC, join(rootC, 'ghost')] })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json().map((p: { id: string }) => p.id)).toEqual([basename(rootA), basename(rootC)])
  })

  it('resolves id conflicts first-wins; the main root always wins its own id', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cf-proj-dup-'))
    try {
      const first = join(parent, 'one', 'dup')
      const second = join(parent, 'two', 'dup')
      for (const p of [first, second]) mkdirSync(join(p, 'pipelines'), { recursive: true })
      // 与主根同名的影子项目：注册顺序在主根之后，必须被丢弃
      const shadow = join(rootC, basename(rootA))
      mkdirSync(join(shadow, 'pipelines'), { recursive: true })

      server = buildServer({ projectRoot: rootA, projects: [shadow, second, first] })
      const res = await server.inject({ method: 'GET', url: '/api/projects' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as Array<{ id: string; path: string }>
      // shadow 被主根压掉；second 先于 first 注册（数组顺序），dup 只出现一次
      expect(body.map((p) => p.id)).toEqual([basename(rootA), 'dup'])
      expect(body.find((p) => p.id === 'dup')?.path).toBe(second)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('marks a registry root whose marker is a same-named file invalid:false (marker must be a directory)', async () => {
    // 标记形状纪律：同名**文件**占位（误配置）不算标记——注册照常（路径
    // 存在），但 valid:false 让前端在切换器标注"无 pipelines"，而不是
    // valid:true 把用户引向一个激活后 watchSessions mkdir 即 500 的根
    writeFileSync(join(rootC, 'pipelines'), 'file, not a dir')
    server = buildServer({ projectRoot: rootA, projects: [rootC] })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { id: basename(rootA), path: rootA, valid: true },
      { id: basename(rootC), path: rootC, valid: false },
    ])
  })

  it('marks .recastflow-only roots valid through the static registry (observe-only projects are legitimate)', async () => {
    // observe 未 deploy 的根只有监控标记（.caesarflow/）没有 pipelines/——
    // 它是合法项目，valid 不得标 false（否则切换器把它标记为"无效"误导用户）
    mkdirSync(join(rootC, '.caesarflow'), { recursive: true })
    server = buildServer({ projectRoot: rootA, projects: [rootC] })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { id: basename(rootA), path: rootA, valid: true },
      { id: basename(rootC), path: rootC, valid: true },
    ])
  })
})

describe('projectsDir rescan (observe 免重启注册)', () => {
  it('seeds the registry from projectsDir at startup (activate works before any GET)', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cf-proj-seed-'))
    try {
      const seeded = join(parent, 'seeded')
      mkdirSync(join(seeded, '.caesarflow'), { recursive: true })
      server = buildServer({ projectRoot: rootA, projectsDir: parent })
      // 未经任何 GET 直接 activate：注册表在启动时就已完整（与既往"cli 预扫描
      // 传数组"的启动形态对齐，API-only 使用方不依赖先 GET）
      const act = await server.inject({ method: 'POST', url: '/api/projects/seeded/activate' })
      expect(act.statusCode).toBe(200)
      expect(act.json()).toEqual({ ok: true, id: 'seeded' })
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('picks up a .recastflow-only subdir created after startup without restart, activates it, and the sessions watcher follows', { timeout: 15000 }, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cf-proj-rescan-'))
    try {
      server = buildServer({ projectRoot: rootA, projectsDir: parent })

      // observe 语义：只落 .caesarflow/ 标记（无 pipelines/）——服务启动后
      // 才出现，模拟「ui 已在跑、用户另开终端 recastflow observe」
      const observed = join(parent, 'observed')
      mkdirSync(join(observed, '.caesarflow'), { recursive: true })

      // 不重启：下一次 GET 即出现新根（valid:true——监控-only 根也是合法项目）
      const res = await server.inject({ method: 'GET', url: '/api/projects' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual([
        { id: basename(rootA), path: rootA, valid: true },
        { id: 'observed', path: observed, valid: true },
      ])

      // activate 新根走既有路径（注册表查找 + 互斥切换，无 pipelines 也能激活）
      const act = await server.inject({ method: 'POST', url: '/api/projects/observed/activate' })
      expect(act.statusCode).toBe(200)
      expect(act.json()).toEqual({ ok: true, id: 'observed' })

      // sessions watcher 已切到新根：真实写盘 → 增量摄取 → 列表出现新会话
      // （轮询仿既有 activate watcher 跟随测试：首写可能落在 chokidar 初始化
      // 窗口，重写触发 'change' 事件自愈）
      const file = join(observed, '.caesarflow', 'sessions', 'so.jsonl')
      const content = [SESSION_START(1, 'observed-flow'), NODE_START(2, 'plan')].join('\n')
      const deadline = Date.now() + 10_000
      let seen = false
      while (!seen && Date.now() < deadline) {
        writeFileSync(file, content)
        const roundEnd = Date.now() + 500
        while (Date.now() < roundEnd) {
          const r = await server.inject({ method: 'GET', url: '/api/sessions' })
          if ((r.json() as Array<{ id: string }>).some((s) => s.id === 'so')) {
            seen = true
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
      expect(seen).toBe(true)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('does not rescan when projectsDir is absent (static registry regression)', async () => {
    // projectsDir 未传时行为与既往版本完全一致：磁盘上后出现的新根不被
    // 静态注册表自动发现——重扫是显式 opt-in，不是全局副作用
    mkdirSync(join(rootC, '.caesarflow'), { recursive: true })
    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const res = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(res.statusCode).toBe(200)
    expect(res.json().map((p: { id: string }) => p.id)).toEqual([basename(rootA), basename(rootB)])
  })
})

describe('POST /api/projects/:id/activate', () => {
  it('switches every route to the new root: pipelines, session list, detail; stale root session 404s', async () => {
    server = buildServer({ projectRoot: rootA, projects: [rootB] })

    // 切换前：读到的是 A 的数据
    const beforePipes = await server.inject({ method: 'GET', url: '/api/pipelines' })
    expect(beforePipes.json().map((p: { name: string }) => p.name)).toEqual(['alpha'])
    const beforeSessions = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect(beforeSessions.json().map((s: { id: string }) => s.id)).toEqual(['sa'])

    const id = basename(rootB)
    const act = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(act.statusCode).toBe(200)
    expect(act.json()).toEqual({ ok: true, id })

    // 切换后：pipelines / 会话列表 / 详情全部指向 B；A 的会话 404
    const pipes = await server.inject({ method: 'GET', url: '/api/pipelines' })
    expect(pipes.json().map((p: { name: string }) => p.name)).toEqual(['beta'])
    const sessions = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect(sessions.json().map((s: { id: string }) => s.id)).toEqual(['sb'])
    const detail = await server.inject({ method: 'GET', url: '/api/sessions/sb' })
    expect(detail.statusCode).toBe(200)
    expect(detail.json().pipeline).toBe('beta-flow')
    const stale = await server.inject({ method: 'GET', url: '/api/sessions/sa' })
    expect(stale.statusCode).toBe(404)
    expect(stale.json().error).toBe('session not found')
  })

  it('is idempotent when re-activating the current root (200 without rebuilding the store)', async () => {
    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const id = basename(rootB)
    const first = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(first.statusCode).toBe(200)
    const again = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual({ ok: true, id })
    // 幂等路径不得破坏已加载的数据
    const sessions = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect(sessions.json().map((s: { id: string }) => s.id)).toEqual(['sb'])
  })

  it('404s for unknown ids and 400s for ids containing traversal segments', async () => {
    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const unknown = await server.inject({ method: 'POST', url: '/api/projects/no-such/activate' })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json().error).toBe('project not found')

    // ../ 经 URL 编码投递：触碰注册表/fs 之前即被 400 拒绝
    const trav = await server.inject({ method: 'POST', url: '/api/projects/..%2F..%2Fevil/activate' })
    expect(trav.statusCode).toBe(400)
    expect(trav.json().error).toBe('invalid project id')
  })

  it('moves the sessions watcher to the new root (disk write after activate shows up in the list)', { timeout: 15000 }, async () => {
    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const id = basename(rootB)
    const act = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(act.statusCode).toBe(200)

    // 激活后向 B 的 sessions 目录写新会话：新 watcher 必须摄取并进入列表。
    // 首次写盘可能落在 chokidar 的 watch 初始化窗口（readdir 扫描之后、
    // fs.watch 订阅生效之前）——该窗口内创建的文件既被 ignoreInitial 抑制
    // 又赶不上事件流，与启动时的同类竞态同构；重写即 'change' 事件，同样
    // 触发增量摄取，构成对竞态的自愈轮询。
    const file = join(SESSIONS_DIR(rootB), 'sbnew.jsonl')
    const content = [SESSION_START(5, 'beta-flow'), NODE_START(6, 'review')].join('\n')
    const deadline = Date.now() + 10_000
    let seen = false
    while (!seen && Date.now() < deadline) {
      writeFileSync(file, content)
      const roundEnd = Date.now() + 500
      while (Date.now() < roundEnd) {
        const res = await server.inject({ method: 'GET', url: '/api/sessions' })
        if ((res.json() as Array<{ id: string }>).some((s) => s.id === 'sbnew')) {
          seen = true
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    expect(seen).toBe(true)
    // 新老会话并存且按 startedAt 降序：sbnew(5) 在 sb(1) 之前
    const final = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect((final.json() as Array<{ id: string }>).map((s) => s.id)).toEqual(['sbnew', 'sb'])
  })

  it('serializes concurrent activations: final state matches the last switch, no cross-root session pollution, no leaked watcher', { timeout: 15000 }, async () => {
    // C 也备一份会话：并发轮询断言需要两个候选根各有可区分的会话集
    mkdirSync(SESSIONS_DIR(rootC), { recursive: true })
    writeFileSync(
      join(SESSIONS_DIR(rootC), 'sc.jsonl'),
      [SESSION_START(1, 'gamma-flow'), NODE_START(2, 'plan')].join('\n'),
    )

    server = buildServer({ projectRoot: rootA, projects: [rootB, rootC] })
    const idB = basename(rootB)
    const idC = basename(rootC)

    // 竞态复现：activate 内 await watcher.close() 是挂起点，并发两次 activate
    // 交错后双方 close 同一个旧 watcher、先完成者创建的新 watcher 被后者覆盖
    // 引用而泄漏（继续摄取旧根会话 → 跨根污染）。多轮投递放大交错概率。
    for (let round = 0; round < 3; round++) {
      const [resB, resC] = await Promise.all([
        server.inject({ method: 'POST', url: `/api/projects/${idB}/activate` }),
        server.inject({ method: 'POST', url: `/api/projects/${idC}/activate` }),
      ])
      expect(resB.statusCode).toBe(200)
      expect(resC.statusCode).toBe(200)
    }

    // 注册表自身不受竞态影响：三条目完整、顺序不变
    const projects = await server.inject({ method: 'GET', url: '/api/projects' })
    expect(projects.statusCode).toBe(200)
    expect(projects.json().map((p: { id: string }) => p.id)).toEqual([basename(rootA), idB, idC])

    // 最终激活根从 pipelines 列表判定（B 有 beta，C 无 pipelines）而非假设
    // 内部排队顺序——断言的是"列表与最终根一致"，与串行化实现解耦
    const pipes = await server.inject({ method: 'GET', url: '/api/pipelines' })
    const finalIsB = (pipes.json() as Array<{ name: string }>).some((p) => p.name === 'beta')
    const finalSessions = finalIsB ? ['sb'] : ['sc']

    // 会话列表只含最终根的会话
    const sessions = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect((sessions.json() as Array<{ id: string }>).map((s) => s.id)).toEqual(finalSessions)

    // 泄漏检测（功能级）：向"非最终根"写新会话——若有旧 watcher 泄漏仍在
    // 摄取，它会进入列表（跨根污染）。首写可能落在泄漏 watcher 的 chokidar
    // 初始化窗口（被 ignoreInitial 抑制又赶不上事件流），循环重写触发
    // 'change' 事件自愈（仿上方 watcher 跟随测试）；轮询 2s 给足摄取时间。
    // 修复后无人监听该根，列表必须保持不变。
    const otherRoot = finalIsB ? rootC : rootB
    const pollutedFile = join(SESSIONS_DIR(otherRoot), 'polluted.jsonl')
    const pollutedContent = [SESSION_START(9, 'polluter'), NODE_START(10, 'x')].join('\n')
    const deadline = Date.now() + 3000
    let polluted = false
    let observed: string[] = []
    while (Date.now() < deadline) {
      writeFileSync(pollutedFile, pollutedContent)
      const res = await server.inject({ method: 'GET', url: '/api/sessions' })
      observed = (res.json() as Array<{ id: string }>).map((s) => s.id)
      if (observed.some((sid) => sid === 'polluted')) {
        polluted = true
        break
      }
      // 重写间隔必须大于 awaitWriteFinish 的 stabilityThreshold（100ms）——
      // 过密重写会让文件永不稳定，事件被稳定窗口永久抑制
      await new Promise((r) => setTimeout(r, 250))
    }
    expect(polluted).toBe(false)
    expect(observed).toEqual(finalSessions)
    // afterEach 的 server.close() 能即刻完成且 vitest 进程无残留句柄挂起，
    // 即证明没有 watcher 泄漏（泄漏的 FSWatcher 会挂住事件循环）。
  })

  it('rolls back to the previous root when a mid-switch failure occurs (500), keeps old data readable, and retry after repair succeeds', { timeout: 15000 }, async () => {
    // 失败注入：把 B 的 .caesarflow/sessions 换成同名**文件**——切换序列
    // reloadFromDisk 对文件 readdirSync 抛 ENOTDIR，此时旧 watcher 已关、
    // activeRoot 已前移、store 已清空（半切换态）。
    rmSync(SESSIONS_DIR(rootB), { recursive: true, force: true })
    writeFileSync(join(rootB, '.caesarflow', 'sessions'), 'not a directory')

    server = buildServer({ projectRoot: rootA, projects: [rootB] })
    const id = basename(rootB)

    const failed = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(failed.statusCode).toBe(500)
    expect(typeof failed.json().error).toBe('string')

    // 回滚断言：旧根（A）数据仍可访问——activeRoot/store 必须还原，
    // 半切换态不得对外暴露（否则幂等短路会掩盖残态，重试恒 200 却数据全空）
    const sessions = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect((sessions.json() as Array<{ id: string }>).map((s) => s.id)).toEqual(['sa'])
    const pipes = await server.inject({ method: 'GET', url: '/api/pipelines' })
    expect((pipes.json() as Array<{ name: string }>).map((p) => p.name)).toEqual(['alpha'])

    // watcher 也还原到旧根：向 A 反复重写新会话必须被摄取（首写可能落在
    // 回滚 watcher 的 chokidar 初始化窗口，重写触发 'change' 自愈，轮询，
    // 仿 watcher 跟随测试）
    const sa2File = join(SESSIONS_DIR(rootA), 'sa2.jsonl')
    const sa2Content = [SESSION_START(3, 'alpha-flow'), NODE_START(4, 'review')].join('\n')
    const deadline = Date.now() + 6000
    let watcherRolledBack = false
    while (!watcherRolledBack && Date.now() < deadline) {
      writeFileSync(sa2File, sa2Content)
      const res = await server.inject({ method: 'GET', url: '/api/sessions' })
      if ((res.json() as Array<{ id: string }>).some((s) => s.id === 'sa2')) {
        watcherRolledBack = true
      } else {
        // 重写间隔必须大于 awaitWriteFinish 的 stabilityThreshold（100ms），
        // 过密重写会让文件永不稳定、事件被抑制
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    expect(watcherRolledBack).toBe(true)

    // 修复 B（同名文件 → 真目录 + 会话）后重试：回滚使 activeRoot 回到 A，
    // 重试是真实切换而非命中幂等短路；成功且数据正确
    rmSync(join(rootB, '.caesarflow', 'sessions'))
    mkdirSync(SESSIONS_DIR(rootB), { recursive: true })
    writeFileSync(
      join(SESSIONS_DIR(rootB), 'sb.jsonl'),
      [SESSION_START(1, 'beta-flow'), NODE_START(2, 'impl')].join('\n'),
    )
    const retry = await server.inject({ method: 'POST', url: `/api/projects/${id}/activate` })
    expect(retry.statusCode).toBe(200)
    expect(retry.json()).toEqual({ ok: true, id })
    const after = await server.inject({ method: 'GET', url: '/api/sessions' })
    expect((after.json() as Array<{ id: string }>).map((s) => s.id)).toEqual(['sb'])
  })
})
