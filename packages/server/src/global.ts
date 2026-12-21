#!/usr/bin/env node
/**
 * 全局服务入口与 detached 懒启动。只有 CAESARFLOW_GLOBAL_SERVICE=1 时
 * 本模块才自动运行；普通 import 不产生端口、文件或进程副作用。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { FastifyInstance } from 'fastify'
import { existsSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServer } from './server.js'
import { writeJsonAtomic } from './storage.js'
import { SERVER_VERSION } from './version.js'
import { findWebDist } from './web-dist.js'

export type RuntimeInfo = {
  pid: number
  port: number
  version: string
  startedAt: string
  gracefulStop?: true
}

export type ServerLock = {
  pid: number
  startedAt: string
}

type Identity = {
  pid: number
  startedAt: string
}

export type GlobalService = {
  server: FastifyInstance
  runtime: RuntimeInfo
  close: () => Promise<void>
}

export type GlobalServiceOptions = {
  dataRoot?: string
  /** 测试/调用方显式覆盖；缺省读取 CAESARFLOW_PORT，再缺省 4317。 */
  port?: number
}

export type EnsureGlobalServiceOptions = {
  dataRoot?: string
  entry?: string
  timeoutMs?: number
  refreshWorkbench?: boolean
}

const activeServices = new Map<string, GlobalService>()

function dataRootOf(value?: string): string {
  return resolve(value ?? process.env.CAESARFLOW_HOME ?? join(homedir(), '.caesarflow'))
}

export function globalServicePaths(dataRoot?: string): { dataRoot: string; runtime: string; lock: string } {
  const root = dataRootOf(dataRoot)
  return { dataRoot: root, runtime: join(root, 'runtime.json'), lock: join(root, 'server.lock') }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function validIdentity(value: unknown): value is Identity {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Identity>
  return Number.isInteger(candidate.pid) && (candidate.pid ?? 0) > 0 && typeof candidate.startedAt === 'string'
}

function stopRequest(paths: ReturnType<typeof globalServicePaths>): string {
  return join(paths.dataRoot, 'server.stop.json')
}

function readRuntime(file: string): RuntimeInfo | undefined {
  const value = readJson(file)
  if (!validIdentity(value)) return undefined
  const candidate = value as Partial<RuntimeInfo>
  if (!Number.isInteger(candidate.port) || (candidate.port ?? 0) < 1 || (candidate.port ?? 0) > 65535) return undefined
  if (typeof candidate.version !== 'string') return undefined
  return value as RuntimeInfo
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM'
  }
}

function removeIfIdentity(file: string, identity: Identity): void {
  const current = readJson(file)
  if (!validIdentity(current)) return
  if (current.pid !== identity.pid || current.startedAt !== identity.startedAt) return
  try {
    rmSync(file, { force: true })
  } catch {
    // 关闭清理是 best-effort；残留文件会在下次启动按 stale 规则处理。
  }
}

function removeStaleLock(file: string): boolean {
  let before: string
  try {
    before = readFileSync(file, 'utf8')
  } catch {
    return true
  }
  const parsed = readJson(file)
  if (validIdentity(parsed) && processAlive(parsed.pid)) return false
  try {
    // 只在内容仍与判断 stale 时一致才删除，避免误删并发的新锁。
    if (readFileSync(file, 'utf8') === before) rmSync(file, { force: true })
    return !existsSync(file)
  } catch {
    return false
  }
}

function parsePort(explicit?: number): number {
  const port = explicit ?? Number(process.env.CAESARFLOW_PORT ?? 4317)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('CAESARFLOW_PORT must be an integer between 0 and 65535')
  return port
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EADDRINUSE'
}

