import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatPipelineManifest } from '@recastflow/core'
import { discoverPipelineSources, loadPipelineSource } from '../src/index.js'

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

function tsSource(value: unknown): string {
  return `export default ${JSON.stringify(value)}\n`
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'recastflow-compiler-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('loadPipelineSource', () => {
  it('compiles a valid TypeScript default export', async () => {
    const file = await put('pipelines/release.pipeline.ts', tsSource(pipeline('release')))
    const result = await loadPipelineSource({ kind: 'typescript', file })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.pipeline.name).toBe('release')
      expect(result.warnings).toEqual([])
    }
  })

  it('compiles legacy YAML and preserves graph warnings', async () => {
    const value = {
      ...pipeline('legacy'),
      nodes: [
        { id: 'first', type: 'agent' },
        { id: 'second', type: 'agent' },
        { id: 'orphan', type: 'agent' },
      ],
      edges: [['first', 'second']],
    }
    const file = await put('pipelines/legacy.cf.yaml', JSON.stringify(value))
    const result = await loadPipelineSource({ kind: 'yaml', file })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.warnings.map(warning => warning.code)).toEqual(['ORPHAN_NODE'])
  })

  it('preserves graph warnings from TypeScript sources', async () => {
    const value = {
      ...pipeline('typed-warning'),
      nodes: [
        { id: 'first', type: 'agent' },
        { id: 'second', type: 'agent' },
        { id: 'orphan', type: 'agent' },
      ],
      edges: [['first', 'second']],
    }
    const file = await put('pipelines/warning.pipeline.ts', tsSource(value))
    const result = await loadPipelineSource({ kind: 'typescript', file })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.warnings.map(warning => warning.code)).toEqual(['ORPHAN_NODE'])
  })

  it('compiles equivalent TypeScript and YAML sources byte-identically', async () => {
    const value = pipeline('equivalent')
    const tsFile = await put('pipelines/equivalent.pipeline.ts', tsSource(value))
    const yamlFile = await put('pipelines/equivalent.cf.yaml', JSON.stringify(value))
    const [tsResult, yamlResult] = await Promise.all([
      loadPipelineSource({ kind: 'typescript', file: tsFile }),
      loadPipelineSource({ kind: 'yaml', file: yamlFile }),
    ])

    expect(tsResult.ok).toBe(true)
    expect(yamlResult.ok).toBe(true)
    if (tsResult.ok && yamlResult.ok) {
      expect(tsResult.manifest).toEqual(yamlResult.manifest)
      expect(formatPipelineManifest(tsResult.manifest)).toBe(formatPipelineManifest(yamlResult.manifest))
    }
  })

  it.each([
    ['missing default export', 'export const pipeline = {}\n'],
    ['primitive default export', 'export default 42\n'],
  ])('reports %s as INVALID_EXPORT', async (_label, source) => {
    const file = await put('pipelines/invalid.pipeline.ts', source)
    const result = await loadPipelineSource({ kind: 'typescript', file })

    expect(result).toEqual({
      ok: false,
      source: { kind: 'typescript', file },
      diagnostics: [{ source: file, code: 'INVALID_EXPORT', message: expect.any(String) }],
    })
  })

  it.each([
    ['schema-invalid', { ...pipeline('INVALID') }, 'schema validation failed'],
    ['graph-invalid', { ...pipeline('cyclic'), nodes: [{ id: 'a', type: 'agent' }, { id: 'b', type: 'agent' }], edges: [['a', 'b'], ['b', 'a']] }, 'graph validation failed'],
  ])('reports a %s export as INVALID_PIPELINE', async (_label, value, message) => {
    const file = await put('pipelines/invalid.pipeline.ts', tsSource(value))
    const result = await loadPipelineSource({ kind: 'typescript', file })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.diagnostics).toEqual([{ source: file, code: 'INVALID_PIPELINE', message: expect.stringContaining(message) }])
      expect(result.diagnostics[0]!.message).not.toContain('\n    at ')
    }
  })

  it('reports a module import exception as LOAD_FAILED without a stack', async () => {
    const file = await put('pipelines/throws.pipeline.ts', 'throw new Error("module exploded")\n')
    const result = await loadPipelineSource({ kind: 'typescript', file })

    expect(result).toEqual({
      ok: false,
      source: { kind: 'typescript', file },
      diagnostics: [{ source: file, code: 'LOAD_FAILED', message: expect.stringContaining('module exploded') }],
    })
    if (!result.ok) expect(result.diagnostics[0]!.message).not.toContain('\n    at ')
  })

  it('returns INVALID_PIPELINE when export property access throws', async () => {
    const file = await put('pipelines/proxy.pipeline.ts', `
      export default new Proxy({}, {
        get() { throw new Error('export access exploded') },
        ownKeys() { return ['apiVersion'] },
        getOwnPropertyDescriptor() { return { enumerable: true, configurable: true } },
      })
    `)

    await expect(loadPipelineSource({ kind: 'typescript', file })).resolves.toEqual({
      ok: false,
      source: { kind: 'typescript', file },
      diagnostics: [{
        source: file,
        code: 'INVALID_PIPELINE',
        message: expect.stringContaining('export access exploded'),
      }],
    })
  })

  it('reports a missing YAML file as READ_FAILED', async () => {
    const file = join(root, 'pipelines', 'missing.cf.yaml')
    const result = await loadPipelineSource({ kind: 'yaml', file })

    expect(result).toEqual({
      ok: false,
      source: { kind: 'yaml', file },
      diagnostics: [{ source: file, code: 'READ_FAILED', message: expect.stringContaining('ENOENT') }],
    })
  })

  it('observes a rewritten TypeScript source on the next explicit load', async () => {
    const file = await put('pipelines/change.pipeline.ts', tsSource(pipeline('before')))
    const first = await loadPipelineSource({ kind: 'typescript', file })
    await new Promise(resolve => setTimeout(resolve, 20))
    await writeFile(file, tsSource(pipeline('after-change')))
    const second = await loadPipelineSource({ kind: 'typescript', file })

    expect(first.ok && first.manifest.pipeline.name).toBe('before')
    expect(second.ok && second.manifest.pipeline.name).toBe('after-change')
  })
})

