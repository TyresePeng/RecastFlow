import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPipelineManifest } from '@recastflow/core'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../dist/index.js')
let root: string

const pipeline = (name = 'sample') => ({
  apiVersion: 'caesarflow/v1',
  name,
  targets: ['claude-code'],
  nodes: [{ id: 'verify', type: 'command', command: 'pnpm test' }],
  edges: [],
})

function run(args: string[], cwd = root) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.error) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

async function put(name: string, text: string): Promise<void> {
  await mkdir(join(root, 'pipelines'), { recursive: true })
  await writeFile(join(root, 'pipelines', name), text)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'recastflow-compile-e2e-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('recastflow compile (e2e)', () => {
  it('compiles a project TypeScript source to its exact loadable manifest path', async () => {
    await put('different.pipeline.ts', `export default ${JSON.stringify(pipeline('logical-name'))}\n`)
    const result = run(['compile'])
    const file = join(root, 'pipelines', 'generated', 'logical-name.manifest.json')

    expect(result).toEqual({ status: 0, stdout: 'create pipelines/generated/logical-name.manifest.json\n', stderr: '' })
    expect(loadPipelineManifest(await readFile(file, 'utf8')).ok).toBe(true)
  })

  it('resolves @recastflow/core from a project TypeScript source', async () => {
    const scope = join(root, 'node_modules', '@recastflow')
    await mkdir(scope, { recursive: true })
    await symlink(resolve(here, '../../core'), join(scope, 'core'), 'junction')
    await put('authored.pipeline.ts', `
      import { definePipeline } from '@recastflow/core'
      export default definePipeline(${JSON.stringify(pipeline('authored'))})
    `)

    const result = run(['compile'])

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(loadPipelineManifest(await readFile(join(root, 'pipelines', 'generated', 'authored.manifest.json'), 'utf8')).ok).toBe(true)
  })

  it('resolves TypeScript aliases relative to the project selected by --cwd', async () => {
    const project = join(root, 'project')
    const pipelines = join(project, 'pipelines')
    await mkdir(pipelines, { recursive: true })
    await writeFile(join(project, 'package.json'), '{"type":"module"}')
    await writeFile(join(project, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@example/*': ['./pipelines/*'] } } }))
    await writeFile(join(pipelines, 'helper.ts'), `export const definition = ${JSON.stringify(pipeline('aliased'))}`)
    await writeFile(join(pipelines, 'source.pipeline.ts'), `import { definition } from '@example/helper'; export default definition`)
    const launcher = join(root, 'launcher')
    await mkdir(launcher)

    const result = run(['compile', '--cwd', '../project'], launcher)

    expect(result).toEqual({ status: 0, stdout: 'create pipelines/generated/aliased.manifest.json\n', stderr: '' })
  })

  it('compiles legacy YAML to the same semantic manifest as TypeScript', async () => {
    await put('source.cf.yaml', JSON.stringify(pipeline()))
    expect(run(['compile']).status).toBe(0)
    const yamlManifest = await readFile(join(root, 'pipelines', 'generated', 'sample.manifest.json'), 'utf8')
    await rm(join(root, 'pipelines', 'source.cf.yaml'))
    await put('source.pipeline.ts', `export default ${JSON.stringify(pipeline())}\n`)
    expect(run(['compile']).status).toBe(0)

    expect(await readFile(join(root, 'pipelines', 'generated', 'sample.manifest.json'), 'utf8')).toBe(yamlManifest)
  })

  it.each([
    ['one.pipeline.ts', `export default ${JSON.stringify(pipeline('typescript'))}\n`, 'typescript'],
    ['one.cf.yaml', JSON.stringify(pipeline('yaml')), 'yaml'],
  ])('compiles explicit source %s', async (source, text, name) => {
    await put(source, text)
    const result = run(['compile', `pipelines/${source}`])
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`create pipelines/generated/${name}.manifest.json\n`)
  })

  it('prints invalid-source diagnostics and writes nothing', async () => {
    await put('bad.cf.yaml', '{broken')
    const result = run(['compile'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('INVALID_PIPELINE pipelines/bad.cf.yaml')
    await expect(stat(join(root, 'pipelines', 'generated'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('prints each diagnostic on one stderr line', async () => {
    await put('bad.pipeline.ts', `throw new Error('first\\nsecond')`)

    const result = run(['compile'])

    expect(result.status).toBe(1)
    expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1)
    expect(result.stderr).toContain('first second')
  })

  it('prints duplicate project-name diagnostics and writes nothing', async () => {
    await put('one.cf.yaml', JSON.stringify(pipeline('same')))
    await put('two.pipeline.ts', `export default ${JSON.stringify(pipeline('same'))}\n`)
    const result = run(['compile'])
    expect(result.status).toBe(1)
    expect(result.stderr.match(/DUPLICATE_NAME/g)).toHaveLength(2)
    await expect(stat(join(root, 'pipelines', 'generated'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks missing and current output without writing or changing mtime', async () => {
    await put('one.cf.yaml', JSON.stringify(pipeline()))
    expect(run(['compile', '--check'])).toMatchObject({ status: 1, stdout: 'create pipelines/generated/sample.manifest.json\n' })
    await expect(stat(join(root, 'pipelines', 'generated'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(run(['compile']).status).toBe(0)
    const file = join(root, 'pipelines', 'generated', 'sample.manifest.json')
    const before = (await stat(file)).mtimeMs

    expect(run(['compile', '--check'])).toMatchObject({ status: 0, stdout: 'unchanged pipelines/generated/sample.manifest.json\n' })
    expect((await stat(file)).mtimeMs).toBe(before)
  })

  it('reports stale output in check mode without changing it', async () => {
    await put('one.cf.yaml', JSON.stringify(pipeline()))
    expect(run(['compile']).status).toBe(0)
    const file = join(root, 'pipelines', 'generated', 'sample.manifest.json')
    await writeFile(file, 'stale')

    expect(run(['compile', '--check'])).toMatchObject({ status: 1, stdout: 'update pipelines/generated/sample.manifest.json\n' })
    expect(await readFile(file, 'utf8')).toBe('stale')
  })

  it.each([
    ['pipelines/source.json', 'unsupported pipeline source'],
    ['pipelines/missing.pipeline.ts', 'LOAD_FAILED'],
  ])('fails concisely for explicit path %s', (source, diagnostic) => {
    const result = run(['compile', source])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(diagnostic)
    expect(result.stderr).not.toContain('\n    at ')
    expect(result.stderr.trim().split(/\r?\n/)).toHaveLength(1)
  })

  it('succeeds for an empty project without creating generated output', async () => {
    const result = run(['compile'])
    expect(result).toEqual({ status: 0, stdout: '', stderr: '' })
    await expect(stat(join(root, 'pipelines', 'generated'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
