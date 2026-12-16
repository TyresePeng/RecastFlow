import { createHash } from 'node:crypto'
import { canonicalJson, compilePipelineIR, type PipelineIR } from './ir.js'
import { pipelineSchema, type Pipeline } from './schema.js'
import { validateGraph } from './validate.js'

export const PIPELINE_MANIFEST_VERSION = 'recastflow.pipeline/v1' as const

export type PipelineManifest = {
  manifestVersion: typeof PIPELINE_MANIFEST_VERSION
  pipeline: Pipeline
  ir: PipelineIR
  manifestHash: string
}

export type ManifestLoadResult =
  | { ok: true; manifest: PipelineManifest }
  | { ok: false; error: string }

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function manifestBody(pipeline: Pipeline, ir: PipelineIR): Omit<PipelineManifest, 'manifestHash'> {
  return { manifestVersion: PIPELINE_MANIFEST_VERSION, pipeline, ir }
}

function formatSchemaIssue(path: PropertyKey[], message: string): string {
  return `${path.join('.') || '(root)'}: ${message}`
}

export function compilePipelineManifest(pipeline: Pipeline): PipelineManifest {
  const parsed = pipelineSchema.safeParse(pipeline)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw new Error(`pipeline schema validation failed: ${formatSchemaIssue(issue.path, issue.message)}`)
  }
  const graphErrors = validateGraph(parsed.data).filter(issue => issue.level === 'error')
  if (graphErrors.length > 0) {
    throw new Error(`pipeline graph validation failed: ${graphErrors.map(issue => `[${issue.code}] ${issue.message}`).join('; ')}`)
  }
  const ir = compilePipelineIR(parsed.data)
  const body = manifestBody(parsed.data, ir)
  return { ...body, manifestHash: sha256(body) }
}

export function formatPipelineManifest(manifest: PipelineManifest): string {
  return `${JSON.stringify(JSON.parse(canonicalJson(manifest)), null, 2)}\n`
}

function validationError(detail: string): ManifestLoadResult {
  return { ok: false, error: `manifest validation failed: ${detail}` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function loadPipelineManifest(text: string): ManifestLoadResult {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'manifest JSON parse error' }
  }

  if (!isRecord(raw)) return validationError('manifest must be an object')
  const allowedKeys = new Set(['manifestVersion', 'pipeline', 'ir', 'manifestHash'])
  const unknownKey = Object.keys(raw).find(key => !allowedKeys.has(key))
  if (unknownKey !== undefined) return validationError(`unknown key "${unknownKey}"`)
  if (Object.keys(raw).length !== allowedKeys.size) return validationError('missing required key')
  if (raw.manifestVersion !== PIPELINE_MANIFEST_VERSION) return validationError('invalid manifestVersion')

  const parsedPipeline = pipelineSchema.safeParse(raw.pipeline)
  if (!parsedPipeline.success) {
    const issue = parsedPipeline.error.issues[0]
    return validationError(`pipeline ${issue === undefined ? 'is invalid' : formatSchemaIssue(issue.path, issue.message)}`)
  }
  if (canonicalJson(raw.pipeline) !== canonicalJson(parsedPipeline.data)) {
    return validationError('pipeline is not canonical')
  }
  const graphErrors = validateGraph(parsedPipeline.data).filter(issue => issue.level === 'error')
  if (graphErrors.length > 0) {
    return validationError(graphErrors.map(issue => `[${issue.code}] ${issue.message}`).join('; '))
  }

  if (!isRecord(raw.ir)) return validationError('ir must be an object')
  const expectedIr = compilePipelineIR(parsedPipeline.data)
  const { irHash: expectedIrHash, ...expectedIrBody } = expectedIr
  const { irHash: serializedIrHash, ...serializedIrBody } = raw.ir
  if (canonicalJson(serializedIrBody) !== canonicalJson(expectedIrBody)) {
    return validationError('serialized IR does not match pipeline')
  }
  if (serializedIrHash !== expectedIrHash) return validationError('invalid irHash')

  const body = manifestBody(parsedPipeline.data, expectedIr)
  if (raw.manifestHash !== sha256(body)) return validationError('invalid manifestHash')
  return { ok: true, manifest: { ...body, manifestHash: raw.manifestHash as string } }
}
