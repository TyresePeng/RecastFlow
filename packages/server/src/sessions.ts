/**
 * @file 会话聚合存储（server 侧进度模型，设计文档 §5.3）：从
 * `.caesarflow/sessions/<sessionId>.jsonl` 追加日志聚合出 SessionRun。
 *
 * 职责边界：聚合/重放逻辑全部复用 @tyrese_guo_peng/recastflow-core 的纯函数
 * （parseSessionFile 宽容解析 + applyEvent 状态机 reducer）——本文件只做
 * 内存态管理（get-or-create）、磁盘增量读取（offset 追踪）与变更通知
 * （SSE 推送用）。解析对坏行宽容（空行/非 JSON/未知事件直接跳过）：写入方
 * （hooks/插件）与 reader 版本可能不同步，拒绝整份文件会让 UI 完全失去
 * 进度数据（core/session.ts 的前向兼容设计）。
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { applyEvents, emptyRun, parseSessionFile } from '@tyrese_guo_peng/recastflow-core'
import type { SessionRun } from '@tyrese_guo_peng/recastflow-core'

/** 会话文件扩展名：sessions 目录下只认 *.jsonl，其余文件（临时文件等）忽略 */
const SESSION_SUFFIX = '.jsonl'

/** 变更监听器：收到 appendLines 的会话 id（SSE 路由据此过滤并推送） */
type UpdateListener = (sessionId: string) => void

export class SessionStore {
  private runs = new Map<string, SessionRun>()
  private readOffsets = new Map<string, { bytes: number; dev: number; ino: number; tail: Buffer }>()
  private listeners = new Set<UpdateListener>()

  /**
   * 喂入一批原始 JSONL 行（不要求逐行合法）：宽容解析后逐事件折叠进
   * SessionRun。会话不存在则先以 emptyRun 建档（即使全部是坏行也会建档——
   * 文件已出现即代表会话存在，只是尚无有效事件）。
   */
  appendLines(sessionId: string, rawLines: string[]): void {
    const run = this.runs.get(sessionId) ?? emptyRun(sessionId)
    this.runs.set(sessionId, applyEvents(run, parseSessionFile(rawLines.join('\n'))))
    this.notify(sessionId)
  }

  /**
   * 从磁盘增量读取单个会话文件：只解析上次偏移之后的新增内容并喂给
   * appendLines，随后推进偏移。任何读取/解析异常静默吞掉——watcher 回调
   * 绝不能拖垮 server（单文件读失败只损失该文件的增量，下次变更重试）。
   */
  ingestFile(filePath: string): void {
    if (!filePath.endsWith(SESSION_SUFFIX)) return
    // Chokidar uses forward slashes even on Windows. Share offsets with disk replay.
    filePath = resolve(filePath)
    let fd: number | undefined
    try {
      const sessionId = basename(filePath, SESSION_SUFFIX)
      fd = openSync(filePath, 'r')
      const { size, dev, ino } = fstatSync(fd)
      const prev = this.readOffsets.get(filePath)
      const continued = prev !== undefined && prev.dev === dev && prev.ino === ino && size >= prev.bytes
      let offset = continued ? prev.bytes : 0
      let tail = continued ? prev.tail : Buffer.alloc(0)
      if (continued && size === offset) return
      const events = []
      while (offset < size) {
        const chunk = Buffer.allocUnsafe(Math.min(size - offset, 64 * 1024))
        const count = readSync(fd, chunk, 0, chunk.length, offset)
        if (count === 0) break
        offset += count
        const data = tail.length ? Buffer.concat([tail, chunk.subarray(0, count)]) : chunk.subarray(0, count)
        const newline = data.lastIndexOf(10)
        if (newline >= 0) for (const event of parseSessionFile(data.subarray(0, newline + 1).toString('utf8'))) events.push(event)
        tail = Buffer.from(data.subarray(newline + 1))
      }
      // Older writers may omit the final newline. Consume complete JSON but keep partial bytes.
      if (tail.length) {
        const final = parseSessionFile(tail.toString('utf8'))
        if (final.length > 0) {
          for (const event of final) events.push(event)
          tail = Buffer.alloc(0)
        }
      }
      this.readOffsets.set(filePath, { bytes: offset, dev, ino, tail })
      if (!continued || events.length > 0) {
        const run = (continued ? this.runs.get(sessionId) : undefined) ?? emptyRun(sessionId)
        this.runs.set(sessionId, applyEvents(run, events))
        this.notify(sessionId)
      }
    } catch {
      // 容忍脏读：追加日志是跨进程共享文件，读侧截断/删除瞬态可接受
    } finally { if (fd !== undefined) closeSync(fd) }
  }

  /**
   * 启动时全量恢复：重放 `<root>/.caesarflow/sessions/*.jsonl`。经
   * ingestFile 逐文件读取，恢复后偏移即文件长度——后续 watcher 'change'
   * 只喂真正的新增后缀，不会把启动时的内容重复喂一遍。
   */
  reloadFromDisk(projectRoot: string): void {
    this.reloadFromDirectory(join(projectRoot, '.caesarflow', 'sessions'))
  }

  /** 从集中存储或旧项目存储的 sessions 目录恢复全部会话。 */
  reloadFromDirectory(dir: string): void {
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir)) {
      if (file.endsWith(SESSION_SUFFIX)) this.ingestFile(join(dir, file))
    }
  }

  /** 文件删除时同步移除内存会话，并通知列表/SSE 快照刷新。 */
  removeFile(filePath: string): void {
    if (!filePath.endsWith(SESSION_SUFFIX)) return
    this.readOffsets.delete(resolve(filePath))
    const sessionId = basename(filePath, SESSION_SUFFIX)
    if (!this.runs.delete(sessionId)) return
    this.notify(sessionId)
  }

  /**
   * 清空全部内存态（多项目激活切换用）：runs 与 readOffsets 必须一起清——
   * 偏移按"会话文件绝对路径"记录，残留的旧根偏移会让新根同路径文件被误判
   * 为"已读过"而丢增量。listeners 刻意保留：SSE 客户端不因切换掉线，只是
   * 旧 id get 不到（404）、新根事件到达时才推送（前端切换后主动断流重连，
   * v1.1 server 不广播切换事件）。
   */
  reset(): void {
    this.runs.clear()
    this.readOffsets.clear()
  }

  /** 单会话完整状态；未知会话返回 undefined */
  get(id: string): SessionRun | undefined {
    return this.runs.get(id)
  }

  /**
   * 全部会话按 startedAt 降序（最近开始的在前——UI 列表默认置顶活跃会话）。
   * startedAt 语义（core/session.ts）：唯一来源是 session_start 事件，
   * 从未收到 session_start 的会话为 null，排在末尾（相对顺序保持插入序，
   * Array.prototype.sort 稳定）。
   */
  list(): SessionRun[] {
    return [...this.runs.values()].sort((a, b) => {
      if (a.startedAt === null && b.startedAt === null) return 0
      if (a.startedAt === null) return 1
      if (b.startedAt === null) return -1
      return b.startedAt - a.startedAt
    })
  }

  /** 订阅变更通知（回调收到变更会话的 id） */
  onUpdate(cb: UpdateListener): void {
    this.listeners.add(cb)
  }

  /** 取消订阅：SSE 连接关闭时必须调用，防止回调堆积泄漏 */
  offUpdate(cb: UpdateListener): void {
    this.listeners.delete(cb)
  }

  private notify(sessionId: string): void {
    for (const cb of this.listeners) cb(sessionId)
  }
}
