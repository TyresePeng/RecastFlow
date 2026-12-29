import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ID_PATTERN, loadPipelineManifest, validateGraph } from '@recastflow/core'
import { executePlans, planDeploy } from '@recastflow/adapters'
import { linearTasks, RuntimeError } from '@recastflow/runtime'
import { deploymentFingerprint } from './deployment-preview.js'
import { registerPipelineTemplates } from './pipeline-templates.js'

const suffix = '.manifest.json'

function managedTargets(entry: ReturnType<typeof requireProjectManifest>) {
  return entry.targets.map(target => {
    try { linearTasks(entry.manifest, target); return { target, supported: true as const } }
    catch (error) {
      if (!(error instanceof RuntimeError)) throw error
      return { target, supported: false as const, error: error.message }
    }
  })
}

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}

function readEntry(root: string, name: string) {
  if (!ID_PATTERN.test(name)) fail(400, 'invalid pipeline name')
  const file = `${name}${suffix}`
  const path = join(root, 'pipelines', 'generated', file)
  try {
    if (!lstatSync(path).isFile()) return undefined
    const loaded = loadPipelineManifest(readFileSync(path, 'utf8'))
    if (!loaded.ok) return { name, file, valid: false as const, error: loaded.error }
    const { manifest } = loaded
    const { pipeline } = manifest
    if (pipeline.name !== name) return { name, file, valid: false as const, error: 'manifest name does not match filename' }
    return { name, file, valid: true as const, description: pipeline.description, targets: pipeline.targets,
      nodes: pipeline.nodes.length, manifestHash: manifest.manifestHash, manifest }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function requireProjectManifest(root: string, name: string) {
  const entry = readEntry(root, name)
  if (!entry) fail(404, 'pipeline manifest not found')
  if (!entry.valid) fail(422, entry.error)
  return entry
}

export type CatalogProject = { id: string; root: string }

export function registerManifestCatalog(app: FastifyInstance, roots: (req: FastifyRequest) => CatalogProject[], deployRoot?: string, templateWriteRoot?: string) {
  registerPipelineTemplates(app, roots, templateWriteRoot)
  const rootFor = (req: FastifyRequest) => {
    const [root, ...rest] = roots(req)
    if (!root || rest.length > 0) fail(400, 'select a project')
    return root
  }
  app.get('/api/pipelines', async req => roots(req).flatMap(({ root, id }) => {
    let names: string[]
    try {
      names = readdirSync(join(root, 'pipelines', 'generated'), { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
        .map(entry => entry.name.slice(0, -suffix.length)).filter(name => ID_PATTERN.test(name)).sort()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    return names.map(name => readEntry(root, name)).filter(entry => entry !== undefined).map(entry => {
      if (!entry.valid) return { ...entry, projectId: id }
      const { manifest, ...summary } = entry
      void manifest
      return { ...summary, projectId: id, managed: managedTargets(entry) }
    })
  }))

  // Detect source filenames for onboarding without reading or executing the source.
  app.get('/api/pipeline-sources', async req => {
    const { root } = rootFor(req)
    try {
      const entries = readdirSync(join(root, 'pipelines'), { withFileTypes: true })
      return { count: entries.filter(entry => entry.isFile() && /(?:\.pipeline\.ts|\.cf\.yaml)$/.test(entry.name)).length }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { count: 0 }
      throw error
    }
  })

  app.get<{ Params: { name: string } }>('/api/pipelines/:name', async req => {
    const { root, id } = rootFor(req)
    const entry = requireProjectManifest(root, req.params.name)
    return { ...entry, projectId: id, managed: managedTargets(entry) }
  })

  for (const action of ['diff', 'deploy'] as const) {
    app.post<{ Params: { name: string }; Body: { targets?: unknown; confirm?: unknown; fingerprint?: unknown } }>(
      `/api/pipelines/:name/${action}`, async (req, reply) => {
        const { root } = rootFor(req)
        const body = req.body ?? {}
        if (action === 'deploy' && body.confirm !== true) fail(400, 'deploy requires confirm: true')
        const { manifest } = requireProjectManifest(root, req.params.name)
        const { pipeline } = manifest
        const targets = body.targets ?? pipeline.targets
        if (!Array.isArray(targets) || targets.some(target => typeof target !== 'string')) fail(400, 'targets must be an array of strings')
        const destination = deployRoot ?? root
        const planned = planDeploy(root, pipeline, targets, { deployRoot })
        if (planned.status !== 'planned' && planned.status !== 'unchanged') return reply.code(422).send(planned)
        const warnings = validateGraph(pipeline).filter(issue => issue.level === 'warning')
        const fingerprint = deploymentFingerprint(root, destination, manifest.manifestHash, planned.plans)
        if (action === 'diff') return {
          plans: planned.plans.map(({ target, files, diffs, counts }) => ({ target, files, diffs, counts })), warnings, fingerprint,
        }
        if (body.fingerprint !== fingerprint) fail(409, '部署内容已变化，请重新生成预览')
        return planned.status === 'unchanged' ? { results: [], unchanged: true, warnings }
          : { results: executePlans(destination, planned.plans), warnings }
      },
    )
  }
}
