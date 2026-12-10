import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectIdForRoot } from '@recastflow/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  bindGlobal, diagnoseGlobal, globalPaths, LAUNCH_AGENT_LABEL, shouldAutoBind, unbindGlobal,
} from '../src/global-install.js'
import {
  BOOTSTRAP_COMMAND_FINGERPRINT, GLOBAL_COMMAND_FINGERPRINT, GLOBAL_FINGERPRINT, RECORDER_SOURCE,
} from '../src/global-runtime.js'

let root: string
let homeDir: string
let dataRoot: string
let project: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-global-cli-'))
  homeDir = join(root, 'home')
  dataRoot = join(root, 'data')
  project = join(root, 'repo')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(project, { recursive: true })
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

it('updates the launcher after a package move while preserving the configured CLI and exclusions', () => {
  const options = { homeDir, dataRoot, platform: 'linux' as const }
  const oldEntry = join(root, 'removed npm package', 'global.js')
  const { paths } = bindGlobal({ ...options, targets: ['opencode'], serverEntry: oldEntry })
  const config = JSON.parse(readFileSync(paths.config, 'utf8'))
  config.exclude = ['private-*']
  writeFileSync(paths.config, JSON.stringify(config))

  const entry = new URL('../dist/global-install.js', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { refreshGlobalBinding } from ${JSON.stringify(entry)}; refreshGlobalBinding(JSON.parse(process.argv[1]))`,
    JSON.stringify(options),
  ], { encoding: 'utf8', timeout: 5000 })
  expect(result.status, result.stderr).toBe(0)

  const install = JSON.parse(readFileSync(paths.installManifest, 'utf8'))
  expect(install.serverEntry).not.toBe(oldEntry)
  expect(existsSync(install.serverEntry)).toBe(true)
  expect(JSON.parse(readFileSync(paths.config, 'utf8'))).toEqual(config)
  expect(existsSync(paths.claudeSettings)).toBe(false)
})

function bind(): ReturnType<typeof globalPaths> {
  return bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' }).paths
}

function runClaude(paths: ReturnType<typeof globalPaths>, payload: object, cwd = project, disableService = true) {
  return spawnSync(process.execPath, [paths.recorder, 'claude'], {
    input: JSON.stringify(payload),
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      CAESARFLOW_HOME: dataRoot,
      ...(disableService ? { CAESARFLOW_DISABLE_SERVICE: '1' } : {}),
    },
  })
}

function eventFile(sessionId = 'session-1'): string {
  const id = projectIdForRoot(realpathSync.native(project))
  return join(dataRoot, 'projects', id, 'sessions', `${sessionId}.jsonl`)
}

function readEvents(file = eventFile()): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('global binding', () => {
  it('preserves user settings and hooks, uses stable shims, and is idempotent', () => {
    const paths = globalPaths({ homeDir, dataRoot })
    mkdirSync(join(homeDir, '.claude'), { recursive: true })
    writeFileSync(paths.claudeSettings, JSON.stringify({
      model: 'opus',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] },
    }))
    const first = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    const settings = JSON.parse(readFileSync(paths.claudeSettings, 'utf8')) as {
      model: string
      hooks: Record<string, Array<unknown>>
    }
    expect(settings.model).toBe('opus')
    expect(JSON.stringify(settings.hooks.PreToolUse)).toContain('echo mine')
    expect(JSON.stringify(settings.hooks)).toContain(GLOBAL_COMMAND_FINGERPRINT)
    expect(JSON.stringify(settings.hooks)).toContain(JSON.stringify(paths.recorder).slice(1, -1))
    expect(JSON.stringify(settings.hooks)).not.toContain('server.mjs')
    expect(readFileSync(paths.opencodePlugin, 'utf8')).toContain(pathToFileURL(paths.recorder).href)
    expect(readFileSync(paths.opencodePlugin, 'utf8')).toContain("'event'")
    expect(first.backupDir).toBeDefined()

    const before = readFileSync(paths.claudeSettings, 'utf8')
    const second = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    expect(second.changed).toEqual([])
    expect(second.backupDir).toBeUndefined()
    expect(readFileSync(paths.claudeSettings, 'utf8')).toBe(before)

    const history = join(dataRoot, 'projects', 'keep.json')
    mkdirSync(join(dataRoot, 'projects'), { recursive: true })
    writeFileSync(history, 'keep')
    unbindGlobal({ homeDir, dataRoot, platform: 'linux' })
    const unbound = readFileSync(paths.claudeSettings, 'utf8')
    expect(unbound).toContain('echo mine')
    expect(unbound).toContain('opus')
    expect(unbound).not.toContain(GLOBAL_FINGERPRINT)
    expect(unbound).not.toContain(GLOBAL_COMMAND_FINGERPRINT)
    expect(existsSync(paths.opencodePlugin)).toBe(false)
    expect(readFileSync(history, 'utf8')).toBe('keep')
  })

  it('binds the SessionStart bootstrap hook and initializes the opencode managed block', () => {
    const paths = bind()
    // claude: settings.json 新增 bootstrap 条目（matcher startup|clear|compact）
    const settings = JSON.parse(readFileSync(paths.claudeSettings, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; args?: string[] }> }>>
    }
    const bootstrapEntries = settings.hooks.SessionStart.filter((entry) =>
      JSON.stringify(entry).includes(BOOTSTRAP_COMMAND_FINGERPRINT))
    expect(bootstrapEntries).toHaveLength(1)
    expect(bootstrapEntries[0]?.matcher).toBe('startup|clear|compact')
    const hook = bootstrapEntries[0]?.hooks[0]
    if (process.platform === 'win32') {
      expect(hook).toMatchObject({ command: process.execPath, args: [paths.bootstrap, `--${BOOTSTRAP_COMMAND_FINGERPRINT}`] })
    } else {
      expect(hook?.command).toContain(`node '${paths.bootstrap}' --${BOOTSTRAP_COMMAND_FINGERPRINT}`)
    }
    // shim 落盘且自包含
    expect(readFileSync(paths.bootstrap, 'utf8')).toContain('caesarflow:bootstrap')
    // opencode: AGENTS.md 托管段初始化（占位文案）
    const agents = readFileSync(paths.opencodeAgents, 'utf8')
    expect(agents).toContain('CAESARFLOW_SKILLS_START')
    expect(agents).toContain('recastflow deployed skills')
    // 幂等：重复 bind 不产生变更
    const agentsBefore = agents
    const second = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    expect(second.changed).toEqual([])
    expect(readFileSync(paths.opencodeAgents, 'utf8')).toBe(agentsBefore)
  })

  it('unbind removes the bootstrap hook and AGENTS.md block but keeps user content', () => {
    const paths = globalPaths({ homeDir, dataRoot })
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true })
    writeFileSync(paths.opencodeAgents, '<!-- CODEGRAPH_START -->\ncodegraph rules\n<!-- CODEGRAPH_END -->\n')
    bind()
    expect(readFileSync(paths.opencodeAgents, 'utf8')).toContain('CAESARFLOW_SKILLS_START')
    unbindGlobal({ homeDir, dataRoot, platform: 'linux' })
    const settings = readFileSync(paths.claudeSettings, 'utf8')
    expect(settings).not.toContain(BOOTSTRAP_COMMAND_FINGERPRINT)
    expect(existsSync(paths.bootstrap)).toBe(false)
    const agents = readFileSync(paths.opencodeAgents, 'utf8')
    expect(agents).not.toContain('CAESARFLOW_SKILLS_START')
    expect(agents).toContain('CODEGRAPH_START')
    expect(agents).toContain('codegraph rules')
  })

  it('stops with zero writes when a global JSON file is corrupt', () => {
    const paths = globalPaths({ homeDir, dataRoot })
    mkdirSync(join(homeDir, '.claude'), { recursive: true })
    writeFileSync(paths.claudeSettings, '{broken')
    expect(() => bindGlobal({ homeDir, dataRoot, platform: 'linux' })).toThrow(/invalid JSON/)
    expect(readFileSync(paths.claudeSettings, 'utf8')).toBe('{broken')
    expect(existsSync(dataRoot)).toBe(false)
    expect(existsSync(paths.opencodePlugin)).toBe(false)
  })

  it('never overwrites an unmanaged opencode plugin', () => {
    const paths = globalPaths({ homeDir, dataRoot })
    mkdirSync(join(homeDir, '.config/opencode/plugins'), { recursive: true })
    writeFileSync(paths.opencodePlugin, 'export default "mine"\n')
    expect(() => bindGlobal({ homeDir, dataRoot, platform: 'linux' })).toThrow(/unmanaged opencode plugin/)
    expect(readFileSync(paths.opencodePlugin, 'utf8')).toBe('export default "mine"\n')
    expect(existsSync(paths.claudeSettings)).toBe(false)
    expect(existsSync(dataRoot)).toBe(false)
  })

  it('limits postinstall to interactive, non-CI global installs with opt-outs', () => {
    expect(shouldAutoBind({ npm_config_global: 'true' }, true)).toBe(true)
    expect(shouldAutoBind({ npm_config_global: 'false' }, true)).toBe(false)
    expect(shouldAutoBind({ npm_config_global: 'true' }, false)).toBe(false)
    expect(shouldAutoBind({ npm_config_global: 'true', CI: '1' }, true)).toBe(false)
    expect(shouldAutoBind({ npm_config_global: 'true', CAESARFLOW_AUTO_BIND: '0' }, true)).toBe(false)
    expect(shouldAutoBind({ npm_config_global: 'true', npm_config_ignore_scripts: 'true' }, true)).toBe(false)
  })

  it('doctor reports both targets bound after bindGlobal', async () => {
    // 回归：claude 的绑定指纹在 hook command 里（连字符版），doctor 曾只检查
    // 空格版导致绑定成功但 doctor 恒报 FAIL
    const paths = globalPaths({ homeDir, dataRoot })
    mkdirSync(join(homeDir, '.claude'), { recursive: true })
    writeFileSync(paths.claudeSettings, JSON.stringify({ model: 'opus' }))
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    const { checks } = await diagnoseGlobal({ homeDir, dataRoot, platform: 'linux' })
    for (const target of ['claude-code', 'opencode']) {
      const check = checks.find((c) => c.name === target)
      expect(check?.ok, `${target}: ${check?.detail ?? 'missing check'}`).toBe(true)
    }
  })
})

describe('global recorder', () => {
  it('captures only OpenCode step usage and attaches the assistant model', () => {
    const paths = bind()
    const source = `const { recordOpencode } = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const sessionID = 'oc-tokens'; const directory = ${JSON.stringify(project)};
      const send = (type, properties) => recordOpencode({ phase: 'event', directory, input: { event: { type, properties } } });
      await send('message.updated', { info: { id: 'msg-1', sessionID, role: 'assistant', providerID: 'local', modelID: 'test' } });
      await send('message.part.updated', { part: { type: 'step-finish', id: 'part-1', sessionID, messageID: 'msg-1',
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } }, snapshot: 'private' } });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project, encoding: 'utf8', env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(eventFile('oc-tokens'))).toBe(true)
    const events = readEvents(eventFile('oc-tokens'))
    expect(events[1]).toMatchObject({ event: 'token_usage', usageId: 'part-1', model: 'local/test',
      tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 4 } })
    expect(JSON.stringify(events)).not.toContain('private')
  })
  it('records Claude search parameters and correlates explicit failures without storing tool responses', () => {
    const paths = bind()
    const payload = { session_id: 'session-1', tool_name: 'Grep', tool_use_id: 'call-search', tool_input: { pattern: 'venusupdate', path: 'src', content: 'private-body' } }
    expect(runClaude(paths, { ...payload, hook_event_name: 'PreToolUse' }).status).toBe(0)
    expect(runClaude(paths, { ...payload, hook_event_name: 'PostToolUseFailure', error: 'private-error' }).status).toBe(0)
    const events = readEvents()
    expect(events[1]).toMatchObject({ event: 'tool_start', callId: 'call-search', pattern: 'venusupdate', scope: 'src' })
    expect(events[2]).toMatchObject({ event: 'tool_done', callId: 'call-search', status: 'failed' })
    expect(JSON.stringify(events)).not.toContain('private-')
  })

  it('correlates OpenCode shell calls and keeps only structured result metadata', () => {
    const paths = bind()
    const source = `const { recordOpencode } = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const directory = ${JSON.stringify(project)};
      const input = { sessionID: 'oc-shell', tool: 'bash', callID: 'shell-1' };
      await recordOpencode({ phase: 'before', directory, input, output: { args: { command: 'echo test' } } });
      await recordOpencode({ phase: 'after', directory, input, output: { output: 'private-stdout', metadata: { exit: 2 } } });
      await recordOpencode({ phase: 'event', directory, input: { event: { type: 'message.part.updated', properties: {
        sessionID: 'oc-shell', part: { type: 'tool', sessionID: 'oc-shell', tool: 'read', callID: 'read-2',
          state: { status: 'error', error: 'private-error' } },
      } } } });`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project, encoding: 'utf8', env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents(eventFile('oc-shell'))
    expect(events[1]).toMatchObject({ event: 'tool_start', callId: 'shell-1' })
    expect(events[2]).toMatchObject({ event: 'tool_done', callId: 'shell-1', status: 'failed', exitCode: 2 })
    expect(events[3]).toMatchObject({ event: 'tool_done', callId: 'read-2', status: 'failed' })
    expect(JSON.stringify(events)).not.toContain('private-')
  })

  it('records an explicit Claude skill invocation without its arguments', () => {
    const paths = bind()
    const payload = { session_id: 'session-1', tool_name: 'Skill', tool_use_id: 'toolu_123', tool_input: { skill: 'plugin:review', args: 'private' } }
    expect(runClaude(paths, { ...payload, hook_event_name: 'PreToolUse' }).status).toBe(0)
    expect(runClaude(paths, { ...payload, hook_event_name: 'PostToolUse' }).status).toBe(0)
    const events = readEvents()
    expect(events[1]).toMatchObject({ event: 'tool_start', skill: 'plugin:review', callId: 'toolu_123' })
    expect(events[2]).not.toHaveProperty('skill')
    expect(events[2]).toMatchObject({ event: 'tool_done', callId: 'toolu_123' })
    expect(JSON.stringify(events)).not.toContain('private')
  })
  it('records Claude from a nested cwd at the real Git root without repository writes', () => {
    const paths = bind()
    const nested = join(project, 'a', 'b')
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(nested, { recursive: true })
    const result = runClaude(paths, {
      session_id: 'session-1', cwd: nested, hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'x'.repeat(300), description: '  检查目录来源  ' },
    }, nested)
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents()
    expect(events[0]).toMatchObject({ event: 'session_start', pipeline: '', cli: 'claude-code' })
    expect(events[1]).toMatchObject({ event: 'tool_start', tool: 'Bash', description: '检查目录来源' })
    expect(events[1].command).toHaveLength(200)
    expect(existsSync(join(project, '.caesarflow'))).toBe(false)
    const metadata = JSON.parse(readFileSync(join(dataRoot, 'projects', projectIdForRoot(realpathSync.native(project)), 'project.json'), 'utf8')) as { root: string }
    expect(metadata.root).toBe(realpathSync.native(project))
  })

  it('uses the same storage and synthetic start for opencode', () => {
    const paths = bind()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});\n` +
      `const ok = await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)}, ` +
      "input: { sessionID: 'oc-1', tool: 'bash' }, output: { args: { command: 'echo ok', description: 'Check the directory' } } });\n" +
      'if (!ok) process.exit(2);\n' +
      `if (!await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)}, ` +
      "input: { sessionID: 'oc-1', tool: 'skill', callID: 'call-oc' }, output: { args: { name: 'review' } } })) process.exit(3)"
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents(eventFile('oc-1'))
    expect(events[0]).toMatchObject({ event: 'session_start', cli: 'opencode', pipeline: '' })
    expect(events[1]).toMatchObject({ event: 'tool_start', tool: 'bash', command: 'echo ok', description: 'Check the directory' })
    expect(events[2]).toMatchObject({ event: 'tool_start', tool: 'skill', skill: 'review', callId: 'call-oc' })
  })

  it('materializes opencode sessions from bus events exactly once (pure-text chats appear)', () => {
    const paths = bind()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const materialize = (type, properties) => m.recordOpencode({
        phase: 'event', directory: ${JSON.stringify(project)}, input: { event: { type, properties } },
      });
      const created = await materialize('session.created', { sessionID: 'oc-ev-1', info: {
        id: 'oc-ev-1', directory: ${JSON.stringify(project)}, time: { created: 1700000000000 } } });
      const updated = await materialize('session.updated', { sessionID: 'oc-ev-1', info: { id: 'oc-ev-1' } });
      const noisy = await materialize('message.part.updated', { sessionID: 'oc-ev-1', part: {} });
      const message = await materialize('message.updated', { sessionID: 'oc-ev-1', info: { role: 'user' } });
      const tool = await m.recordOpencode({ phase: 'before', directory: ${JSON.stringify(project)},
        input: { sessionID: 'oc-ev-1', tool: 'bash' }, output: { args: { command: 'echo hi' } } });
      if (!created || updated || noisy || message || !tool) process.exit(2)`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents(eventFile('oc-ev-1'))
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ event: 'session_start', cli: 'opencode', pipeline: '' })
    expect(events[0].ts).toBe(1700000000000)
    expect(events[1]).toMatchObject({ event: 'tool_start', tool: 'bash' })
  })

  it('records the OpenCode parent even when session metadata follows a tool event', () => {
    const paths = bind()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const directory = ${JSON.stringify(project)};
      await m.recordOpencode({ phase: 'before', directory, input: { sessionID: 'oc-child', tool: 'bash' } });
      for (const type of ['session.created', 'session.updated']) await m.recordOpencode({ phase: 'event', directory,
        input: { event: { type, properties: { info: { id: 'oc-child', parentID: 'oc-root', time: { created: 1700000000000 } } } } } });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project, encoding: 'utf8', env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(readEvents(eventFile('oc-child')).filter(e => e.event === 'session_parent')).toEqual([
      { ts: 1700000000000, event: 'session_parent', parentId: 'oc-root' },
    ])
  })

  it('records only explicit opencode skill completion evidence without retaining payloads', () => {
    const paths = bind()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const directory = ${JSON.stringify(project)};
      const sessionID = 'oc-skill';
      const callID = 'call-ok';
      await m.recordOpencode({ phase: 'before', directory, input: { sessionID, tool: 'skill', callID },
        output: { args: { name: 'review', filePath: 'private-path' } } });
      await m.recordOpencode({ phase: 'after', directory, input: { sessionID, tool: 'skill', callID: 'unverified' },
        output: { output: 'private-after' } });
      const update = (fields, status, eventSession = sessionID) => m.recordOpencode({
        phase: 'event', directory, input: { event: { type: 'message.part.updated', properties: {
          sessionID: eventSession, part: { type: 'tool', tool: 'skill', sessionID, callID,
            state: { status, input: { name: 'private-input' }, output: 'private-output', error: 'private-error' }, ...fields },
        } } },
      });
      await update({}, 'running');
      await update({ callID: 'call-failed' }, 'error');
      await update({ callID: undefined }, 'completed');
      await update({ callID: 'invalid id' }, 'completed');
      await update({ tool: 'read' }, 'completed');
      await update({ type: 'text' }, 'completed');
      await update({}, 'completed', 'other-session');
      await update({}, 'completed');`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents(eventFile('oc-skill'))
    expect(events.filter(event => event.event === 'tool_done' && event.status === 'completed')).toEqual([
      { ts: expect.any(Number), event: 'tool_done', tool: 'skill', callId: 'call-ok', status: 'completed' },
    ])
    expect(existsSync(eventFile('other-session'))).toBe(false)
    expect(JSON.stringify(events)).not.toContain('private-')
  })

  it('records opencode session lifecycle (busy → active, idle → end) with consecutive duplicates skipped', () => {
    const paths = bind()
    const source = `const m = await import(${JSON.stringify(pathToFileURL(paths.recorder).href)});
      const status = (type) => m.recordOpencode({
        phase: 'event', directory: ${JSON.stringify(project)},
        input: { event: { type: 'session.status', properties: { sessionID: 'oc-life', status: { type } } } },
      });
      const busy = await status('busy');
      const busyAgain = await status('busy');
      const retry = await status('retry');
      const idle = await status('idle');
      const idleAgain = await status('idle');
      const active = await status('busy');
      if (!busy || busyAgain || retry || !idle || idleAgain || !active) process.exit(2)`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: project,
      encoding: 'utf8',
      env: { ...process.env, CAESARFLOW_HOME: dataRoot, CAESARFLOW_DISABLE_SERVICE: '1' },
    })
    expect(result.status, result.stderr).toBe(0)
    const events = readEvents(eventFile('oc-life'))
    // 合成 start + busy（retry 落盘失败不算事件）+ idle + busy：
    // 连续 busy/busy、连续 idle/idle 被 skipIfLast 去重，retry→idle 正常追加
    expect(events.map((e) => e.event)).toEqual(['session_start', 'session_active', 'session_end', 'session_active'])
    expect(events[2]).toMatchObject({ event: 'session_end', status: 'done' })
  })

  it('ends claude sessions on SessionEnd and revives resumed ones via SessionStart source=resume', () => {
    const paths = bind()
    const run = (payload: Record<string, unknown>): number =>
      runClaude(paths, payload, project).status
    expect(run({ session_id: 'cl-life', cwd: project, hook_event_name: 'SessionStart', source: 'startup' })).toBe(0)
    expect(run({ session_id: 'cl-life', cwd: project, hook_event_name: 'SessionEnd' })).toBe(0)
    expect(run({ session_id: 'cl-life', cwd: project, hook_event_name: 'SessionStart', source: 'resume' })).toBe(0)
    const events = readEvents(eventFile('cl-life'))
    expect(events.map((e) => e.event)).toEqual(['session_start', 'session_end', 'session_active'])
    expect(events[1]).toMatchObject({ status: 'done' })
  })

  it('honors exclusions and per-project pause without waking a service', () => {
    const paths = bind()
    const configFile = join(dataRoot, 'config.json')
    const config = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>
    writeFileSync(configFile, JSON.stringify({ ...config, exclude: [project] }))
    expect(runClaude(paths, {
      session_id: 'excluded', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' },
    }).status).toBe(0)
    expect(existsSync(join(dataRoot, 'projects'))).toBe(false)

    writeFileSync(configFile, JSON.stringify({ ...config, exclude: [] }))
    runClaude(paths, { session_id: 'session-1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } })
    const projectFile = join(dataRoot, 'projects', projectIdForRoot(realpathSync.native(project)), 'project.json')
    const metadata = JSON.parse(readFileSync(projectFile, 'utf8')) as Record<string, unknown>
    writeFileSync(projectFile, JSON.stringify({ ...metadata, paused: true }))
    const before = readFileSync(eventFile(), 'utf8')
    runClaude(paths, { session_id: 'session-1', hook_event_name: 'PostToolUse', tool_name: 'Read' })
    expect(readFileSync(eventFile(), 'utf8')).toBe(before)
  })

  it('persists events even when the detached service entry is broken', async () => {
    const paths = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'missing-server.mjs'), platform: 'linux' }).paths
    const result = runClaude(paths, {
      session_id: 'session-1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' },
    }, project, false)
    expect(result.status, result.stderr).toBe(0)
    expect(readEvents()[1]).toMatchObject({ event: 'tool_start', tool: 'Read' })
    expect(readdirSync(join(dataRoot, 'projects'))).toHaveLength(1)
    await vi.waitFor(() => {
      expect(readFileSync(paths.serviceLog, 'utf8')).toContain('ERR_MODULE_NOT_FOUND')
      const { pid } = JSON.parse(readFileSync(join(dataRoot, 'server.lock'), 'utf8')) as { pid: number }
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }, { timeout: 5_000 })
  })
})

describe('global autostart (darwin)', () => {
  function recorderLaunchctl() {
    const calls: string[][] = []
    const runner = (args: string[]) => {
      calls.push(args)
      return { status: 0 }
    }
    return { calls, runner }
  }

  it('fixes the node path into install.json and keeps it idempotent', () => {
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    const manifest = JSON.parse(readFileSync(join(dataRoot, 'install.json'), 'utf8')) as { nodePath?: string; installedAt?: string }
    expect(manifest.nodePath).toBe(resolve(process.execPath))
    const first = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'linux' })
    expect(first.changed).toEqual([])
    const again = JSON.parse(readFileSync(join(dataRoot, 'install.json'), 'utf8')) as { installedAt?: string }
    expect(again.installedAt).toBe(manifest.installedAt)
  })

  it('installs a LaunchAgent plist on darwin and bootstraps it once', () => {
    const { calls, runner } = recorderLaunchctl()
    const { paths } = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'darwin', launchctl: runner })
    expect(existsSync(paths.launchAgent)).toBe(true)
    const plist = readFileSync(paths.launchAgent, 'utf8')
    expect(plist).toContain(LAUNCH_AGENT_LABEL)
    expect(plist).toContain(resolve(process.execPath))
    expect(plist).toContain(paths.service)
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).toContain('<key>KeepAlive</key>')
    expect(plist).toContain('<key>SuccessfulExit</key>')
    expect(plist).toContain(paths.serviceLog)
    // 注册顺序：先 bootout 旧实例再 bootstrap
    expect(calls).toHaveLength(2)
    expect(calls[0]?.[0]).toBe('bootout')
    expect(calls[1]?.[0]).toBe('bootstrap')
    // 内容幂等：重 bind 不重写 plist、不再触碰 launchctl
    calls.length = 0
    const second = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'darwin', launchctl: runner })
    expect(second.changed).toEqual([])
    expect(calls).toEqual([])
  })

  it('unbind removes the LaunchAgent and boots out the service', () => {
    const { calls, runner } = recorderLaunchctl()
    const { paths } = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'darwin', launchctl: runner })
    expect(existsSync(paths.launchAgent)).toBe(true)
    calls.length = 0
    unbindGlobal({ homeDir, dataRoot, platform: 'darwin', launchctl: runner })
    expect(existsSync(paths.launchAgent)).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe('bootout')
  })

  it('doctor reports the autostart state on darwin', async () => {
    const { runner } = recorderLaunchctl()
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'darwin', launchctl: runner })
    const loaded = await diagnoseGlobal({ homeDir, dataRoot, platform: 'darwin', launchctl: runner })
    const check = loaded.checks.find((c) => c.name === 'autostart')
    expect(check?.ok, check?.detail).toBe(true)
    expect(check?.detail).toContain('loaded')

    const failing = (args: string[]) => ({ status: 1, stderr: args.join(' ') })
    const unloaded = await diagnoseGlobal({ homeDir, dataRoot, platform: 'darwin', launchctl: failing })
    const down = unloaded.checks.find((c) => c.name === 'autostart')
    expect(down?.ok).toBe(false)
    expect(down?.detail).toContain('not loaded')
  })

  it('wakes the service with the manifest node path instead of the host execPath', () => {
    // 回归：opencode 宿主是独立二进制，execPath ≠ node——recorder 曾用它 spawn
    // service.mjs 导致唤起永远静默失败。现在必须读 install.json 的 nodePath。
    expect(RECORDER_SOURCE).not.toContain('spawn(process.execPath')
    expect(RECORDER_SOURCE).toContain('install.json')
    expect(RECORDER_SOURCE).toContain('nodePath')
    expect(RECORDER_SOURCE).toContain("'service.log'")
  })
})

describe('global autostart (win32)', () => {
  it.skipIf(process.platform !== 'win32')('launches the service shim with Unicode paths via Windows Script Host', () => {
    const spacedRoot = join(root, '台 空格')
    const entry = join(root, 'service-entry.mjs')
    const marker = join(root, 'started.txt')
    const paths = bindGlobal({ homeDir, dataRoot: spacedRoot, serverEntry: entry, platform: 'win32' }).paths
    writeFileSync(entry, `import { writeFileSync, unlinkSync } from 'node:fs'
      writeFileSync(${JSON.stringify(marker)}, process.env.CAESARFLOW_HOME)
      unlinkSync(${JSON.stringify(paths.service)})
    `)
    // Shorten the supervisor's next check after the test shim removes itself.
    const script = readFileSync(paths.winAutostart, 'utf8').replace('WScript.Sleep 30000', 'WScript.Sleep 10')
    writeFileSync(paths.winAutostart, script)
    const result = spawnSync('cscript.exe', ['//Nologo', '//B', '//T:5', paths.winAutostart], { encoding: 'utf8', windowsHide: true })
    expect(result.status, result.stderr || result.error?.message).toBe(0)
    expect(readFileSync(marker, 'utf8')).toBe(spacedRoot)
  })

  it('installs a startup-folder vbs supervisor and keeps it idempotent', () => {
    const paths = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'win32' }).paths
    expect(existsSync(paths.winAutostart)).toBe(true)
    const vbs = readFileSync(paths.winAutostart, 'utf8')
    expect(vbs).toContain(GLOBAL_FINGERPRINT)
    expect(vbs).toContain(resolve(process.execPath))
    expect(vbs).toContain(paths.service)
    expect(vbs).toContain('CAESARFLOW_GLOBAL_SERVICE')
    expect(vbs).toContain('WScript.Sleep 30000')
    expect(vbs).toContain('WScript.Sleep 3000')
    // 幂等：重 bind 内容不变则零写入
    const second = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'win32' })
    expect(second.changed).toEqual([])
    // darwin 产物不应出现
    expect(existsSync(paths.launchAgent)).toBe(false)
  })

  it('unbind removes the vbs (the supervisor self-terminates once service.mjs is gone)', () => {
    const paths = bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'win32' }).paths
    expect(existsSync(paths.winAutostart)).toBe(true)
    const result = unbindGlobal({ homeDir, dataRoot, platform: 'win32' })
    expect(existsSync(paths.winAutostart)).toBe(false)
    expect(result.changed).toContain(paths.winAutostart)
  })

  it('doctor reports the autostart state on win32', async () => {
    bindGlobal({ homeDir, dataRoot, serverEntry: join(root, 'server.mjs'), platform: 'win32' })
    const installed = await diagnoseGlobal({ homeDir, dataRoot, platform: 'win32' })
    const check = installed.checks.find((c) => c.name === 'autostart')
    expect(check?.ok, check?.detail).toBe(true)
    expect(check?.detail).toContain('installed')

    rmSync(join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'caesarflow-service.vbs'), { force: true })
    const missing = await diagnoseGlobal({ homeDir, dataRoot, platform: 'win32' })
    const down = missing.checks.find((c) => c.name === 'autostart')
    expect(down?.ok).toBe(false)
    expect(down?.detail).toContain('missing')
  })
})
