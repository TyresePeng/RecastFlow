/**
 * @file 会话 REST + SSE 流集成测试。REST 形状用 fastify.inject()（不真实
 * listen）；SSE 必须真实 listen（端口 0 临时分配）——inject() 无法模拟
 * 持续的服务端推送连接。SSE 用 node:http 客户端收集 data 帧：
 * 先验证连接即推当前状态，再分别经「直接喂 store」与「真实写盘（chokidar
 * 增量摄取）」两种路径验证推送。清理顺序：先 destroy 请求再 close server。
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildServer } from '../src/server.js'

let root: string
let server: FastifyInstance | undefined
let streamReq: http.ClientRequest | undefined

const SESSIONS_DIR = (): string => join(root, '.caesarflow', 'sessions')

const SESSION_START = (ts: number, pipeline = 'feature-dev'): string =>
  JSON.stringify({ ts, event: 'session_start', pipeline, cli: 'claude-code' })
const NODE_START = (ts: number, node: string): string =>
  JSON.stringify({ ts, event: 'node_start', node })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-sse-'))
  // 启动前播种 s1：reloadFromDisk 在 buildServer 时恢复
  mkdirSync(SESSIONS_DIR(), { recursive: true })
  writeFileSync(join(SESSIONS_DIR(), 's1.jsonl'), [SESSION_START(1), NODE_START(2, 'specify'), ''].join('\n'))
})

afterEach(async () => {
  streamReq?.destroy()
  streamReq = undefined
  if (server) await server.close().catch(() => {})
  server = undefined
  rmSync(root, { recursive: true, force: true })
})

/** 真实 listen 到临时端口，返回端口号 */
async function listen(server_: FastifyInstance): Promise<number> {
  await server_.listen({ port: 0, host: '127.0.0.1' })
  return (server_.server.address() as AddressInfo).port
}

/** 建立 SSE 连接并按空行分帧解析 data 载荷 */
function openStream(port: number, id: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/api/sessions/${id}/stream`, (res) => resolve(res))
    req.on('error', reject)
    streamReq = req
  })
}

/** 建立全局会话列表流连接（无 id 参数） */
function openListStream(port: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/api/sessions/stream`, (res) => resolve(res))
    req.on('error', reject)
    streamReq = req
  })
}

/**
 * SSE 帧收集器：按 '\n\n' 分帧，解析 'data: ' 帧（心跳 ': ping' 注释帧忽略）。
 * waitFor(n) 轮询等待第 n 帧到达，超时即失败——杜绝测试无限挂起。
 * 泛型 T：per-id 流载荷是对象（缺省 Record），列表流载荷是 summary 数组。
 */
function collector<T = Record<string, unknown>>(res: http.IncomingMessage): {
  chunks: Array<T>
  waitFor(n: number, ms: number): Promise<void>
} {
  const chunks: Array<T> = []
  let buffer = ''
  res.on('data', (d: Buffer) => {
    buffer += d.toString()
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      if (frame.startsWith('data: ')) chunks.push(JSON.parse(frame.slice('data: '.length)) as T)
    }
  })
  // 客户端 destroy 时 res 会发 error（ECONNRESET）——测试内不因清理路径报错
  res.on('error', () => {})
  return {
    chunks,
    waitFor(n: number, ms: number): Promise<void> {
      return new Promise((resolve, reject) => {
        const deadline = Date.now() + ms
        const check = (): void => {
          if (chunks.length >= n) return resolve()
          if (Date.now() > deadline) {
            return reject(new Error(`only ${chunks.length} SSE chunks within ${ms}ms`))
          }
          setTimeout(check, 20)
        }
        check()
      })
    },
  }
}

