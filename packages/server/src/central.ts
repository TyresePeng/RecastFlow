/**
 * 集中存储项目注册表：一个 watcher 覆盖整个 projects 根，每个项目持有
 * 独立 SessionStore，会话 id 相同也不会跨项目串线。
 */
import chokidar, { type FSWatcher } from 'chokidar'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { CLI_IDS, normalizeProjectRoot } from '@tyrese_guo_peng/recastflow-core'
import type { CliId, SessionRun, TokenUsageEvent } from '@tyrese_guo_peng/recastflow-core'
import { SessionStore } from './sessions.js'
import { writeJsonAtomic } from './storage.js'

export type ProjectTimestamp = string | number

export type CentralProject = {
  id: string
  name: string
  root: string
  createdAt: ProjectTimestamp
  updatedAt: ProjectTimestamp
  cli: CliId
  paused?: boolean
}

export type ProjectSession = {
  project: CentralProject
  run: SessionRun
}

type Entry = {
  project: CentralProject
  store: SessionStore
}

export type CentralUpdateListener = (projectId: string, sessionId: string | null) => void

function isTimestamp(value: unknown): value is ProjectTimestamp {
  return typeof value === 'string' || typeof value === 'number'
}

function readProject(file: string, directoryId: string): CentralProject | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (raw.id !== directoryId || typeof raw.name !== 'string' || raw.name.length === 0) return undefined
    if (typeof raw.root !== 'string' || raw.root.length === 0) return undefined
    if (!isTimestamp(raw.createdAt) || !isTimestamp(raw.updatedAt)) return undefined
    if (typeof raw.cli !== 'string' || !CLI_IDS.includes(raw.cli as CliId)) return undefined
    if (raw.paused !== undefined && typeof raw.paused !== 'boolean') return undefined
    const project: CentralProject = {
      id: directoryId,
      name: raw.name,
      root: normalizeProjectRoot(raw.root),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      cli: raw.cli as CliId,
    }
    if (typeof raw.paused === 'boolean') project.paused = raw.paused
    return project
  } catch {
    // 非原子写入方或脏读只让本次发现失败；后续 change/GET 会重试。
    return undefined
  }
}

