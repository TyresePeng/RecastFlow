import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compileProjectPipelines } from '../src/index.js'

let root: string

const pipeline = (name: string) => ({
  apiVersion: 'caesarflow/v1',
  name,
  targets: ['claude-code'],
  nodes: [{ id: 'build', type: 'command', command: 'pnpm build' }],
  edges: [],
})

async function put(relative: string, content: string): Promise<string> {
  const file = join(root, relative)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, content)
  return file
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'recastflow-project-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('compileProjectPipelines', () => {
  it('succeeds with an empty pipeline list when no source directory exists', async () => {
    expect(await compileProjectPipelines(root)).toEqual({ ok: true, projectRoot: root, pipelines: [], warnings: [] })
  })

  it('returns compiled pipelines in deterministic source order', async () => {
    const yamlFile = await put('pipelines/a.cf.yaml', JSON.stringify(pipeline('a')))
    const tsFile = await put('pipelines/z.pipeline.ts', `export default ${JSON.stringify(pipeline('z'))}\n`)
    const result = await compileProjectPipelines(root)

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pipelines.map(item => item.source)).toEqual([
      { kind: 'yaml', file: yamlFile },
      { kind: 'typescript', file: tsFile },
    ])
  })

  it('reports every source involved in a duplicate logical name and omits pipelines', async () => {
    const first = await put('pipelines/a.cf.yaml', JSON.stringify(pipeline('same')))
    const second = await put('pipelines/b.pipeline.ts', `export default ${JSON.stringify(pipeline('same'))}\n`)
    const result = await compileProjectPipelines(root)

    expect(result).toEqual({
      ok: false,
      projectRoot: root,
      diagnostics: [
        { source: first, code: 'DUPLICATE_NAME', message: expect.stringContaining('same') },
        { source: second, code: 'DUPLICATE_NAME', message: expect.stringContaining('same') },
      ],
    })
    expect(result).not.toHaveProperty('pipelines')
  })

  it('loads all sources and returns all independent diagnostics in source order', async () => {
    const invalidYaml = await put('pipelines/a.cf.yaml', '{broken')
    await put('pipelines/b.pipeline.ts', `export default ${JSON.stringify(pipeline('valid'))}\n`)
    const throwingTs = await put('pipelines/c.pipeline.ts', 'throw new Error("boom")\n')
    const result = await compileProjectPipelines(root)

    expect(result).toEqual({
      ok: false,
      projectRoot: root,
      diagnostics: [
        { source: invalidYaml, code: 'INVALID_PIPELINE', message: expect.stringContaining('YAML parse error') },
        { source: throwingTs, code: 'LOAD_FAILED', message: expect.stringContaining('boom') },
      ],
    })
    expect(result).not.toHaveProperty('pipelines')
  })
})
