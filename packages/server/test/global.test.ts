import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SERVER_VERSION } from '../src/version.js'
import {
  ensureGlobalService,
  globalServicePaths,
  startGlobalService,
  type GlobalService,
} from '../src/global.js'

let dataRoot: string
let handles: GlobalService[]
let blockers: HttpServer[]
let spawnedPids: Set<number>

async function poll(accept: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (accept()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('condition not met before timeout')
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cf-global-'))
  handles = []
  blockers = []
  spawnedPids = new Set()
})

afterEach(async () => {
  for (const handle of handles.reverse()) await handle.close().catch(() => {})
  for (const blocker of blockers) {
    if (blocker.listening) await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
  for (const pid of spawnedPids) {
    if (!alive(pid)) continue
    process.kill(pid, 'SIGTERM')
    await poll(() => !alive(pid)).catch(() => {})
    if (alive(pid)) process.kill(pid, 'SIGKILL')
  }
  rmSync(dataRoot, { recursive: true, force: true })
})

describe('global service lifecycle', () => {
  it('serves health, writes runtime atomically, deduplicates in-process starts and cleans only its files', async () => {
    const handle = await startGlobalService({ dataRoot, port: 0 })
    expect(handle).not.toBeNull()
    if (handle === null) return
    handles.push(handle)
    const paths = globalServicePaths(dataRoot)
    const runtime = JSON.parse(readFileSync(paths.runtime, 'utf8')) as typeof handle.runtime
    expect(runtime).toEqual(handle.runtime)
    expect(JSON.parse(readFileSync(paths.lock, 'utf8'))).toEqual({
      pid: process.pid,
      startedAt: runtime.startedAt,
    })
    expect(readdirSync(dataRoot).some((file) => file.endsWith('.tmp'))).toBe(false)

    const response = await fetch(`http://127.0.0.1:${runtime.port}/api/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, pid: process.pid, version: runtime.version, scope: 'global' })
    const duplicate = await startGlobalService({ dataRoot, port: 0 })
    expect(duplicate).toBe(handle)

    await handle.close()
    expect(existsSync(paths.runtime)).toBe(false)
    expect(existsSync(paths.lock)).toBe(false)
  })

  it('adopts a lock precreated with the current/child pid and preserves its startedAt identity', async () => {
    const paths = globalServicePaths(dataRoot)
    const startedAt = '2026-01-02T03:04:05.000Z'
    writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, startedAt }))
    const handle = await startGlobalService({ dataRoot, port: 0 })
    expect(handle).not.toBeNull()
    if (handle === null) return
    handles.push(handle)
    expect(handle.runtime.startedAt).toBe(startedAt)
    expect(JSON.parse(readFileSync(paths.lock, 'utf8')).startedAt).toBe(startedAt)
  })

  it('replaces stale pid/lock state without signaling the stale pid', async () => {
    const paths = globalServicePaths(dataRoot)
    writeFileSync(paths.lock, JSON.stringify({ pid: 999_999, startedAt: 'stale-lock' }))
    writeFileSync(paths.runtime, JSON.stringify({ pid: 999_999, port: 4317, version: 'old', startedAt: 'stale-lock' }))
    const handle = await startGlobalService({ dataRoot, port: 0 })
    expect(handle).not.toBeNull()
    if (handle === null) return
    handles.push(handle)
    expect(handle.runtime.pid).toBe(process.pid)
    expect(handle.runtime.startedAt).not.toBe('stale-lock')
  })

  it('exits without touching a lock or runtime owned by another live process', async () => {
    const paths = globalServicePaths(dataRoot)
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const closed = once(child, 'close')
    try {
      const lock = { pid: child.pid, startedAt: 'other-live-process' }
      const runtime = { ...lock, port: 65534, version: 'other' }
      writeFileSync(paths.lock, JSON.stringify(lock))
      writeFileSync(paths.runtime, JSON.stringify(runtime))
      expect(await startGlobalService({ dataRoot, port: 0 })).toBeNull()
      expect(JSON.parse(readFileSync(paths.lock, 'utf8'))).toEqual(lock)
      expect(JSON.parse(readFileSync(paths.runtime, 'utf8'))).toEqual(runtime)
    } finally {
      child.kill()
      await closed
    }
  })

  it('falls back to an ephemeral port on EADDRINUSE and leaves the occupying process running', async () => {
    const blocker = createServer()
    blockers.push(blocker)
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    if (address === null || typeof address === 'string') throw new Error('missing blocker port')
    const handle = await startGlobalService({ dataRoot, port: address.port })
    expect(handle).not.toBeNull()
    if (handle === null) return
    handles.push(handle)
    expect(handle.runtime.port).not.toBe(address.port)
    expect(handle.runtime.port).toBeGreaterThan(0)
    expect(blocker.listening).toBe(true)
    expect((await fetch(`http://127.0.0.1:${handle.runtime.port}/api/health`)).status).toBe(200)
  })

  it('does not remove runtime/lock if their ownership changed before shutdown', async () => {
    const handle = await startGlobalService({ dataRoot, port: 0 })
    expect(handle).not.toBeNull()
    if (handle === null) return
    handles.push(handle)
    const paths = globalServicePaths(dataRoot)
    const foreignLock = { pid: 1, startedAt: 'replacement' }
    const foreignRuntime = { ...foreignLock, port: 65534, version: 'replacement' }
    writeFileSync(paths.lock, JSON.stringify(foreignLock))
    writeFileSync(paths.runtime, JSON.stringify(foreignRuntime))
    await handle.close()
    expect(JSON.parse(readFileSync(paths.lock, 'utf8'))).toEqual(foreignLock)
    expect(JSON.parse(readFileSync(paths.runtime, 'utf8'))).toEqual(foreignRuntime)
  })

  it('lazy-starts a detached entry and reuses the healthy child on a second call', { timeout: 15_000 }, async () => {
    const entry = fileURLToPath(new URL('../dist/global.js', import.meta.url))
    const runtime = await ensureGlobalService({ dataRoot, entry })
    spawnedPids.add(runtime.pid)
    expect(runtime.pid).not.toBe(process.pid)
    expect((await fetch(`http://127.0.0.1:${runtime.port}/api/health`)).status).toBe(200)
    const again = await ensureGlobalService({ dataRoot, entry })
    expect(again).toEqual(runtime)

    process.kill(runtime.pid, 'SIGTERM')
    await poll(() => !alive(runtime.pid))
    spawnedPids.delete(runtime.pid)
    const paths = globalServicePaths(dataRoot)
    if (process.platform !== 'win32') {
      expect(existsSync(paths.runtime)).toBe(false)
      expect(existsSync(paths.lock)).toBe(false)
    }
    // Windows cannot deliver a graceful SIGTERM; restarting must reclaim stale files.
    const restarted = await ensureGlobalService({ dataRoot, entry })
    spawnedPids.add(restarted.pid)
    expect(restarted.startedAt).not.toBe(runtime.startedAt)
  })

  it.each([
    { version: '0.1.0', pageStatus: 200 },
    { version: SERVER_VERSION, pageStatus: 404 },
  ])('replaces an owned global service at the same address (version $version, page $pageStatus)', { timeout: 15_000 }, async ({ version, pageStatus }) => {
    const paths = globalServicePaths(dataRoot)
    const script = `
      const { createServer } = require('node:http')
      const { writeFileSync } = require('node:fs')
      const [runtimeFile, lockFile, version, pageStatus] = process.argv.slice(1)
      const identity = { pid: process.pid, startedAt: new Date().toISOString() }
      const server = createServer((req, reply) => {
        if (req.url === '/api/health') {
          reply.setHeader('Content-Type', 'application/json')
          return reply.end(JSON.stringify({ ok: true, pid: process.pid, version, scope: 'global' }))
        }
        reply.writeHead(Number(pageStatus), { 'Content-Type': 'text/html' }).end('<html></html>')
      })
      server.listen(0, '127.0.0.1', () => {
        writeFileSync(lockFile, JSON.stringify(identity))
        writeFileSync(runtimeFile, JSON.stringify({ ...identity, port: server.address().port, version }))
      })
    `
    const old = spawn(process.execPath, ['-e', script, paths.runtime, paths.lock, version, String(pageStatus)], { stdio: 'ignore' })
    spawnedPids.add(old.pid!)
    await poll(() => existsSync(paths.runtime))
    const { port } = JSON.parse(readFileSync(paths.runtime, 'utf8')) as { port: number }
    const options = { dataRoot, refreshWorkbench: true }
    if (pageStatus === 404) {
      const lock = readFileSync(paths.lock, 'utf8')
      writeFileSync(paths.lock, JSON.stringify({ pid: old.pid, startedAt: 'foreign lock' }))
      await expect(ensureGlobalService(options)).rejects.toThrow('Cannot verify ownership')
      expect(alive(old.pid!)).toBe(true)
      writeFileSync(paths.lock, lock)
    }
    const runtime = await ensureGlobalService(options)
    spawnedPids.add(runtime.pid)
    expect(runtime.pid).not.toBe(old.pid)
    expect(runtime.version).toBe(SERVER_VERSION)
    expect(runtime.port).toBe(port)
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
    expect((await fetch(`http://127.0.0.1:${port}/api/token-usage?days=7`)).status).toBe(200)
    expect(await ensureGlobalService(options)).toEqual(runtime)
  })

  it('honors an identity-matched stop request in a real detached service', { timeout: 15_000 }, async () => {
    const runtime = await ensureGlobalService({ dataRoot })
    spawnedPids.add(runtime.pid)
    expect(runtime.gracefulStop).toBe(true)
    const request = join(dataRoot, 'server.stop.json')
    writeFileSync(request, JSON.stringify({ pid: runtime.pid, startedAt: runtime.startedAt }))
    await poll(() => !alive(runtime.pid))
    spawnedPids.delete(runtime.pid)
    const paths = globalServicePaths(dataRoot)
    expect(existsSync(paths.runtime)).toBe(false)
    expect(existsSync(paths.lock)).toBe(false)
    expect(existsSync(request)).toBe(false)
  })
})
