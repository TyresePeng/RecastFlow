import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'

const here = fileURLToPath(new URL('.', import.meta.url))
const cli = resolve(here, '../dist/index.js')

function run(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (error: unknown) {
    const result = error as { status?: number; stdout?: string; stderr?: string }
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixture(): { root: string; launcher: string } {
  const root = mkdtempSync(join(tmpdir(), 'cf-run-'))
  roots.push(root)
  const launcher = join(root, 'launcher')
  const project = join(root, 'project')
  mkdirSync(launcher)
  mkdirSync(join(project, 'pipelines'), { recursive: true })
  writeFileSync(join(project, 'pipelines', 'demo.cf.yaml'), [
    'apiVersion: caesarflow/v1', 'name: demo', 'targets: [claude-code]',
    'nodes: [{ id: work, type: agent, template: implementer }]', 'edges: []',
  ].join('\n'))
  writeFileSync(join(project, 'pipelines', 'bad.cf.yaml'), 'apiVersion: nope\n')
  return { root, launcher }
}

describe('recastflow run --plan (e2e)', () => {
  it('prints text and JSON plans using file resolution under --cwd', () => {
    const { root, launcher } = fixture()
    const text = run(['run', 'pipelines/demo.cf.yaml', '--plan', '--cwd', join(root, 'project')], launcher)
    expect(text.status).toBe(0)
    expect(text.stdout).toContain('Pipeline: demo')
    const json = run(['run', 'pipelines/demo.cf.yaml', '--plan', '--json', '--cwd', join(root, 'project')], launcher)
    expect(json.status).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({ pipeline: 'demo', target: 'claude-code' })
  })

  it('rejects execution, invalid DSL and bad targets with documented exits', () => {
    const { root, launcher } = fixture()
    const cwd = join(root, 'project')
    expect(run(['run', 'pipelines/demo.cf.yaml', '--cwd', cwd], launcher)).toMatchObject({ status: 1, stdout: '' })
    const invalid = run(['run', 'pipelines/bad.cf.yaml', '--plan', '--cwd', cwd], launcher)
    expect(invalid.status).toBe(2)
    expect(invalid.stderr).toContain('INVALID')
    const target = run(['run', 'pipelines/demo.cf.yaml', '--plan', '--target', 'opencode', '--cwd', cwd], launcher)
    expect(target.status).toBe(2)
    expect(target.stderr).toContain('not in pipeline targets')
  })
})

it('uses the same managed state directory across invocations and approves after the manifest is removed', { timeout: 30000 }, () => {
  const { root, launcher } = fixture()
  const cwd = join(root, 'project')
  const location = 'pipelines/demo.manifest.json'
  const path = join(cwd, location)
  const scope = ['--cwd', cwd, '--state-dir', join(root, 'managed-state')]
  const manifest = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
    inputs: [{ name: 'subject', required: true }],
    nodes: [{ id: 'check', type: 'command', command: 'node --version' }, { id: 'review', type: 'gate', mode: 'human' }],
    edges: [['check', 'review']],
  })
  writeFileSync(path, formatPipelineManifest(manifest))
  const start = run(['run', location, '--inputs', '{"subject":"docs"}', ...scope], launcher)
  expect(start.status, start.stderr).toBe(3)
  const waiting = JSON.parse(start.stdout)
  expect(waiting).toMatchObject({ status: 'waiting_approval', inputs: { subject: 'docs' } })
  rmSync(path)
  const approve = run(['runs', 'approve', waiting.id, ...scope], launcher)
  expect(approve.status, approve.stderr).toBe(0)
  expect(JSON.parse(approve.stdout)).toMatchObject({ status: 'succeeded', manifest: { manifestHash: manifest.manifestHash } })
  const events = run(['runs', 'events', waiting.id, ...scope], launcher)
  expect(JSON.parse(events.stdout)).toContainEqual(expect.objectContaining({ kind: 'approval', text: 'approved', task: 'review' }))
})