async function healthy(runtime: RuntimeInfo): Promise<boolean> {
  if (!processAlive(runtime.pid)) return false
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/api/health`, {
      signal: AbortSignal.timeout(500),
    })
    if (!response.ok) return false
    const body = await response.json() as { ok?: unknown; pid?: unknown; scope?: unknown; version?: unknown }
    return body.ok === true && body.pid === runtime.pid && body.scope === 'global' && body.version === runtime.version
  } catch {
    return false
  }
}

async function healthyRuntime(file: string): Promise<RuntimeInfo | undefined> {
  const runtime = readRuntime(file)
  return runtime !== undefined && await healthy(runtime) ? runtime : undefined
}

async function listen(server: FastifyInstance, port: number): Promise<number> {
  await server.listen({ port, host: '127.0.0.1' })
  const address = server.server.address()
  if (address === null || typeof address === 'string') throw new Error('global service did not bind a TCP port')
  return address.port
}

/**
 * 在当前进程启动全局服务。其他活进程持锁或已有健康实例时返回 null；
 * 当前进程预建的锁会被收养，满足 recorder 先写子 pid 再启动的时序。
 */
export async function startGlobalService(options: GlobalServiceOptions = {}): Promise<GlobalService | null> {
  const paths = globalServicePaths(options.dataRoot)
  const active = activeServices.get(paths.dataRoot)
  if (active !== undefined) return active
  const preferredPort = parsePort(options.port)
  mkdirSync(paths.dataRoot, { recursive: true })

  const existing = await healthyRuntime(paths.runtime)
  if (existing !== undefined && existing.pid !== process.pid) return null

  const startedAt = new Date().toISOString()
  let ownedLock: ServerLock | undefined
  for (let attempt = 0; attempt < 4 && ownedLock === undefined; attempt++) {
    if (existsSync(paths.lock)) {
      const current = readJson(paths.lock)
      if (validIdentity(current) && current.pid === process.pid) {
        ownedLock = { pid: current.pid, startedAt: current.startedAt }
        break
      }
      if (!removeStaleLock(paths.lock)) return null
      continue
    }
    const candidate = { pid: process.pid, startedAt }
    try {
      writeFileSync(paths.lock, `${JSON.stringify(candidate)}\n`, { encoding: 'utf8', flag: 'wx' })
      ownedLock = candidate
    } catch (error: unknown) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') throw error
    }
  }
  if (ownedLock === undefined) return null

  const identity = { pid: process.pid, startedAt: ownedLock.startedAt }
  let server: FastifyInstance | undefined
  try {
    const webDist = findWebDist()
    const serverOptions = { dataRoot: paths.dataRoot, ...(webDist !== undefined ? { webDist } : {}) }
    server = buildServer(serverOptions)
    let port: number
    try {
      port = await listen(server, preferredPort)
    } catch (error: unknown) {
      if (!isAddressInUse(error) || preferredPort === 0) throw error
      await server.close().catch(() => {})
      server = buildServer(serverOptions)
      port = await listen(server, 0)
    }
    const runtime: RuntimeInfo = {
      pid: process.pid,
      port,
      version: SERVER_VERSION,
      startedAt: ownedLock.startedAt,
      ...(process.env.CAESARFLOW_GLOBAL_SERVICE === '1' ? { gracefulStop: true as const } : {}),
    }
    writeJsonAtomic(paths.runtime, runtime)
    const runningServer = server

    let closed = false
    const cleanup = (): void => {
      removeIfIdentity(paths.runtime, identity)
      removeIfIdentity(paths.lock, identity)
      removeIfIdentity(stopRequest(paths), identity)
    }
    const handle: GlobalService = {
      server,
      runtime,
      close: async () => {
        if (closed) return
        closed = true
        try {
          await runningServer.close()
        } finally {
          if (activeServices.get(paths.dataRoot) === handle) activeServices.delete(paths.dataRoot)
          cleanup()
        }
      },
    }
    activeServices.set(paths.dataRoot, handle)
    return handle
  } catch (error: unknown) {
    if (server !== undefined) await server.close().catch(() => {})
    removeIfIdentity(paths.runtime, identity)
    removeIfIdentity(paths.lock, identity)
    throw error
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitForRuntime(file: string, child: ChildProcess | undefined, timeoutMs: number): Promise<RuntimeInfo> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const runtime = await healthyRuntime(file)
    if (runtime !== undefined) return runtime
    if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) break
    await sleep(50)
  }
  throw new Error('global service did not become healthy before timeout')
}

async function servesWorkbench(runtime: RuntimeInfo): Promise<boolean> {
  if (runtime.version !== SERVER_VERSION) return false
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/`, { signal: AbortSignal.timeout(1500) })
    const html = response.ok && response.headers.get('content-type')?.includes('text/html') === true
    await response.body?.cancel()
    return html
  } catch {
    return false
  }
}

async function stopOwnedRuntime(paths: ReturnType<typeof globalServicePaths>, runtime: RuntimeInfo, timeoutMs: number): Promise<void> {
  const lock = readJson(paths.lock)
  if (!validIdentity(lock) || lock.pid !== runtime.pid || lock.startedAt !== runtime.startedAt || runtime.pid === process.pid) {
    throw new Error('Cannot verify ownership of the global workbench. Stop the old RecastFlow service and run ui --global again.')
  }
  if (runtime.gracefulStop === true) {
    writeJsonAtomic(stopRequest(paths), { pid: runtime.pid, startedAt: runtime.startedAt })
  } else {
    try {
      process.kill(runtime.pid, 'SIGTERM')
    } catch (error: unknown) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ESRCH') throw error
    }
  }
  const deadline = Date.now() + timeoutMs
  while (processAlive(runtime.pid)) {
    if (Date.now() >= deadline) throw new Error('The old RecastFlow service did not stop. Stop it and run ui --global again.')
    await sleep(50)
  }
  removeIfIdentity(paths.runtime, runtime)
  removeIfIdentity(paths.lock, runtime)
  removeIfIdentity(stopRequest(paths), runtime)
}

