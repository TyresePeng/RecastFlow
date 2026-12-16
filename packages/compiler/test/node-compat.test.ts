import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
let root: string

async function loadWithPlainNode(file: string): Promise<unknown> {
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const compilerUrl = pathToFileURL(join(packageRoot, 'dist', 'index.js')).href
  const script = `
    import { loadPipelineSource } from ${JSON.stringify(compilerUrl)};
    const result = await loadPipelineSource({ kind: 'typescript', file: ${JSON.stringify(file)} });
    process.stdout.write(JSON.stringify(result));
  `
  const { stdout } = await execFileAsync(process.execPath, [
    '--no-experimental-strip-types',
    '--input-type=module',
    '--eval',
    script,
  ], { cwd: packageRoot })
  return JSON.parse(stdout)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'recastflow-node-compat-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('loads real TypeScript syntax in plain Node without native type stripping', async () => {
  const pipelines = join(root, 'pipelines')
  await mkdir(pipelines)
  const file = join(pipelines, 'typed.pipeline.ts')
  await writeFile(file, `
type PipelineName = 'plain-node'
const name: PipelineName = 'plain-node'
export default {
  apiVersion: 'caesarflow/v1',
  name,
  targets: ['claude-code'],
  nodes: [{ id: 'build', type: 'command', command: 'pnpm build' }],
  edges: [],
} satisfies Record<string, unknown>
`)

  const result = await loadWithPlainNode(file) as { ok: boolean; manifest?: { pipeline: { name: string } } }
  expect(result.ok && result.manifest?.pipeline.name).toBe('plain-node')
})

it('loads a single ordinary ESM default export in plain Node', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const pipelines = join(root, 'pipelines')
  await mkdir(pipelines)
  const file = join(pipelines, 'esm.pipeline.ts')
  await writeFile(file, `
export default {
  apiVersion: 'caesarflow/v1',
  name: 'esm-default',
  targets: ['claude-code'],
  nodes: [{ id: 'build', type: 'command', command: 'pnpm build' }],
  edges: [],
} satisfies Record<string, unknown>
`)

  const result = await loadWithPlainNode(file) as { ok: boolean; manifest?: { pipeline: { name: string } } }
  expect(result.ok && result.manifest?.pipeline.name).toBe('esm-default')
})

it('contains hostile ESM default inspection as an INVALID_PIPELINE diagnostic', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const pipelines = join(root, 'pipelines')
  await mkdir(pipelines)
  const file = join(pipelines, 'hostile.pipeline.ts')
  await writeFile(file, `
export default new Proxy({}, {
  getOwnPropertyDescriptor() { throw new Error('esm descriptor exploded') },
})
`)

  const result = await loadWithPlainNode(file) as {
    ok: boolean
    diagnostics?: Array<{ code: string; message: string }>
  }
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'INVALID_PIPELINE', message: expect.stringContaining('esm descriptor exploded') }],
  })
})
