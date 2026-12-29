import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { BUILTIN_PIPELINES } from '@recastflow/adapters'
import { compilePipelineManifest, formatPipelineManifest, loadPipeline } from '@recastflow/core'
import { stringify } from 'yaml'
import type { CatalogProject } from './manifest-catalog.js'

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}

function projectFolder(root: string, writeRoot?: string): string {
  try {
    const folder = realpathSync(root)
    if (!statSync(folder).isDirectory()) fail(409, '项目目录不可用')
    if (writeRoot !== undefined) {
      const path = relative(realpathSync(writeRoot), folder)
      if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) fail(403, '此项目在当前工作台中只读')
    }
    return folder
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') fail(409, '项目目录不可用')
    throw error
  }
}

export function canApplyPipelineTemplate(root: string, writeRoot?: string): boolean {
  try { projectFolder(root, writeRoot); return true }
  catch { return false }
}

function entry(path: string) {
  try { return lstatSync(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function requireDirectory(path: string): void {
  const current = entry(path)
  if (current === undefined) mkdirSync(path)
  else if (!current.isDirectory()) fail(409, '流水线目录不是普通目录，无法应用模板')
}

export function registerPipelineTemplates(app: FastifyInstance, roots: (req: FastifyRequest) => CatalogProject[], writeRoot?: string): void {
  function template(name: string) {
    if (!Object.hasOwn(BUILTIN_PIPELINES, name)) fail(404, '找不到内置流水线模板')
    return BUILTIN_PIPELINES[name]!
  }

  app.get<{ Params: { name: string } }>('/api/pipeline-templates/:name', async req => template(req.params.name))

  app.post<{ Params: { name: string }; Querystring: { projectId?: unknown }; Body: { confirm?: unknown; projectId?: unknown } }>(
    '/api/pipeline-templates/:name/apply', async (req, reply) => {
      const id = req.query.projectId
      if (typeof id !== 'string' || !id) fail(400, '请选择目标项目')
      if (req.body?.confirm !== true) fail(400, '请确认应用模板')
      if (req.body.projectId !== undefined && req.body.projectId !== id) fail(400, '项目 ID 不一致')
      const definition = template(req.params.name)
      const [project] = roots(req)
      if (!project || project.id !== id) fail(404, '找不到目标项目')
      const folder = projectFolder(project.root, writeRoot)
      const name = definition.name
      const pipelineDir = join(folder, 'pipelines')
      const generated = join(pipelineDir, 'generated')
      const source = join(pipelineDir, `${name}.cf.yaml`)
      const manifest = join(generated, `${name}.manifest.json`)
      const compiled = formatPipelineManifest(compilePipelineManifest(definition))
      let staging: string | undefined
      let sourceCreated = false
      const conflict = () => fail(409, `项目中已有同名流水线「${name}」，未覆盖现有文件`)
      try {
        requireDirectory(pipelineDir)
        const outputDir = entry(generated)
        if (outputDir && !outputDir.isDirectory()) fail(409, '编译产物目录不是普通目录，无法应用模板')
        if (entry(source) || entry(join(pipelineDir, `${name}.pipeline.ts`)) || entry(manifest)) conflict()
        for (const item of readdirSync(pipelineDir, { withFileTypes: true })) {
          if (!item.isFile() || !item.name.endsWith('.cf.yaml')) continue
          const existing = loadPipeline(readFileSync(join(pipelineDir, item.name), 'utf8'))
          if (existing.ok && existing.pipeline.name === name) conflict()
        }
        requireDirectory(generated)
        staging = mkdtempSync(join(pipelineDir, '.template-'))
        const stagedSource = join(staging, 'source')
        const stagedManifest = join(staging, 'manifest')
        writeFileSync(stagedSource, stringify(definition))
        writeFileSync(stagedManifest, compiled)
        // Publish complete files exclusively; link fails even for a dangling destination symlink.
        linkSync(stagedSource, source)
        sourceCreated = true
        linkSync(stagedManifest, manifest)
      } catch (error) {
        if (sourceCreated) rmSync(source, { force: true })
        const { code } = error as NodeJS.ErrnoException
        if (code === 'EEXIST') conflict()
        if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') fail(403, '无法写入项目的流水线目录')
        throw error
      } finally {
        if (staging !== undefined) rmSync(staging, { force: true, recursive: true })
      }
      return reply.code(201).send({ name, projectId: id })
    },
  )
}