describe('discoverPipelineSources', () => {
  it('filters exact suffixes, stays non-recursive, and sorts normalized relative paths', async () => {
    await put('pipelines/z.pipeline.ts', tsSource(pipeline('z')))
    await put('pipelines/a.cf.yaml', JSON.stringify(pipeline('a')))
    await put('pipelines/nope.ts', '')
    await put('pipelines/nope.pipeline.tsx', '')
    await put('pipelines/nope.cf.yml', '')
    await put('pipelines/nested/hidden.pipeline.ts', tsSource(pipeline('hidden')))

    expect(await discoverPipelineSources(root)).toEqual([
      { kind: 'yaml', file: join(root, 'pipelines', 'a.cf.yaml') },
      { kind: 'typescript', file: join(root, 'pipelines', 'z.pipeline.ts') },
    ])
  })

  it('sorts punctuation and case by normalized code units', async () => {
    for (const name of ['a.pipeline.ts', 'B.pipeline.ts', '_a.pipeline.ts', '-a.pipeline.ts']) {
      await put(`pipelines/${name}`, tsSource(pipeline('ordered')))
    }

    expect((await discoverPipelineSources(root)).map(source => source.file)).toEqual([
      join(root, 'pipelines', '-a.pipeline.ts'),
      join(root, 'pipelines', 'B.pipeline.ts'),
      join(root, 'pipelines', '_a.pipeline.ts'),
      join(root, 'pipelines', 'a.pipeline.ts'),
    ])
  })

  it('returns no sources when the pipelines directory does not exist', async () => {
    expect(await discoverPipelineSources(root)).toEqual([])
  })
})