describe('GET /api/sessions', () => {
  it('returns summaries sorted by startedAt desc, without the events array', async () => {
    // older 无 session_start：startedAt null（pipeline '' 哨兵）→ 排在末尾
    writeFileSync(join(SESSIONS_DIR(), 'older.jsonl'), NODE_START(1, 'a'))
    const app = buildServer({ projectRoot: root })
    const res = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(res.statusCode).toBe(200)
    // 精确形状断言：不含 events 键（大数组由 :id / SSE 按需拉取）
    expect(res.json()).toEqual([
      { id: 's1', pipeline: 'feature-dev', cli: 'claude-code', startedAt: 1, nodeStates: { specify: 'running' } },
      { id: 'older', pipeline: '', cli: null, startedAt: null, nodeStates: { a: 'running' } },
    ])
  })
})

describe('GET /api/sessions/:id', () => {
  it('returns the full SessionRun including the events timeline', async () => {
    const app = buildServer({ projectRoot: root })
    const res = await app.inject({ method: 'GET', url: '/api/sessions/s1' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      id: 's1',
      pipeline: 'feature-dev',
      cli: 'claude-code',
      startedAt: 1,
      nodeStates: { specify: 'running' },
      events: [
        { ts: 1, event: 'session_start', pipeline: 'feature-dev', cli: 'claude-code' },
        { ts: 2, event: 'node_start', node: 'specify' },
      ],
    })
  })

  it('404s for unknown session ids', async () => {
    const app = buildServer({ projectRoot: root })
    const res = await app.inject({ method: 'GET', url: '/api/sessions/nope' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBe('session not found')
  })

  it('rejects ids outside [A-Za-z0-9_-] with 400 before any lookup', async () => {
    const app = buildServer({ projectRoot: root })
    const bad = await app.inject({ method: 'GET', url: '/api/sessions/bad%20id' })
    expect(bad.statusCode).toBe(400)
    // 路径穿越在触碰文件系统前被拦（fastify 路由层可能先 404，两者皆可接受）
    const trav = await app.inject({ method: 'GET', url: '/api/sessions/..%2F..%2Fetc' })
    expect([400, 404]).toContain(trav.statusCode)
  })
})

describe('GET /api/sessions/:id/stream (SSE)', () => {
  it('streams the current state immediately and pushes updates fed directly into the store', { timeout: 10000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openStream(port, 's1')
    expect(res.headers['content-type']).toBe('text/event-stream')
    const coll = collector(res)

    await coll.waitFor(1, 3000)
    expect(coll.chunks[0].nodeStates).toEqual({ specify: 'running' })

    // 测试接缝：经 decoration 直接喂 store，验证 onUpdate 推送链路
    server.sessionsStore.appendLines('s1', [NODE_START(3, 'review')])
    await coll.waitFor(2, 2000)
    expect(coll.chunks[1].nodeStates).toEqual({ specify: 'running', review: 'running' })
  })

  it('pushes an update when the session file grows on disk (chokidar incremental ingest)', { timeout: 15000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openStream(port, 's1')
    const coll = collector(res)
    await coll.waitFor(1, 3000)

    // 真实追加写盘：awaitWriteFinish 稳定后 chokidar 'change' → 增量摄取 → SSE
    appendFileSync(join(SESSIONS_DIR(), 's1.jsonl'), NODE_START(3, 'review') + '\n')
    await coll.waitFor(2, 10000)
    expect(coll.chunks[1].nodeStates).toEqual({ specify: 'running', review: 'running' })
  })

  it('404s for unknown ids before hijacking (JSON error body, not a stream)', async () => {
    server = buildServer({ projectRoot: root })
    const res = await server.inject({ method: 'GET', url: '/api/sessions/nope/stream' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'session not found' })
  })

  it('lets server.close() resolve within 1s while an SSE stream is open (graceful shutdown)', { timeout: 15000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openStream(port, 's1')
    const coll = collector(res)
    await coll.waitFor(1, 3000)
    server.sessionsStore.appendLines('s1', [NODE_START(3, 'review')])
    await coll.waitFor(2, 2000)

    // 不先 destroy 请求直接优雅停机：劫持的 raw socket（心跳持有）绝不能
    // 挂住 close——server 侧必须终结 SSE 连接，close 1s 内完成
    const closed = server.close().then(
      () => 'closed' as const,
      () => 'error' as const,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const verdict = await Promise.race([
      closed,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 1000)
      }),
    ])
    clearTimeout(timer)
    expect(verdict).toBe('closed')
    server = undefined // 已关闭，afterEach 不再重复 close
  })
})

