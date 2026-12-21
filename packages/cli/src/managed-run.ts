import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CLI_IDS, loadPipelineManifest, type Target } from '@recastflow/core'
import type { openRuntime as openRuntimeType, Run } from '@recastflow/runtime'

async function usingRuntime(cwd: string, stateDir: string | undefined, action: (runtime: ReturnType<typeof openRuntimeType>) => Promise<void>, worker = true) {
  let runtime: ReturnType<typeof openRuntimeType> | undefined
  try {
    const { openRuntime } = await import('@recastflow/runtime')
    runtime = openRuntime(cwd, undefined, stateDir === undefined ? undefined : resolve(cwd, stateDir), { worker })
    await action(runtime)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally { await runtime?.close() }
}

async function waitForRun(runtime: ReturnType<typeof openRuntimeType>, id: string) {
  const stop = () => { runtime.cancel(id) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    let current: Run | undefined
    while ((current = runtime.get(id)) && ['queued', 'running', 'cancelling'].includes(current.status)) {
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    console.log(JSON.stringify(current))
    process.exitCode = current?.status === 'succeeded' ? 0 : current?.status === 'waiting_approval' ? 3 : 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

export async function runManagedFile(file: string, opts: { cwd?: string; target?: string; inputs?: string; stateDir?: string }) {
  const cwd = resolve(opts.cwd ?? process.cwd())
  await usingRuntime(cwd, opts.stateDir, async runtime => {
    if (!file.endsWith('.manifest.json')) throw new Error('pipeline execution requires a compiled .manifest.json; use --plan for YAML')
    const loaded = loadPipelineManifest(readFileSync(resolve(cwd, file), 'utf8'))
    if (!loaded.ok) throw new Error(loaded.error)
    const target = (opts.target ?? loaded.manifest.pipeline.targets[0]) as Target
    if (!CLI_IDS.includes(target)) throw new Error('invalid target')
    const run = runtime.start(loaded.manifest, target, opts.inputs === undefined ? {} : JSON.parse(opts.inputs))
    console.error(`Managed run: ${run.id}`)
    await waitForRun(runtime, run.id)
  })
}

export async function manageRun(action: string, id: string | undefined, opts: { cwd: string; stateDir?: string; confirm?: boolean }) {
  await usingRuntime(resolve(opts.cwd), opts.stateDir, async runtime => {
    if (action === 'list') {
      console.log(JSON.stringify(runtime.list().map(({ id, status, target, manifest }) => ({ id, status, target, pipeline: manifest.pipeline.name }))))
      return
    }
    if (!id) throw new Error('run id required')
    if (action === 'approve' || action === 'reject') {
      runtime.decide(id, action === 'approve')
      await waitForRun(runtime, id)
      return
    }
    if (action === 'retry') {
      runtime.retry(id, opts.confirm === true)
      await waitForRun(runtime, id)
      return
    }
    if (action === 'cancel') console.log(JSON.stringify(runtime.cancel(id)))
    else if (action === 'events') console.log(JSON.stringify(runtime.events(id)))
    else if (action === 'show') {
      const run = runtime.get(id)
      if (!run) throw new Error('run not found')
      console.log(JSON.stringify(run))
    } else throw new Error('expected list, show, events, cancel, approve, reject, or retry')
  }, action === 'approve' || action === 'reject' || action === 'retry')
}
