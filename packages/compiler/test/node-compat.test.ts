import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
let root: string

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

  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const compilerUrl = pathToFileURL(join(packageRoot, 'dist', 'index.js')).href
  const script = `
    import { loadPipelineSource } from ${JSON.stringify(compilerUrl)};
    const result = await loadPipelineSource({ kind: 'typescript', file: ${JSON.stringify(file)} });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    process.stdout.write(result.manifest.pipeline.name);
  `
  const { stdout } = await execFileAsync(process.execPath, [
    '--no-experimental-strip-types',
    '--input-type=module',
    '--eval',
    script,
  ], { cwd: packageRoot })

  expect(stdout).toBe('plain-node')
})
