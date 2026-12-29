import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { buildServer } from '../src/server.js'

it.each(['global', 'project'] as const)('discovers installed skills read-only in %s mode', async mode => {
  const temp = mkdtempSync(join(tmpdir(), 'rf-installed-skills-'))
  const home = join(temp, 'home')
  const dataRoot = join(temp, 'data')
  const deployRoot = join(temp, 'deploy')
  const project = join(temp, 'sample')
  const skill = (root: string, folder: string, name: string, desc: string) => {
    const dir = join(root, folder, name)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'SKILL.md')
    writeFileSync(path, `---\nname: ${name}\ndescription: ${desc}\n---\n${desc} instructions. ${'More details. '.repeat(12)}End of full body.\n`)
    return path
  }
  const claude = skill(home, '.claude/skills', 'dual-host', 'Claude description')
  const open = skill(home, '.config/opencode/skill', 'dual-host', 'OpenCode description')
  const shared = skill(home, '.agents/skills', 'host-only', 'Shared directory')
  const nested = skill(home, '.config/opencode/skills/team', 'nested-skill', 'Nested OpenCode skill')
  const flat = join(home, '.config', 'opencode', 'skills', 'flat-skill.md')
  writeFileSync(flat, '---\nname: Flat Skill Label\ndescription: Flat skill description\n---\n')
  const local = skill(project, '.opencode/skills', 'project-only', 'Project skill')
  skill(deployRoot, '.claude/skills', 'deploy-sandbox', 'Not part of the real home')
  mkdirSync(join(home, '.config', 'opencode', 'skills', 'missing-file'), { recursive: true })
  const entry = join(dataRoot, 'projects', 'sample')
  mkdirSync(entry, { recursive: true })
  writeFileSync(join(entry, 'project.json'), JSON.stringify({ id: 'sample', name: 'sample', root: project, cli: 'opencode', createdAt: 0, updatedAt: 0 }))

  const opts = { ...(mode === 'global' ? { dataRoot } : { projectRoot: project }), deployRoot, installedSkillsHome: home }
  const app = buildServer(opts)
  try {
    const response = await app.inject('/api/installed-skills')
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([
      { name: 'dual-host', description: 'Claude description', preview: expect.stringContaining('Claude description instructions.'), installations: [
        { target: 'claude-code', scope: 'user', path: claude }, { target: 'opencode', scope: 'user', path: open },
        { target: 'opencode', scope: 'user', path: claude, compatibility: true },
      ] },
      { name: 'flat-skill', description: 'Flat skill description', installations: [{ target: 'opencode', scope: 'user', path: flat }] },
      { name: 'host-only', description: 'Shared directory', preview: expect.any(String), installations: [{ target: 'opencode', scope: 'user', path: shared }] },
      { name: 'nested-skill', description: 'Nested OpenCode skill', preview: expect.any(String), installations: [{ target: 'opencode', scope: 'user', path: nested }] },
      { name: 'project-only', description: 'Project skill', preview: expect.any(String), installations: [{ target: 'opencode', scope: 'project', path: local, project: 'sample' }] },
    ])
    expect(response.body).not.toContain('End of full body.')
    const detail = (path: string, name = 'dual-host') => app.inject(`/api/installed-skills/detail?${new URLSearchParams({ name, path })}`)
    expect((await detail(open)).json()).toMatchObject({ body: expect.stringMatching(/^OpenCode description instructions\..*End of full body\.$/), path: open })
    expect((await detail(claude)).json()).toMatchObject({ body: expect.stringContaining('Claude description instructions.'), path: claude })
    expect((await detail(join(entry, 'project.json'))).statusCode).toBe(404)
    const longName = 'skill-'.repeat(18)
    const longPath = skill(home, '.claude/skills', longName, 'Long name')
    expect((await detail(longPath, longName)).json()).toMatchObject({ body: expect.stringContaining('Long name instructions.'), path: longPath })
    const before = readFileSync(open, 'utf8')
    const categorize = (name: string, category: unknown) => app.inject({ method: 'PATCH', url: `/api/installed-skills/category?${new URLSearchParams({ name })}`, payload: { category } })
    expect((await categorize('dual-host', 'x'.repeat(33))).statusCode).toBe(400)
    expect((await categorize('not-installed', 'review')).statusCode).toBe(404)
    expect((await categorize('dual-host', '  Review  ')).json()).toMatchObject({ name: 'dual-host', category: 'Review' })
    const reopened = buildServer(opts)
    try {
      const listing = await reopened.inject('/api/installed-skills')
      expect(listing.json()).toContainEqual(expect.objectContaining({ name: 'dual-host', category: 'Review' }))
    } finally { await reopened.close() }
    expect(readFileSync(open, 'utf8')).toBe(before)
    if (mode === 'global') {
      expect((await app.inject({ method: 'POST', url: '/api/skills', payload: { name: 'dual-host', body: '# Library copy' } })).statusCode).toBe(201)
      expect((await app.inject({ method: 'DELETE', url: '/api/skills/dual-host' })).statusCode).toBe(204)
      expect((await app.inject('/api/installed-skills')).json()).toContainEqual(expect.objectContaining({ name: 'dual-host', category: 'Review' }))
    }
    expect((await categorize('dual-host', null)).json()).toMatchObject({ category: null })
    expect((await app.inject('/api/installed-skills')).json().find((item: { name: string }) => item.name === 'dual-host')).not.toHaveProperty('category')
    expect(existsSync(join(dataRoot, 'skills', 'dual-host', 'SKILL.md'))).toBe(false)
    expect(existsSync(join(project, 'skills'))).toBe(false)
  } finally {
    await app.close()
    rmSync(temp, { recursive: true, force: true })
  }
})
