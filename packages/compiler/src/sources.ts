import { readFile, readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  compilePipelineManifest,
  loadPipeline,
  pipelineSchema,
  validateGraph,
  type PipelineManifest,
  type ValidationIssue,
} from '@recastflow/core'

export type PipelineSource =
  | { kind: 'typescript'; file: string }
  | { kind: 'yaml'; file: string }

export type SourceDiagnostic = {
  source: string
  code: 'READ_FAILED' | 'LOAD_FAILED' | 'INVALID_EXPORT' | 'INVALID_PIPELINE' | 'DUPLICATE_NAME'
  message: string
}

export type SourceLoadResult =
  | { ok: true; source: PipelineSource; manifest: PipelineManifest; warnings: ValidationIssue[] }
  | { ok: false; source: PipelineSource; diagnostics: SourceDiagnostic[] }

let importSequence = 0

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(source: PipelineSource, code: SourceDiagnostic['code'], message: string): SourceLoadResult {
  return { ok: false, source, diagnostics: [{ source: source.file, code, message }] }
}

async function loadTypeScript(source: Extract<PipelineSource, { kind: 'typescript' }>): Promise<SourceLoadResult> {
  let module: Record<string, unknown>
  try {
    const url = pathToFileURL(resolve(source.file))
    url.searchParams.set('recastflowCompile', `${Date.now()}-${importSequence++}`)
    module = await import(url.href) as Record<string, unknown>
  } catch (error) {
    return failure(source, 'LOAD_FAILED', `Failed to load ${source.file}: ${errorMessage(error)}`)
  }

  if (!Object.hasOwn(module, 'default') || module.default === null || typeof module.default !== 'object' || Array.isArray(module.default)) {
    return failure(source, 'INVALID_EXPORT', `TypeScript source ${source.file} must default export a pipeline object`)
  }
  if (!pipelineSchema.safeParse(module.default).success) {
    try {
      compilePipelineManifest(module.default as never)
    } catch (error) {
      return failure(source, 'INVALID_PIPELINE', errorMessage(error))
    }
  }
  try {
    const parsed = pipelineSchema.parse(module.default)
    return {
      ok: true,
      source,
      manifest: compilePipelineManifest(parsed),
      warnings: validateGraph(parsed).filter(issue => issue.level === 'warning'),
    }
  } catch (error) {
    return failure(source, 'INVALID_PIPELINE', errorMessage(error))
  }
}

async function loadYaml(source: Extract<PipelineSource, { kind: 'yaml' }>): Promise<SourceLoadResult> {
  let text: string
  try {
    text = await readFile(source.file, 'utf8')
  } catch (error) {
    return failure(source, 'READ_FAILED', `Failed to read ${source.file}: ${errorMessage(error)}`)
  }
  const loaded = loadPipeline(text)
  if (!loaded.ok) return failure(source, 'INVALID_PIPELINE', loaded.error)
  try {
    return {
      ok: true,
      source,
      manifest: compilePipelineManifest(loaded.pipeline),
      warnings: loaded.warnings,
    }
  } catch (error) {
    return failure(source, 'INVALID_PIPELINE', errorMessage(error))
  }
}

export async function loadPipelineSource(source: PipelineSource): Promise<SourceLoadResult> {
  return source.kind === 'typescript' ? loadTypeScript(source) : loadYaml(source)
}

export async function discoverPipelineSources(projectRoot: string): Promise<PipelineSource[]> {
  const directory = join(resolve(projectRoot), 'pipelines')
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  return entries
    .filter(entry => entry.isFile() && (entry.name.endsWith('.pipeline.ts') || entry.name.endsWith('.cf.yaml')))
    .map(entry => ({
      kind: entry.name.endsWith('.pipeline.ts') ? 'typescript' as const : 'yaml' as const,
      file: join(directory, entry.name),
    }))
    .sort((left, right) => {
      const leftPath = relative(projectRoot, left.file).split(sep).join('/')
      const rightPath = relative(projectRoot, right.file).split(sep).join('/')
      return leftPath.localeCompare(rightPath)
    })
}
