import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const claude = '.claude/commands/context-to-skill.md'
const opencode = '.opencode/skills/context-to-skill/SKILL.md'
const oldOpenCodeCommand = '.opencode/commands/context-to-skill.md'

describe('recastflow context-to-skill install', () => {
  let sandbox: string
  let project: string

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'recastflow-context-to-skill-'))
    project = join(sandbox, 'demo project')
    mkdirSync(project)
  })
  afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

  function install(...options: string[]) {
    return spawnSync(process.execPath, [cli, 'context-to-skill', 'install', '--cwd', project, ...options], {
      cwd: sandbox, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  it('installs a Claude command and an OpenCode skill without exposing an OpenCode command template', () => {
    const result = install()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('/context-to-skill')
    expect(readdirSync(project).sort()).toEqual(['.claude', '.opencode'])
    const claudeCommand = readFileSync(join(project, claude), 'utf8')
    const openCodeSkill = readFileSync(join(project, opencode), 'utf8')
    expect(claudeCommand).toContain('disable-model-invocation: true')
    expect(claudeCommand).toContain('$ARGUMENTS')
    expect(openCodeSkill).toContain('name: context-to-skill')
    expect(openCodeSkill).not.toContain('$ARGUMENTS')
    expect(openCodeSkill).toContain('skills/<name>/SKILL.md')
    expect(existsSync(join(project, oldOpenCodeCommand))).toBe(false)
  })

  it('installs one target and does not rewrite it on subsequent runs', () => {
    const first = install('--targets', 'opencode')
    expect(first.status, first.stderr).toBe(0)
    expect(existsSync(join(project, '.claude'))).toBe(false)
    const file = join(project, opencode)
    const before = statSync(file).mtimeMs
    const again = install('--targets', 'opencode')
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('unchanged')
    expect(statSync(file).mtimeMs).toBe(before)
  })

  it('preflights both targets and leaves a user-authored command intact', () => {
    mkdirSync(join(project, '.opencode/skills/context-to-skill'), { recursive: true })
    writeFileSync(join(project, opencode), 'My existing command\n')
    const result = install()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('already exists')
    expect(readFileSync(join(project, opencode), 'utf8')).toBe('My existing command\n')
    expect(existsSync(join(project, claude))).toBe(false)
  })

  it('leaves an existing OpenCode slash command intact and asks the user to move it', () => {
    mkdirSync(join(project, '.opencode/commands'), { recursive: true })
    writeFileSync(join(project, oldOpenCodeCommand), 'Existing command\n')
    const result = install()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('move it')
    expect(readFileSync(join(project, oldOpenCodeCommand), 'utf8')).toBe('Existing command\n')
    expect(existsSync(join(project, opencode))).toBe(false)
    expect(existsSync(join(project, claude))).toBe(false)
  })

  it('rejects invalid targets without writing', () => {
    const result = install('--targets', 'claude-code,unknown')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unknown target')
    expect(readdirSync(project)).toEqual([])
  })

  it('does not install through a linked host configuration directory', () => {
    const outside = join(sandbox, 'external')
    mkdirSync(outside)
    symlinkSync(outside, join(project, '.opencode'), process.platform === 'win32' ? 'junction' : 'dir')
    const result = install()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('symbolic link')
    expect(readdirSync(outside)).toEqual([])
    expect(existsSync(join(project, claude))).toBe(false)
  })
})
