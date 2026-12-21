import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'
import { writeProjectManifests } from '../src/compile.js'

let root: string

const compiled = (name: string, command = 'pnpm test') => ({
  source: { kind: 'typescript' as const, file: join(root, 'pipelines', `${name}.pipeline.ts`) },
  manifest: compilePipelineManifest({
    apiVersion: 'caesarflow/v1',
    name,
    targets: ['claude-code'],
    nodes: [{ id: 'verify', type: 'command', command }],
    edges: [],
  }),
})

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'recastflow-write-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('writeProjectManifests', () => {
  it('creates, updates, and leaves byte-identical manifests unchanged', async () => {
    const initial = await writeProjectManifests(root, [compiled('alpha')])
    expect(initial).toEqual({
      outputDir: join(root, 'pipelines', 'generated'),
      writes: [{ name: 'alpha', path: join(root, 'pipelines', 'generated', 'alpha.manifest.json'), status: 'create' }],
      drift: true,
    })

    const file = initial.writes[0]!.path
    expect(await readFile(file, 'utf8')).toBe(formatPipelineManifest(compiled('alpha').manifest))
    expect((await writeProjectManifests(root, [compiled('alpha')])).writes[0]!.status).toBe('unchanged')
    expect((await writeProjectManifests(root, [compiled('alpha', 'pnpm lint')])).writes[0]!.status).toBe('update')
  })

  it('does not rewrite unchanged output', async () => {
    const file = (await writeProjectManifests(root, [compiled('alpha')])).writes[0]!.path
    const old = new Date('2020-01-01T00:00:00.000Z')
    await utimes(file, old, old)

    await writeProjectManifests(root, [compiled('alpha')])

    expect((await stat(file)).mtimeMs).toBe(old.getTime())
  })

  it('reports check drift without creating directories or files', async () => {
    const result = await writeProjectManifests(root, [compiled('alpha')], { check: true })

    expect(result.writes[0]!.status).toBe('create')
    expect(result.drift).toBe(true)
    await expect(stat(join(root, 'pipelines'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves unrelated generated files', async () => {
    const directory = join(root, 'pipelines', 'generated')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'stale.manifest.json'), 'keep me')

    await writeProjectManifests(root, [compiled('alpha')])

    expect(await readFile(join(directory, 'stale.manifest.json'), 'utf8')).toBe('keep me')
  })

  it('sorts output by locale-independent logical-name code units', async () => {
    const result = await writeProjectManifests(root, [compiled('aa'), compiled('a0'), compiled('a-z')], { check: true })
    expect(result.writes.map(write => write.name)).toEqual(['a-z', 'a0', 'aa'])
  })

  it('leaves no sibling temporary files after changed writes', async () => {
    await writeProjectManifests(root, [compiled('alpha')])
    await writeProjectManifests(root, [compiled('alpha', 'pnpm lint')])

    expect(await readdir(join(root, 'pipelines', 'generated'))).toEqual(['alpha.manifest.json'])
  })

  it('rejects Windows device names before writing any manifests', async () => {
    await expect(writeProjectManifests(root, [compiled('alpha'), compiled('com1')])).rejects.toThrow('com1')
    await expect(stat(join(root, 'pipelines', 'generated'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('writes a long manifest name that fits within the filename limit', async () => {
    const name = 'a'.repeat(240)
    const result = await writeProjectManifests(root, [compiled(name)])
    expect(await readdir(result.outputDir)).toEqual([`${name}.manifest.json`])
  })
})