describe('GET /api/sessions/stream (global list SSE)', () => {
  it('streams the full list snapshot immediately with the same shape as GET /api/sessions', { timeout: 10000 }, async () => {
    // 与 REST 列表测试同种子（s1 + 无 session_start 的 older）：快照必须同形
    writeFileSync(join(SESSIONS_DIR(), 'older.jsonl'), NODE_START(1, 'a'))
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openListStream(port)
    expect(res.headers['content-type']).toBe('text/event-stream')
    const coll = collector<unknown[]>(res)

    await coll.waitFor(1, 3000)
    expect(coll.chunks[0]).toEqual([
      { id: 's1', pipeline: 'feature-dev', cli: 'claude-code', startedAt: 1, nodeStates: { specify: 'running' } },
      { id: 'older', pipeline: '', cli: null, startedAt: null, nodeStates: { a: 'running' } },
    ])
  })

  it('treats an empty list as a valid snapshot (no sessions on disk)', { timeout: 10000 }, async () => {
    // 无 id 参数：404 守卫不适用——空列表也是合法快照（新项目首连即空）
    rmSync(join(SESSIONS_DIR(), 's1.jsonl'))
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openListStream(port)
    const coll = collector<unknown[]>(res)

    await coll.waitFor(1, 3000)
    expect(coll.chunks[0]).toEqual([])
  })

  it('pushes a refreshed snapshot when a new session file appears on disk', { timeout: 20000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openListStream(port)
    const coll = collector<unknown[]>(res)
    await coll.waitFor(1, 3000)
    expect(coll.chunks[0]).toHaveLength(1)

    // 真实写盘：chokidar 'add' → 增量摄取 → onUpdate → 全量快照重推
    writeFileSync(join(SESSIONS_DIR(), 's2.jsonl'), [SESSION_START(2, 'demo')].join('\n'))
    await coll.waitFor(2, 10000)
    expect(coll.chunks[1]).toEqual([
      { id: 's2', pipeline: 'demo', cli: 'claude-code', startedAt: 2, nodeStates: {} },
      { id: 's1', pipeline: 'feature-dev', cli: 'claude-code', startedAt: 1, nodeStates: { specify: 'running' } },
    ])
  })

  it('refreshes the snapshot when an existing session ingests new events (nodeStates change)', { timeout: 10000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openListStream(port)
    const coll = collector<unknown[]>(res)
    await coll.waitFor(1, 3000)

    // 任何会话变更都重推整份列表（忽略回调的会话 id）：直接喂 store 验证推送链路
    server.sessionsStore.appendLines('s1', [NODE_START(3, 'review')])
    await coll.waitFor(2, 2000)
    expect(coll.chunks[1]).toEqual([
      { id: 's1', pipeline: 'feature-dev', cli: 'claude-code', startedAt: 1, nodeStates: { specify: 'running', review: 'running' } },
    ])
  })

  it('lets server.close() resolve within 1s while a list stream is open (graceful shutdown)', { timeout: 15000 }, async () => {
    server = buildServer({ projectRoot: root })
    const port = await listen(server)
    const res = await openListStream(port)
    const coll = collector<unknown[]>(res)
    await coll.waitFor(1, 3000)

    // 列表流同样被劫持（脱离 fastify 连接管理）：preClose 必须终结它，
    // 否则心跳句柄挂住 server.close()——与 per-id 流同一停机语义
    const closed = server.close().then(
      () => 'closed' as const,
      () => 'error' as const,
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const verdict = await Promise.race([
      closed,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 1000)
      }),
    ])
    clearTimeout(timer)
    expect(verdict).toBe('closed')
    server = undefined
  })
})
