import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { findInputPlaceholders, formatPipelineManifest, loadPipelineManifest, type PipelineManifest, type PipelineNode, type Target } from '@recastflow/core'
import { executeTask } from './process.js'

type TaskStatus = 'pending' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'interrupted'
type RunStatus = Exclude<TaskStatus, 'pending' | 'skipped'> | 'queued' | 'cancelling'
type Inputs = Record<string, string | string[]>
export type TaskExecution = {
  node: PipelineNode; target: Target; cwd: string; inputs: Inputs; signal: AbortSignal
  log: (stream: 'stdout' | 'stderr', text: string) => void
}
export type Executor = (task: TaskExecution) => Promise<{ exitCode: number; sessionId?: string }>
export type Attempt = { number: number; status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: number; finishedAt?: number; sessionId?: string; exitCode?: number; error?: string }
export type TaskRun = { id: string; status: TaskStatus; sessionId?: string; exitCode?: number; attempts?: Attempt[] }
export type Run = { id: string; projectRoot: string; createdAt: number; target: Target; status: RunStatus;
  manifest: PipelineManifest; inputs: Inputs; tasks: TaskRun[]; error?: string }

export class RuntimeError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message) }
}

export function linearTasks(manifest: PipelineManifest, target: Target): PipelineNode[] {
  const { pipeline, ir } = manifest
  const invalid = () => new RuntimeError(422, 'managed runs require an unconditional linear chain of Agent, Command and human Approval tasks')
  if (!pipeline.targets.includes(target)) throw new RuntimeError(422, 'target not declared by pipeline')
  if (Object.keys(ir.scopes).length || ir.maxParallel !== 1 || ir.verify.length || pipeline.env?.length) throw invalid()
  const nodes = new Map(pipeline.nodes.map(node => [node.id, node]))
  const next = new Map<string, string>()
  const incoming = new Set<string>()
  for (const edge of ir.top.edges) {
    if (edge.when !== 'always' || next.has(edge.from) || incoming.has(edge.to)) throw invalid()
    next.set(edge.from, edge.to)
    incoming.add(edge.to)
  }
  const starts = [...nodes.keys()].filter(id => !incoming.has(id))
  if (starts.length !== 1) throw invalid()
  const ordered: PipelineNode[] = []
  for (let id: string | undefined = starts[0]; id !== undefined; id = next.get(id)) {
    const node = nodes.get(id)
    if (!node || ordered.length >= nodes.size || node.retry || node.continueOnError || node.outputs?.length || node.verify?.length) throw invalid()
    if (node.type !== 'agent' && node.type !== 'command' && !(node.type === 'gate' && node.mode === 'human')) throw invalid()
    if (node.type === 'command' && findInputPlaceholders(node.command ?? '').length) throw new RuntimeError(422, 'managed commands do not expand input placeholders; use RECASTFLOW_INPUTS_JSON')
    if (node.type === 'agent' && target === 'opencode' && node.tools !== undefined) throw new RuntimeError(422, 'managed OpenCode agents do not support a node-level tools list')
    ordered.push(node)
  }
  if (ordered.length !== nodes.size) throw invalid()
  return ordered
}

function resolveInputs(manifest: PipelineManifest, value: unknown): Inputs {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RuntimeError(400, 'inputs must be an object')
  const entries = value as Record<string, unknown>
  const inputs: Inputs = Object.create(null)
  const declarations = manifest.ir.inputs
  for (const key of Object.keys(entries)) {
    if (!declarations.some(input => input.name === key)) throw new RuntimeError(400, `undeclared input: ${key}`)
  }
  for (const input of declarations) {
    const candidate = Object.hasOwn(entries, input.name) ? entries[input.name] : input.default
    if (candidate === undefined && !input.required) continue
    if (!(input.type === 'string' ? typeof candidate === 'string' : Array.isArray(candidate) && candidate.every(item => typeof item === 'string'))) {
      throw new RuntimeError(400, `input ${input.name} requires ${input.type}`)
    }
    inputs[input.name] = candidate as string | string[]
  }
  return inputs
}

const leaseMs = 15_000
type Stored = { body: string; owner: string | null }

