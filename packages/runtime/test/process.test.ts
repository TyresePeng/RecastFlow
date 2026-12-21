import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { compilePipelineManifest } from '@recastflow/core'
import { openRuntime } from '../src/index.js'

afterEach(() => vi.unstubAllEnvs())

it.each(['claude-code', 'opencode'] as const)('runs a controlled %s executable and records its session identity', async target => {
  const root = mkdtempSync(join(tmpdir(), 'rf-agent-'))
  const name = target === 'opencode' ? 'opencode' : 'claude'
  const windows = process.platform === 'win32'
  const host = windows ? target === 'claude-code'
    ? join(root, 'node_modules/@anthropic-ai/claude-code/cli.js')
    : join(root, 'node_modules/opencode-ai/bin/opencode') : join(root, name)
  mkdirSync(join(host, '..'), { recursive: true })
  writeFileSync(host, `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync('agent-call.json', JSON.stringify({ args: process.argv.slice(2), prompt: fs.readFileSync(0, 'utf8') }))
console.log(JSON.stringify(${target === 'opencode' ? '{ type: "text", sessionID: "fake-open" }' : '{ type: "result", session_id: "fake-claude" }'}))
`)
  chmodSync(host, 0o755)
  vi.stubEnv('PATH', `${root}${delimiter}${process.env.PATH ?? ''}`)
  const runtime = openRuntime(root)
  try {
    const snapshot = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'agent', targets: [target],
      inputs: [{ name: 'subject', required: true }], nodes: [{ id: 'agent', type: 'agent', instructions: 'Review ${input.subject}',
        ...(target === 'opencode' ? { provider: 'fixture', model: 'model' } : { model: 'model' }),
      }],
    })
    const { id } = runtime.start(snapshot, target, { subject: 'docs "quoted"' })
    await expect.poll(() => runtime.get(id)?.status).toBe('succeeded')
    const { args, prompt } = JSON.parse(readFileSync(join(root, 'agent-call.json'), 'utf8'))
    expect(args).toEqual(target === 'opencode' ? ['run', '--format', 'json', '--title', 'agent', '--model', 'fixture/model']
      : ['--print', '--output-format', 'json', '--model', 'model'])
    expect(prompt).toContain('Review docs "quoted"')
    expect(runtime.get(id)?.tasks[0]?.sessionId).toBe(target === 'opencode' ? 'fake-open' : 'fake-claude')
  } finally {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('times out a real command child and durably records the failed attempt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-timeout-'))
  const runtime = openRuntime(root)
  try {
    const command = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`
    const snapshot = compilePipelineManifest({ apiVersion: 'caesarflow/v1', name: 'timeout', targets: ['opencode'],
      nodes: [{ id: 'command', type: 'command', command, timeoutMs: 100 }],
    })
    const { id } = runtime.start(snapshot, 'opencode')
    await expect.poll(() => runtime.get(id), { timeout: 5000 }).toMatchObject({
      status: 'failed', error: 'task timed out', tasks: [{ attempts: [{ status: 'failed', error: 'task timed out' }] }],
    })
  } finally {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
})
