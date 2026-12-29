import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { openRuntime, RuntimeError } from '@recastflow/runtime'
import { CLI_IDS, type Target } from '@recastflow/core'
import { requireProjectManifest } from './manifest-catalog.js'

export type RunProject = { root: string; stateRoot?: string }

export function registerManagedRuns(app: FastifyInstance, resolveProject: (req: FastifyRequest) => RunProject) {
  const runtimes = new Map<string, ReturnType<typeof openRuntime>>()
  const streams = new Set<import('node:http').ServerResponse>()
  const getRuntime = (project: RunProject) => {
    const key = project.stateRoot ?? join(project.root, '.caesarflow')
    let runtime = runtimes.get(key)
    if (!runtime) {
      runtime = openRuntime(project.root, undefined, key)
      runtimes.set(key, runtime)
    }
    return runtime
  }
  app.addHook('preClose', async () => { for (const stream of streams) stream.end() })
  app.addHook('onClose', async () => { await Promise.all([...runtimes.values()].map(runtime => runtime.close())) })

  app.post<{ Params: { name: string }; Body: { target?: Target; inputs?: unknown; manifestHash?: string } }>(
    '/api/pipelines/:name/runs', async (req, reply) => {
      const project = resolveProject(req)
      const { manifest } = requireProjectManifest(project.root, req.params.name)
      if (req.body?.manifestHash !== manifest.manifestHash) throw new RuntimeError(409, 'pipeline changed; reload before running')
      const target = req.body?.target ?? manifest.pipeline.targets[0]
      if (!CLI_IDS.includes(target)) throw new RuntimeError(400, 'invalid target')
      return reply.code(201).send(getRuntime(project).start(manifest, target, req.body?.inputs ?? {}))
    },
  )
  app.get('/api/runs', async req => getRuntime(resolveProject(req)).list().map(({ id, createdAt, target, status, manifest }) => ({
    id, createdAt, target, status, pipeline: manifest.pipeline.name, manifestHash: manifest.manifestHash,
  })))
  registerRunRoutes(app, '/api/runs', req => getRuntime(resolveProject(req)), streams)
}

function registerRunRoutes(app: FastifyInstance, prefix: string, runtimeFor: (req: FastifyRequest) => ReturnType<typeof openRuntime>,
  streams: Set<import('node:http').ServerResponse>) {
  app.get<{ Params: { id: string } }>(`${prefix}/:id`, async req => {
    const run = runtimeFor(req).get(req.params.id)
    if (!run) throw new RuntimeError(404, 'run not found')
    return run
  })
  app.post<{ Params: { id: string } }>(`${prefix}/:id/cancel`, async req => runtimeFor(req).cancel(req.params.id))
  app.post<{ Params: { id: string }; Body: { approved?: unknown; taskId?: unknown } }>(`${prefix}/:id/approval`, async req => {
    if (typeof req.body?.approved !== 'boolean') throw new RuntimeError(400, 'approved must be a boolean')
    if (typeof req.body?.taskId !== 'string') throw new RuntimeError(400, 'taskId is required')
    return runtimeFor(req).decide(req.params.id, req.body.approved, req.body.taskId)
  })
  app.post<{ Params: { id: string }; Body: { confirm?: unknown } }>(`${prefix}/:id/retry`, async req =>
    runtimeFor(req).retry(req.params.id, req.body?.confirm === true))
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(`${prefix}/:id/events`, async req =>
    runtimeFor(req).events(req.params.id, Math.max(0, Number(req.query.after) || 0)))
  app.get<{ Params: { id: string } }>(`${prefix}/:id/stream`, async (req, reply) => {
    const runtime = runtimeFor(req)
    const { id } = req.params
    if (!runtime.get(id)) throw new RuntimeError(404, 'run not found')
    reply.hijack()
    const stream = reply.raw
    streams.add(stream)
    stream.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    let previous = ''
    let blocked = false
    const push = () => {
      if (blocked || stream.destroyed || stream.writableEnded) return
      const next = JSON.stringify(runtime.get(id))
      if (previous !== next) {
        previous = next
        blocked = !stream.write(`data: ${next}\n\n`)
      } else blocked = !stream.write(': keepalive\n\n')
    }
    const timer = setInterval(push, 1000)
    const cleanup = () => { clearInterval(timer); streams.delete(stream) }
    stream.on('drain', () => { blocked = false })
    stream.once('close', cleanup)
    stream.once('error', cleanup)
    push()
  })
}