function sameProject(a: CentralProject, b: CentralProject): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export class CentralProjectRegistry {
  readonly dataRoot: string
  readonly projectsRoot: string
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<CentralUpdateListener>()
  private readonly watcher: FSWatcher

  constructor(dataRoot: string) {
    this.dataRoot = resolve(dataRoot)
    this.projectsRoot = join(this.dataRoot, 'projects')
    mkdirSync(this.projectsRoot, { recursive: true })
    this.refresh()
    this.watcher = chokidar.watch(this.projectsRoot, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    })
    this.watcher.on('add', (path) => this.onFileAddOrChange(path))
    this.watcher.on('change', (path) => this.onFileAddOrChange(path))
    this.watcher.on('unlink', (path) => this.onFileRemoved(path))
    this.watcher.on('error', () => {})
  }

  list(): CentralProject[] {
    this.refresh()
    return [...this.entries.values()]
      .map((entry) => entry.project)
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  get(projectId: string): CentralProject | undefined {
    if (!this.entries.has(projectId)) this.loadProject(projectId, false)
    return this.entries.get(projectId)?.project
  }

  listSessions(): ProjectSession[] {
    this.refresh()
    const sessions: ProjectSession[] = []
    for (const entry of this.entries.values()) {
      for (const run of entry.store.list()) sessions.push({ project: entry.project, run })
    }
    return sessions.sort((a, b) => {
      if (a.run.startedAt === null && b.run.startedAt !== null) return 1
      if (a.run.startedAt !== null && b.run.startedAt === null) return -1
      if (a.run.startedAt !== null && b.run.startedAt !== null && a.run.startedAt !== b.run.startedAt) {
        return b.run.startedAt - a.run.startedAt
      }
      const byProject = a.project.id.localeCompare(b.project.id)
      return byProject !== 0 ? byProject : a.run.id.localeCompare(b.run.id)
    })
  }

  findSessions(sessionId: string): ProjectSession[] {
    this.refresh()
    const matches: ProjectSession[] = []
    for (const entry of this.entries.values()) {
      const run = entry.store.get(sessionId)
      if (run !== undefined) matches.push({ project: entry.project, run })
    }
    return matches
  }

  getSession(projectId: string, sessionId: string): SessionRun | undefined {
    return this.entries.get(projectId)?.store.get(sessionId)
  }

  recordClaudeUsage(records: Array<{ sessionId: string; usage: TokenUsageEvent }>): number {
    if (records.length === 0) return 0
    this.refresh()
    const pending = new Map<string, TokenUsageEvent[]>()
    for (const { sessionId, usage } of records) {
      const events = pending.get(sessionId)
      if (events) events.push(usage)
      else pending.set(sessionId, [usage])
    }
    let unmatched = 0
    for (const [id, events] of pending) {
      // The hook and OTLP exporter run independently. Load any recent session file
      // directly so a batch does not depend on the filesystem watcher having fired.
      const matches = [...this.entries.values()].flatMap(entry => {
        const file = join(this.projectsRoot, entry.project.id, 'sessions', `${id}.jsonl`)
        entry.store.ingestFile(file)
        const run = entry.store.get(id)
        return run?.cli === 'claude-code' && existsSync(file) ? [{ entry, file, run }] : []
      })
      if (matches.length !== 1 || matches[0]!.entry.project.paused) {
        unmatched += events.length
        continue
      }
      const { entry, file, run } = matches[0]!
      const seen = new Set(run.events.flatMap(event => event.event === 'token_usage' ? [event.usageId] : []))
      const lines: string[] = []
      for (const event of events) {
        if (seen.has(event.usageId)) continue
        seen.add(event.usageId)
        lines.push(JSON.stringify(event) + '\n')
      }
      if (lines.length) {
        // Legacy logs may end with a complete record without a newline.
        appendFileSync(file, '\n' + lines.join(''))
        entry.store.ingestFile(file)
      }
    }
    return unmatched
  }

  setPaused(projectId: string, paused: boolean): CentralProject | undefined {
    this.loadProject(projectId, false)
    const entry = this.entries.get(projectId)
    if (entry === undefined) return undefined
    const previous = entry.project
    const updatedAt = typeof previous.updatedAt === 'number' ? Date.now() : new Date().toISOString()
    const next: CentralProject = { ...previous, paused, updatedAt }
    const file = join(this.projectsRoot, projectId, 'project.json')
    writeJsonAtomic(file, next)
    entry.project = next
    this.notify(projectId, null)
    return next
  }

  onUpdate(listener: CentralUpdateListener): void {
    this.listeners.add(listener)
  }

  offUpdate(listener: CentralUpdateListener): void {
    this.listeners.delete(listener)
  }

  async close(): Promise<void> {
    await this.watcher.close()
  }

  private refresh(notify = false): void {
    if (!existsSync(this.projectsRoot)) return
    let directories: string[]
    try {
      directories = readdirSync(this.projectsRoot)
        .filter((id) => {
          try {
            return statSync(join(this.projectsRoot, id)).isDirectory()
          } catch {
            return false
          }
        })
    } catch {
      return
    }
    const present = new Set(directories)
    for (const id of directories) this.loadProject(id, notify)
    for (const id of [...this.entries.keys()]) {
      if (!present.has(id) || !existsSync(join(this.projectsRoot, id, 'project.json'))) {
        this.entries.delete(id)
        if (notify) this.notify(id, null)
      }
    }
  }

  private loadProject(projectId: string, notify: boolean): Entry | undefined {
    if (projectId.length === 0 || projectId === '.' || projectId === '..' || projectId.includes('/') || projectId.includes('\\')) {
      return undefined
    }
    const directory = join(this.projectsRoot, projectId)
    const file = join(directory, 'project.json')
    const project = readProject(file, projectId)
    if (project === undefined) return undefined
    const previous = this.entries.get(projectId)
    if (previous !== undefined) {
      if (!sameProject(previous.project, project)) {
        previous.project = project
        if (notify) this.notify(projectId, null)
      }
      return previous
    }
    const store = new SessionStore()
    store.onUpdate((sessionId) => this.notify(projectId, sessionId))
    store.reloadFromDirectory(join(directory, 'sessions'))
    const entry = { project, store }
    this.entries.set(projectId, entry)
    if (notify) this.notify(projectId, null)
    return entry
  }

  private onFileAddOrChange(path: string): void {
    const parts = relative(this.projectsRoot, path).split(sep)
    if (parts.length === 2 && parts[1] === 'project.json') {
      this.loadProject(parts[0], true)
      return
    }
    if (parts.length !== 3 || parts[1] !== 'sessions' || !parts[2].endsWith('.jsonl')) return
    const entry = this.entries.get(parts[0]) ?? this.loadProject(parts[0], true)
    entry?.store.ingestFile(path)
  }

  private onFileRemoved(path: string): void {
    const parts = relative(this.projectsRoot, path).split(sep)
    if (parts.length === 2 && parts[1] === 'project.json') {
      if (this.entries.delete(parts[0])) this.notify(parts[0], null)
      return
    }
    if (parts.length !== 3 || parts[1] !== 'sessions' || !parts[2].endsWith('.jsonl')) return
    this.entries.get(parts[0])?.store.removeFile(path)
  }

  private notify(projectId: string, sessionId: string | null): void {
    for (const listener of this.listeners) listener(projectId, sessionId)
  }
}