export function openRuntime(projectRoot: string, executor: Executor = executeTask, stateRoot = join(projectRoot, '.caesarflow'), options: { worker?: boolean } = {}) {
  projectRoot = resolve(projectRoot)
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  mkdirSync(stateRoot, { recursive: true })
  const db = new DatabaseSync(join(stateRoot, 'runs.sqlite'))
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, status TEXT NOT NULL, owner TEXT, lease INTEGER, created INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, run TEXT NOT NULL, task TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, attempt INTEGER);
    CREATE INDEX IF NOT EXISTS events_run ON events(run,seq);
    CREATE TABLE IF NOT EXISTS runtime_project(id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL);`)
  const owner = randomUUID()
  const active = new Map<string, { abort: AbortController; done: Promise<void> }>()
  let closing = false
  let closePromise: Promise<void> | undefined

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  }
  try {
    transaction(() => {
      const expected = db.prepare('SELECT root FROM runtime_project WHERE id=1').get()?.root
      const matches = (root: unknown) => typeof root === 'string' && (process.platform === 'win32'
        ? resolve(root).toLowerCase() === projectRoot.toLowerCase() : resolve(root) === projectRoot)
      if (expected !== undefined ? !matches(expected) : db.prepare("SELECT DISTINCT json_extract(body, '$.projectRoot') AS root FROM runs").all().some(item => !matches(item.root))) {
        throw new RuntimeError(409, 'run state belongs to a different project')
      }
      if (expected === undefined) db.prepare('INSERT INTO runtime_project(id,root) VALUES(1,?)').run(projectRoot)
      if (!db.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'attempt')) db.exec('ALTER TABLE events ADD COLUMN attempt INTEGER')
    })
  } catch (error) {
    db.close()
    throw error
  }
  const row = (id: string) => db.prepare('SELECT body,owner FROM runs WHERE id=?').get(id) as Stored | undefined
  const decode = (stored: Stored) => JSON.parse(stored.body) as Run
  const get = (id: string) => { const stored = row(id); return stored && decode(stored) }
  const required = (id: string) => get(id) ?? (() => { throw new RuntimeError(404, 'run not found') })()
  const event = (id: string, kind: string, text: string, task?: string, attempt?: number) =>
    db.prepare('INSERT INTO events(run,task,kind,text,ts,attempt) VALUES(?,?,?,?,?,?)').run(id, task ?? null, kind, text, Date.now(), attempt ?? null)
  function save(run: Run, owned: boolean) {
    db.prepare('UPDATE runs SET status=?,owner=?,lease=?,body=? WHERE id=?').run(run.status, owned ? owner : null,
      owned ? Date.now() + leaseMs : null, JSON.stringify(run), run.id)
    event(run.id, 'state', run.status)
  }
  function end(run: Run, status: 'cancelled' | 'failed' | 'interrupted', error?: string) {
    run.status = status
    run.error = error
    for (const task of run.tasks) {
      if (task.status === 'running' || task.status === 'waiting_approval') {
        task.status = status
        const attempt = task.attempts?.at(-1)
        if (attempt?.status === 'running') Object.assign(attempt, { status, error, finishedAt: Date.now() })
      } else if (task.status === 'pending' && status !== 'interrupted') task.status = 'skipped'
    }
    save(run, false)
  }

  async function drive(id: string, signal: AbortSignal) {
    for (;;) {
      const next = transaction(() => {
        const stored = row(id)
        if (!stored || stored.owner !== owner) return
        const run = decode(stored)
        if (run.status === 'cancelling') { end(run, 'cancelled'); return }
        const task = run.tasks.find(item => item.status === 'pending')
        if (!task) { run.status = 'succeeded'; save(run, false); return }
        const node = run.manifest.pipeline.nodes.find(item => item.id === task.id)!
        if (node.type === 'gate') {
          task.status = run.status = 'waiting_approval'
          save(run, false)
          return
        }
        task.status = 'running'
        run.status = 'running'
        const attempts = task.attempts ??= []
        const number = attempts.length + 1
        attempts.push({ number, status: 'running', startedAt: Date.now() })
        save(run, true)
        return { run, node, number }
      })
      if (!next) return
      let budget = 64_000
      let result: Awaited<ReturnType<Executor>> | undefined
      let error: string | undefined
      try {
        result = await executor({ node: next.node, target: next.run.target, cwd: projectRoot, inputs: next.run.inputs, signal,
          log(stream, text) {
            const bounded = text.slice(0, budget)
            if (!bounded) return
            budget -= bounded.length
            transaction(() => {
              if (row(id)?.owner === owner) event(id, stream, bounded, next.node.id, next.number)
            })
          } })
      } catch (cause) { error = cause instanceof Error ? cause.message : String(cause) }
      const advance = transaction(() => {
        const stored = row(id)
        if (!stored || stored.owner !== owner) return false
        const run = decode(stored)
        const task = run.tasks.find(item => item.id === next.node.id)!
        const attempt = task.attempts!.at(-1)!
        task.sessionId = result?.sessionId
        task.exitCode = result?.exitCode
        attempt.sessionId = result?.sessionId
        attempt.exitCode = result?.exitCode
        if (run.status === 'cancelling') { end(run, 'cancelled'); return false }
        if (signal.aborted) { end(run, 'interrupted', 'runtime stopped during task'); return false }
        if (result?.exitCode !== 0) { end(run, 'failed', error ?? `task exited with code ${result?.exitCode}`); return false }
        task.status = 'succeeded'
        attempt.status = 'succeeded'
        attempt.finishedAt = Date.now()
        save(run, true)
        return true
      })
      if (!advance) return
    }
  }

  function dispatch(id: string) {
    if (closing || active.has(id)) return
    const claim = transaction(() => {
      const run = required(id)
      if (run.status !== 'queued') return false
      run.status = 'running'
      save(run, true)
      return true
    })
    if (!claim) return
    const abort = new AbortController()
    const done = drive(id, abort.signal).catch(cause => {
      transaction(() => {
        const stored = row(id)
        if (stored?.owner === owner) end(decode(stored), 'failed', cause instanceof Error ? cause.message : String(cause))
      })
    }).finally(() => { active.delete(id) })
    active.set(id, { abort, done })
  }

  function tick() {
    const queued = transaction(() => {
      db.prepare('UPDATE runs SET lease=? WHERE owner=?').run(Date.now() + leaseMs, owner)
      if (closing) return []
      for (const expired of db.prepare('SELECT body,owner FROM runs WHERE lease<?').all(Date.now())) {
        const run = decode(expired as Stored)
        end(run, 'interrupted', 'previous runtime stopped; verify the earlier process has ended and review workspace changes before retrying')
      }
      return db.prepare("SELECT id FROM runs WHERE status='queued' ORDER BY created").all()
    })
    for (const [id, execution] of active) {
      const stored = row(id)
      if (!stored || stored.owner !== owner || decode(stored).status === 'cancelling') execution.abort.abort()
    }
    for (const item of queued) dispatch(String(item.id))
  }
  if (options.worker !== false) tick()
  const timer = options.worker === false ? undefined : setInterval(tick, 1_000)
  timer?.unref()

  return {
    get,
    list: () => db.prepare('SELECT body,owner FROM runs ORDER BY created DESC, rowid DESC LIMIT 100').all().map(item => decode(item as Stored)),
    events(id: string, after = 0) {
      required(id)
      return db.prepare('SELECT seq,task,kind,text,ts,attempt FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 200').all(id, after)
    },
    start(manifest: PipelineManifest, target: Target, inputs: unknown = {}) {
      const loaded = loadPipelineManifest(formatPipelineManifest(manifest))
      if (!loaded.ok) throw new RuntimeError(422, loaded.error)
      const snapshot = loaded.manifest
      const run: Run = { id: randomUUID(), projectRoot, target, manifest: snapshot, createdAt: Date.now(), status: 'queued',
        inputs: resolveInputs(snapshot, inputs), tasks: linearTasks(snapshot, target).map(node => ({ id: node.id, status: 'pending' })) }
      transaction(() => {
        db.prepare('INSERT INTO runs(id,status,created,body) VALUES(?,?,?,?)').run(run.id, run.status, run.createdAt, JSON.stringify(run))
        event(run.id, 'state', run.status)
      })
      dispatch(run.id)
      return required(run.id)
    },
    cancel(id: string) {
      transaction(() => {
        const stored = row(id)
        if (!stored) throw new RuntimeError(404, 'run not found')
        const run = decode(stored)
        if (run.status === 'running') {
          run.status = 'cancelling'
          db.prepare('UPDATE runs SET status=?,body=? WHERE id=?').run(run.status, JSON.stringify(run), id)
          event(id, 'state', run.status)
        } else if (run.status === 'queued' || run.status === 'waiting_approval') end(run, 'cancelled')
      })
      active.get(id)?.abort.abort()
      return required(id)
    },
    decide(id: string, approved: boolean, taskId?: string) {
      transaction(() => {
        const run = required(id)
        if (run.status !== 'waiting_approval') throw new RuntimeError(409, 'run is not waiting for approval')
        const task = run.tasks.find(item => item.status === 'waiting_approval')!
        if (taskId !== undefined && task.id !== taskId) throw new RuntimeError(409, 'the waiting approval task changed; reload the run')
        event(id, 'approval', approved ? 'approved' : 'rejected', task.id)
        if (!approved) { end(run, 'failed', 'approval rejected'); return }
        task.status = 'succeeded'
        run.status = run.tasks.some(item => item.status === 'pending') ? 'queued' : 'succeeded'
        save(run, false)
      })
      dispatch(id)
      return required(id)
    },
    retry(id: string, confirm: boolean) {
      if (confirm !== true) throw new RuntimeError(400, 'confirm the interrupted task can be rerun in this workspace')
      transaction(() => {
        const run = required(id)
        if (run.status !== 'interrupted' || active.has(id)) throw new RuntimeError(409, 'run is not interrupted or its previous executor is still stopping')
        for (const task of run.tasks) {
          if (task.status !== 'interrupted' && task.status !== 'skipped') continue
          task.status = 'pending'
          delete task.sessionId
          delete task.exitCode
        }
        delete run.error
        run.status = 'queued'
        event(id, 'retry', 'explicit retry confirmed')
        save(run, false)
      })
      dispatch(id)
      return required(id)
    },
    close() {
      if (closePromise) return closePromise
      closing = true
      for (const execution of active.values()) execution.abort.abort()
      closePromise = Promise.all([...active.values()].map(item => item.done)).finally(() => {
        clearInterval(timer)
        db.close()
      }).then(() => undefined)
      return closePromise
    },
  }
}