/** detached 懒启动：已有健康实例直接复用，否则让子进程自管锁与端口回退。 */
export async function ensureGlobalService(options: EnsureGlobalServiceOptions = {}): Promise<RuntimeInfo> {
  const paths = globalServicePaths(options.dataRoot)
  const active = activeServices.get(paths.dataRoot)
  if (active !== undefined) return active.runtime
  const timeoutMs = options.timeoutMs ?? 5000
  if (options.refreshWorkbench && findWebDist() === undefined) {
    throw new Error('The installed RecastFlow package is missing the web workbench.')
  }
  const existing = await healthyRuntime(paths.runtime)
  if (existing !== undefined) {
    if (!options.refreshWorkbench || await servesWorkbench(existing)) return existing
    await stopOwnedRuntime(paths, existing, timeoutMs)
  }

  const existingLock = readJson(paths.lock)
  const starting = validIdentity(existingLock) && existingLock.pid !== process.pid && processAlive(existingLock.pid)
  const runtime = starting
    ? await waitForRuntime(paths.runtime, undefined, timeoutMs)
    : await spawnGlobalService(paths, options.entry, existing?.port, timeoutMs)
  if (options.refreshWorkbench && !await servesWorkbench(runtime)) {
    throw new Error('The running RecastFlow service could not serve the installed workbench. Restart the service and run ui --global again.')
  }
  return runtime
}

async function spawnGlobalService(paths: ReturnType<typeof globalServicePaths>, entry: string | undefined, port: number | undefined, timeoutMs: number): Promise<RuntimeInfo> {
  mkdirSync(paths.dataRoot, { recursive: true })
  const child = spawn(process.execPath, [entry ?? fileURLToPath(new URL('../dist/global.js', import.meta.url))], {
    cwd: tmpdir(),
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      CAESARFLOW_HOME: paths.dataRoot,
      CAESARFLOW_GLOBAL_SERVICE: '1',
      ...(port === undefined ? {} : { CAESARFLOW_PORT: String(port) }),
    },
  })
  if (child.pid === undefined) throw new Error('failed to spawn global service')

  // recorder 也采用此预建协议；若子进程已先取得自己的锁，EEXIST 不覆盖。
  const lock: ServerLock = { pid: child.pid, startedAt: new Date().toISOString() }
  try {
    writeFileSync(paths.lock, `${JSON.stringify(lock)}\n`, { encoding: 'utf8', flag: 'wx' })
  } catch (error: unknown) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') {
      throw error
    }
  }
  child.unref()
  return waitForRuntime(paths.runtime, child, timeoutMs)
}

async function runFromEnvironment(): Promise<void> {
  const handle = await startGlobalService()
  if (handle === null) return
  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    void handle.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  const paths = globalServicePaths()
  const checkStopRequest = () => {
    const request = readJson(stopRequest(paths))
    if (validIdentity(request) && request.pid === handle.runtime.pid && request.startedAt === handle.runtime.startedAt) shutdown()
  }
  const pollStopRequest = setInterval(checkStopRequest, 250)
  pollStopRequest.unref()
  checkStopRequest()
  // 由 recorder 的 runtime/service.mjs 唤起的服务，在启动器被删除（unbind，或包
  // 卸载后 recorder 的自解绑）时随之退出，不留残留的后台进程。`ui --global`
  // 直接拉起的服务没有这个启动器，不受影响。目录监听保证及时退出，慢轮询兜底。
  const launcher = process.argv[1]
  if (launcher !== undefined && basename(launcher) === 'service.mjs') {
    const exited = (): void => { if (!existsSync(launcher)) shutdown() }
    try {
      const watcher = watch(dirname(launcher), exited)
      watcher.on('error', () => {})
      handle.server.addHook('onClose', async () => { watcher.close() })
    } catch {}
    const backstop = setInterval(exited, 30_000)
    backstop.unref()
  }
  process.once('exit', () => {
    // exit 钩子只能同步执行；清理仍严格校验 pid + startedAt 所有权。
    const paths = globalServicePaths()
    removeIfIdentity(paths.runtime, { pid: handle.runtime.pid, startedAt: handle.runtime.startedAt })
    removeIfIdentity(paths.lock, { pid: handle.runtime.pid, startedAt: handle.runtime.startedAt })
  })
}

if (process.env.CAESARFLOW_GLOBAL_SERVICE === '1') {
  void runFromEnvironment().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
