import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { formatPipelineManifest, pipelineSchema, validateGraph, type PipelineManifest } from '@recastflow/core'
import {
  compileProjectPipelines,
  loadPipelineSource,
  type PipelineSource,
  type SourceDiagnostic,
} from '@recastflow/compiler'

export type ManifestWrite = {
  name: string
  path: string
  status: 'create' | 'update' | 'unchanged'
}

export type WriteManifestResult = {
  outputDir: string
  writes: ManifestWrite[]
  drift: boolean
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

async function currentBytes(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function writeProjectManifests(
  projectRoot: string,
  pipelines: Array<{ source: PipelineSource; manifest: PipelineManifest }>,
  options?: { check?: boolean },
): Promise<WriteManifestResult> {
  const outputDir = join(resolve(projectRoot), 'pipelines', 'generated')
  const pending = await Promise.all(pipelines.map(async ({ manifest }) => {
    const name = pipelineSchema.parse(manifest.pipeline).name
    const filename = `${name}.manifest.json`
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name) || filename.length > 255) {
      throw new Error(`pipeline name "${name}" cannot be used in a portable manifest filename`)
    }
    const path = join(outputDir, filename)
    const bytes = formatPipelineManifest(manifest)
    const existing = await currentBytes(path)
    return { name, path, bytes, status: existing === undefined ? 'create' as const : existing === bytes ? 'unchanged' as const : 'update' as const }
  }))
  pending.sort((left, right) => compareCodeUnits(left.name, right.name))
  const changed = pending.filter(write => write.status !== 'unchanged')

  if (options?.check !== true && changed.length > 0) {
    await mkdir(outputDir, { recursive: true })
    for (const write of changed) {
      const temporary = join(outputDir, `.manifest-${randomUUID()}.tmp`)
      try {
        await writeFile(temporary, write.bytes)
        await rename(temporary, write.path)
      } finally {
        await rm(temporary, { force: true })
      }
    }
  }

  return {
    outputDir,
    writes: pending.map(({ name, path, status }) => ({ name, path, status })),
    drift: changed.length > 0,
  }
}

function displayPath(projectRoot: string, file: string): string {
  return relative(projectRoot, file).split(sep).join('/') || '.'
}

function printDiagnostic(projectRoot: string, diagnostic: SourceDiagnostic): void {
  console.error(`${diagnostic.code} ${displayPath(projectRoot, diagnostic.source)}: ${diagnostic.message.replace(/\s*\r?\n\s*/g, ' ')}`)
}

export async function runCompileCommand(
  source: string | undefined,
  options: { cwd?: string; check?: boolean },
): Promise<boolean> {
  const projectRoot = resolve(options.cwd ?? process.cwd())
  let pipelines: Array<{ source: PipelineSource; manifest: PipelineManifest }>

  if (source === undefined) {
    const result = await compileProjectPipelines(projectRoot)
    if (!result.ok) {
      result.diagnostics.forEach(diagnostic => printDiagnostic(projectRoot, diagnostic))
      return false
    }
    pipelines = result.pipelines
  } else {
    const file = resolve(projectRoot, source)
    const pipelineSource: PipelineSource | undefined = file.endsWith('.pipeline.ts')
      ? { kind: 'typescript', file }
      : file.endsWith('.cf.yaml')
        ? { kind: 'yaml', file }
        : undefined
    if (pipelineSource === undefined) {
      console.error(`UNSUPPORTED_SOURCE ${displayPath(projectRoot, file)}: unsupported pipeline source; expected .pipeline.ts or .cf.yaml`)
      return false
    }
    const result = await loadPipelineSource(pipelineSource)
    if (!result.ok) {
      result.diagnostics.forEach(diagnostic => printDiagnostic(projectRoot, diagnostic))
      return false
    }
    pipelines = [{ source: result.source, manifest: result.manifest }]
  }

  for (const pipeline of pipelines) {
    for (const warning of validateGraph(pipeline.manifest.pipeline).filter(issue => issue.level === 'warning')) {
      console.error(`${warning.code} ${displayPath(projectRoot, pipeline.source.file)}: ${warning.message}`)
    }
  }

  try {
    const result = await writeProjectManifests(projectRoot, pipelines, { check: options.check })
    for (const write of result.writes) console.log(`${write.status} ${displayPath(projectRoot, write.path)}`)
    return options.check !== true || !result.drift
  } catch (error) {
    console.error(`WRITE_FAILED ${displayPath(projectRoot, join(projectRoot, 'pipelines', 'generated'))}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}
