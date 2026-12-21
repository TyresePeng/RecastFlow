import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compilePipelineManifest } from '@recastflow/core'
import { expect, it, vi } from 'vitest'
import { linearTasks, openRuntime } from '../src/index.js'
import type { Executor } from '../src/index.js'

const manifest = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
  nodes: [{ id: 'agent', type: 'agent', instructions: 'Review ${input.subject}' },
    { id: 'check', type: 'command', command: 'node --version' }, { id: 'approval', type: 'gate', mode: 'human' }],
  inputs: [{ name: 'subject', required: true }], edges: [['agent', 'check'], ['check', 'approval']] })

it('checks target capability before executing and accepts authored shell variables', () => {
  const manifest = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'preflight', targets: ['claude-code', 'opencode'],
    nodes: [{ id: 'check', type: 'command', command: 'echo "${HOME}"' }, { id: 'agent', type: 'agent', tools: ['Read'] }],
    edges: [['check', 'agent']],
  })
  expect(linearTasks(manifest, 'claude-code').map(node => node.id)).toEqual(['check', 'agent'])
  expect(() => linearTasks(manifest, 'opencode')).toThrow(/tools list/)
})

it('persists an approval and its exact snapshot across restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-'))
  const executor = vi.fn(async () => ({ exitCode: 0 }))
  const runtime = openRuntime(root, executor)
  try {
    expect(() => runtime.start(manifest, 'claude-code', { subject: 'docs', other: 'no' })).toThrow('other')
    const { id } = runtime.start(manifest, 'claude-code', { subject: 'docs' })
    await vi.waitFor(() => expect(runtime.get(id)?.status).toBe('waiting_approval'))
    await runtime.close()
    const reopened = openRuntime(root, executor)
    try {
      expect(reopened.get(id)?.manifest.manifestHash).toBe(manifest.manifestHash)
      expect(reopened.get(id)?.tasks.map(task => task.status)).toEqual(['succeeded', 'succeeded', 'waiting_approval'])
      reopened.decide(id, true)
      expect(reopened.get(id)?.status).toBe('succeeded')
      expect(executor).toHaveBeenCalledTimes(2)
    } finally { await reopened.close() }
  } finally {
    await runtime.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('cancels a running task and does not start the next task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-'))
  const executor = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { exitCode: 1 }
  })
  const runtime = openRuntime(root, executor)
  try {
    const { id } = runtime.start(manifest, 'claude-code', { subject: 'docs' })
    runtime.cancel(id)
    await vi.waitFor(() => expect(runtime.get(id)?.status).toBe('cancelled'))
    expect(runtime.get(id)?.tasks.map(task => task.status)).toEqual(['cancelled', 'skipped', 'skipped'])
    expect(executor).toHaveBeenCalledTimes(1)
  } finally {
    await runtime.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('resumes only with an explicit retry, preserving attempts and already completed tasks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-retry-'))
  const executions: string[] = []
  const executor: Executor = async ({ node, signal, log }) => {
    executions.push(node.id)
    log('stdout', `attempt ${executions.length}`)
    if (executions.length === 2 && !signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    return { exitCode: 0 }
  }
  const first = openRuntime(root, executor)
  try {
    const { id } = first.start(manifest, 'claude-code', { subject: 'docs' })
    await vi.waitFor(() => expect(executions).toEqual(['agent', 'check']))
    await first.close()
    const reopened = openRuntime(root, executor)
    try {
      expect(reopened.get(id)?.status).toBe('interrupted')
      expect(executions).toEqual(['agent', 'check'])
      expect(() => reopened.retry(id, false)).toThrow(/confirm/i)
      reopened.retry(id, true)
      await vi.waitFor(() => expect(reopened.get(id)?.status).toBe('waiting_approval'))
      expect(executions).toEqual(['agent', 'check', 'check'])
      expect(reopened.get(id)?.tasks[1]?.attempts).toEqual([
        expect.objectContaining({ number: 1, status: 'interrupted', finishedAt: expect.any(Number) }),
        expect.objectContaining({ number: 2, status: 'succeeded', exitCode: 0 }),
      ])
      expect(reopened.events(id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ task: 'check', kind: 'stdout', text: 'attempt 2', attempt: 1 }),
        expect.objectContaining({ task: 'check', kind: 'stdout', text: 'attempt 3', attempt: 2 }),
      ]))
      expect(() => reopened.retry(id, true)).toThrow(/not interrupted/i)
      expect(reopened.decide(id, true).status).toBe('succeeded')
    } finally { await reopened.close() }
  } finally {
    await first.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('does not run a queued task from another project when a state directory is misconfigured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-scope-'))
  const scope = join(root, 'state')
  const a = openRuntime(join(root, 'a'), async () => ({ exitCode: 0 }), scope)
  let other: ReturnType<typeof openRuntime> | undefined
  try {
    const { id } = a.start(manifest, 'claude-code', { subject: 'docs' })
    expect(() => { other = openRuntime(join(root, 'b'), vi.fn(), scope) }).toThrow(/different project/i)
    await vi.waitFor(() => expect(a.get(id)?.status).toBe('waiting_approval'))
  } finally {
    await other?.close()
    await a.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('runs the authored command with declared input bytes conveyed as environment data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-command-'))
  const runtime = openRuntime(root)
  try {
    const command = `${process.platform === 'win32' ? `"${process.execPath}"` : `'${process.execPath}'`} -e "require('node:fs').writeFileSync('seen.json',process.env.RECASTFLOW_INPUTS_JSON)"`
    const snapshot = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'command', targets: ['opencode'],
      inputs: [{ name: 'subject', required: true }], nodes: [{ id: 'command', type: 'command', command }] })
    const input = { subject: 'literal " & spaces ; $text' }
    const { id } = runtime.start(snapshot, 'opencode', input)
    await vi.waitFor(() => expect(runtime.get(id)?.status).toBe('succeeded'))
    expect(JSON.parse(readFileSync(join(root, 'seen.json'), 'utf8'))).toEqual(input)
  } finally {
    await runtime.close()
    rmSync(root, { force: true, recursive: true })
  }
})

it('keeps the execution lease during graceful shutdown and leaves queued work to workers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-runtime-owner-'))
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  let finish!: () => void
  const worker = openRuntime(root, async () => {
    await new Promise<void>(resolve => { finish = resolve })
    return { exitCode: 0 }
  })
  const db = new DatabaseSync(join(root, '.caesarflow', 'runs.sqlite'))
  try {
    const { id } = worker.start(manifest, 'claude-code', { subject: 'docs' })
    const lease = () => Number(db.prepare('SELECT lease FROM runs WHERE id=?').get(id)?.lease)
    const originalLease = lease()
    const close = worker.close()
    await expect.poll(lease, { timeout: 3500 }).toBeGreaterThan(originalLease)
    finish()
    await close
    const stored = db.prepare('SELECT body FROM runs WHERE id=?').get(id)!
    const run = JSON.parse(String(stored.body))
    run.status = 'queued'
    db.prepare("UPDATE runs SET status='queued', body=? WHERE id=?").run(JSON.stringify(run), id)
    const executor = vi.fn(async () => ({ exitCode: 0 }))
    const reader = openRuntime(root, executor, undefined, { worker: false })
    try {
      expect(reader.list()[0]?.status).toBe('queued')
      expect(reader.get(id)?.status).toBe('queued')
      expect(reader.events(id).length).toBeGreaterThan(0)
      expect(executor).not.toHaveBeenCalled()
    } finally { await reader.close() }
  } finally {
    finish()
    await worker.close()
    db.close()
    rmSync(root, { force: true, recursive: true })
  }
})
