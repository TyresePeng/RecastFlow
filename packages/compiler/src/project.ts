import type { PipelineManifest, ValidationIssue } from '@recastflow/core'
import {
  discoverPipelineSources,
  loadPipelineSource,
  type PipelineSource,
  type SourceDiagnostic,
} from './sources.js'

export type ProjectCompileResult =
  | {
      ok: true
      projectRoot: string
      pipelines: Array<{ source: PipelineSource; manifest: PipelineManifest }>
      warnings: ValidationIssue[]
    }
  | { ok: false; projectRoot: string; diagnostics: SourceDiagnostic[] }

export async function compileProjectPipelines(projectRoot: string): Promise<ProjectCompileResult> {
  const sources = await discoverPipelineSources(projectRoot)
  const results = await Promise.all(sources.map(loadPipelineSource))
  const diagnostics = results.flatMap(result => result.ok ? [] : result.diagnostics)
  const successful = results.filter(result => result.ok)

  const byName = new Map<string, typeof successful>()
  for (const result of successful) {
    const name = result.manifest.pipeline.name
    byName.set(name, [...(byName.get(name) ?? []), result])
  }
  for (const [name, collisions] of byName) {
    if (collisions.length < 2) continue
    diagnostics.push(...collisions.map(result => ({
      source: result.source.file,
      code: 'DUPLICATE_NAME' as const,
      message: `Duplicate pipeline name "${name}" in ${result.source.file}`,
    })))
  }

  if (diagnostics.length > 0) {
    diagnostics.sort((left, right) => left.source.localeCompare(right.source))
    return { ok: false, projectRoot, diagnostics }
  }
  return {
    ok: true,
    projectRoot,
    pipelines: successful.map(result => ({ source: result.source, manifest: result.manifest })),
    warnings: successful.flatMap(result => result.warnings),
  }
}
