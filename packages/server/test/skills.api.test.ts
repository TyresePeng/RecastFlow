/**
 * @file /api/skills REST 集成测试：buildServer({ projectRoot }) +
 * fastify.inject()，不真实 listen。每个用例独立 tmpdir 项目根（afterEach
 * 清理）。技能约定复用 @tyrese_guo_peng/recastflow-adapters 的本地技能语义（skills/<name>/
 * SKILL.md，本地 > 内置），server 只做 HTTP 形状——测试断言聚焦状态码、
 * DTO 形状与落盘效果，不重复验证 adapters 的解析细节。
 *
 * 内置保护是本组路由的核心纪律：本地覆盖内置是"编译期"行为（compile 读侧
 * 优先本地），但写侧（POST 创建）禁止遮蔽内置名——显式冲突优于隐式覆盖。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { BUILTIN_SKILLS } from '@tyrese_guo_peng/recastflow-adapters'
import { buildServer } from '../src/server.js'

let root: string
let server: FastifyInstance | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-server-skills-'))
})
afterEach(async () => {
  if (server) await server.close().catch(() => {})
  server = undefined
  rmSync(root, { recursive: true, force: true })
})

/** 带完整 frontmatter 的本地技能正文：description 进列表 DTO，GET 返回原文（含 frontmatter） */
const SKILL_WITH_FM = ['---', 'description: local alpha skill', '---', '', '# Alpha', '', 'alpha body'].join('\n')

/** 无 frontmatter 的正文：列表 description 回退为首个非空行（剥 # 前缀） */
const SKILL_NO_FM = '# Zeta body first line\n\nrest of zeta'

/** 播种辅助：往当前项目根的 skills/ 里写一个本地技能（整目录 + SKILL.md） */
function seedSkill(name: string, text: string): void {
  mkdirSync(join(root, 'skills', name), { recursive: true })
  writeFileSync(join(root, 'skills', name, 'SKILL.md'), text)
}

const app = () => buildServer({ projectRoot: root })

describe('GET /api/skills', () => {
  it('lists builtin skills when the skills directory does not exist (GET never creates it)', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/skills' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { name: 'git-workflow', source: 'builtin', description: BUILTIN_SKILLS['git-workflow'].description },
    ])
    // GET 只读：skills 目录缺失是常态（新项目），绝不因列表请求建目录
    expect(existsSync(join(root, 'skills'))).toBe(false)
  })

  it('lists local skills with parsed descriptions, local overriding builtin on name clash, sorted by name', async () => {
    seedSkill('zeta', SKILL_NO_FM)
    seedSkill('git-workflow', SKILL_WITH_FM) // 与内置同名 → 本地覆盖
    seedSkill('alpha-local', SKILL_WITH_FM)
    const res = await app().inject({ method: 'GET', url: '/api/skills' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { name: 'alpha-local', source: 'local', description: 'local alpha skill' },
      { name: 'git-workflow', source: 'local', description: 'local alpha skill' },
      { name: 'zeta', source: 'local', description: 'Zeta body first line' },
    ])
  })
})

describe('GET /api/skills/:name', () => {
  it('returns the raw local SKILL.md text verbatim (frontmatter preserved)', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const res = await app().inject({ method: 'GET', url: '/api/skills/alpha' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ name: 'alpha', source: 'local', body: SKILL_WITH_FM })
  })

  it('returns the builtin skill content as body for builtin-only names', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/skills/git-workflow' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ name: 'git-workflow', source: 'builtin', body: BUILTIN_SKILLS['git-workflow'].prompt })
  })

  it('404s with an error body for unknown skill names', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/skills/nope' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBeDefined()
  })
})

describe('POST /api/skills', () => {
  it('creates a local skill: 201 { file, name }, exact body on disk, listed as local', async () => {
    const text = '# My skill\n\nstep one'
    const res = await app().inject({ method: 'POST', url: '/api/skills', payload: { name: 'my-skill', body: text } })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({ file: 'skills/my-skill/SKILL.md', name: 'my-skill' })
    expect(readFileSync(join(root, 'skills/my-skill/SKILL.md'), 'utf8')).toBe(text)

    const list = await app().inject({ method: 'GET', url: '/api/skills' })
    expect(list.json()).toContainEqual({ name: 'my-skill', source: 'local', description: 'My skill' })
  })

  it('409s when a local skill with the same name already exists', async () => {
    seedSkill('my-skill', SKILL_WITH_FM)
    const res = await app().inject({ method: 'POST', url: '/api/skills', payload: { name: 'my-skill', body: 'x' } })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'skill already exists' })
    expect(readFileSync(join(root, 'skills/my-skill/SKILL.md'), 'utf8')).toBe(SKILL_WITH_FM)
  })

  it('409s when the name shadows a builtin skill (creation-time conflict, disk untouched)', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/skills',
      payload: { name: 'git-workflow', body: 'shadow attempt' },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBeDefined()
    expect(existsSync(join(root, 'skills/git-workflow'))).toBe(false)
  })

  // ID_PATTERN 合法的继承属性名（'constructor'）不得被原型链查找误判为内置——
  // Object.hasOwn 钉住（否则 POST 误 409 / GET 误 200 body undefined）
  it('treats ID_PATTERN-valid inherited property names (constructor) as regular local names', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/skills',
      payload: { name: 'constructor', body: '# not a builtin' },
    })
    expect(res.statusCode).toBe(201)
    const get = await app().inject({ method: 'GET', url: '/api/skills/constructor' })
    expect(get.statusCode).toBe(200)
    expect(get.json()).toEqual({ name: 'constructor', source: 'local', body: '# not a builtin' })
  })

  it('400s invalid names before touching the filesystem', async () => {
    const app1 = app()
    for (const name of ['../evil', '', 'UPPER']) {
      const res = await app1.inject({ method: 'POST', url: '/api/skills', payload: { name, body: 'x' } })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toContain('invalid skill name')
    }
    expect(existsSync(join(root, 'skills'))).toBe(false)
  })

  it('400s when name is missing or not a string', async () => {
    const app1 = app()
    const missing = await app1.inject({ method: 'POST', url: '/api/skills', payload: { body: 'x' } })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toContain('name')
    const bad = await app1.inject({ method: 'POST', url: '/api/skills', payload: { name: 42, body: 'x' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toContain('name')
  })

  it('400s when body is not a string', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/skills', payload: { name: 'my-skill', body: 42 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('body must be a string')
  })

  it('400s when a non-directory entry occupies the skill name (inverted EISDIR guard)', async () => {
    mkdirSync(join(root, 'skills'), { recursive: true })
    writeFileSync(join(root, 'skills/blocker'), 'a file where a directory should be')
    const res = await app().inject({ method: 'POST', url: '/api/skills', payload: { name: 'blocker', body: 'x' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('not a directory')
  })
})

describe('PUT /api/skills/:name', () => {
  it('rewrites an existing local skill: { ok: true }, raw text updated on disk', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const updated = '# Rewritten\n\nnew body'
    const res = await app().inject({ method: 'PUT', url: '/api/skills/alpha', payload: { body: updated } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    expect(readFileSync(join(root, 'skills/alpha/SKILL.md'), 'utf8')).toBe(updated)
  })

  it('400s builtin skills as read-only (no local file created)', async () => {
    const res = await app().inject({ method: 'PUT', url: '/api/skills/git-workflow', payload: { body: 'x' } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'builtin skills are read-only' })
    expect(existsSync(join(root, 'skills/git-workflow'))).toBe(false)
  })

  it('404s unknown skill names', async () => {
    const res = await app().inject({ method: 'PUT', url: '/api/skills/ghost', payload: { body: 'x' } })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBeDefined()
  })

  it('400s when body is not a string', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const res = await app().inject({ method: 'PUT', url: '/api/skills/alpha', payload: { body: 42 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('body must be a string')
    expect(readFileSync(join(root, 'skills/alpha/SKILL.md'), 'utf8')).toBe(SKILL_WITH_FM)
  })
})

describe('DELETE /api/skills/:name', () => {
  it('removes the whole local skill directory: 204, gone from disk and list', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    seedSkill('keeper', '# keep me')
    const res = await app().inject({ method: 'DELETE', url: '/api/skills/alpha' })
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')
    expect(existsSync(join(root, 'skills/alpha'))).toBe(false)
    const list = await app().inject({ method: 'GET', url: '/api/skills' })
    expect(list.json().map((s: { name: string }) => s.name)).toEqual(['git-workflow', 'keeper'])
  })

  it('400s builtin skills as read-only', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/skills/git-workflow' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'builtin skills are read-only' })
  })

  it('404s unknown skill names', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/skills/ghost' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBeDefined()
  })

  it('400s path traversal names before touching the filesystem', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/skills/..%2Fevil' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('invalid skill name')
  })
})

describe('POST /api/skills/deploy', () => {
  it('deploys all local skills to the requested target: 200 { results, warnings }, artifact on disk', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const res = await app().inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['claude-code'] } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      results: [{ target: 'claude-code', written: 1, backupDir: null }],
      warnings: [],
    })
    expect(existsSync(join(root, '.claude/skills/alpha/SKILL.md'))).toBe(true)
    expect(existsSync(join(root, '.opencode/skills/alpha/SKILL.md'))).toBe(false)
  })

  it('defaults to all known targets when body targets is missing (cli observe semantics)', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const res = await app().inject({ method: 'POST', url: '/api/skills/deploy' })
    expect(res.statusCode).toBe(200)
    const targets = (res.json().results as { target: string }[]).map((r) => r.target).sort()
    expect(targets).toEqual(['claude-code', 'opencode'])
    expect(existsSync(join(root, '.claude/skills/alpha/SKILL.md'))).toBe(true)
    expect(existsSync(join(root, '.opencode/skills/alpha/SKILL.md'))).toBe(true)
  })

  it('returns { results: [], unchanged: true } when everything is already deployed', async () => {
    seedSkill('alpha', SKILL_WITH_FM)
    const app1 = app()
    const first = await app1.inject({ method: 'POST', url: '/api/skills/deploy', payload: {} })
    expect(first.statusCode).toBe(200)
    const second = await app1.inject({ method: 'POST', url: '/api/skills/deploy', payload: {} })
    expect(second.statusCode).toBe(200)
    expect(second.json()).toEqual({ results: [], unchanged: true })
  })

  it('422s unknown targets with the invalid-targets discriminated payload', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['nope'] } })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ status: 'invalid-targets' })
    expect(res.json().error).toContain('nope')
  })

  it('400s malformed targets shapes (same parseTargets discipline as pipelines routes)', async () => {
    const app1 = app()
    for (const targets of ['claude-code', [42], {}]) {
      const res = await app1.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets } })
      expect(res.statusCode).toBe(400)
    }
  })

  it('deploys against the newly activated project root after activate', async () => {
    const rootB = mkdtempSync(join(tmpdir(), 'cf-server-skills-deploy-b-'))
    try {
      seedSkill('alpha-a', '# from root a')
      mkdirSync(join(rootB, 'skills', 'beta-b'), { recursive: true })
      writeFileSync(join(rootB, 'skills/beta-b/SKILL.md'), '# from root b')

      server = buildServer({ projectRoot: root, projects: [rootB] })
      const activate = await server.inject({ method: 'POST', url: `/api/projects/${encodeURIComponent(basename(rootB))}/activate` })
      expect(activate.statusCode).toBe(200)

      const res = await server.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['claude-code'] } })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({
        results: [{ target: 'claude-code', written: 1, backupDir: null }],
        warnings: [],
      })
      // 部署跟随激活根：产物落在 rootB，rootA 不被触碰
      expect(existsSync(join(rootB, '.claude/skills/beta-b/SKILL.md'))).toBe(true)
      expect(existsSync(join(root, '.claude/skills/alpha-a'))).toBe(false)
      expect(existsSync(join(root, '.claude/skills/beta-b'))).toBe(false)
    } finally {
      rmSync(rootB, { recursive: true, force: true })
    }
  })
})

describe('skills routes follow the active root', () => {
  it('lists and writes against the newly activated project root after activate', async () => {
    const rootB = mkdtempSync(join(tmpdir(), 'cf-server-skills-b-'))
    try {
      seedSkill('alpha-a', '# from root a')
      mkdirSync(join(rootB, 'skills', 'beta-b'), { recursive: true })
      writeFileSync(join(rootB, 'skills/beta-b/SKILL.md'), '# from root b')

      server = buildServer({ projectRoot: root, projects: [rootB] })

      const before = await server.inject({ method: 'GET', url: '/api/skills' })
      expect(before.json().map((s: { name: string }) => s.name)).toContain('alpha-a')

      const activate = await server.inject({ method: 'POST', url: `/api/projects/${encodeURIComponent(basename(rootB))}/activate` })
      expect(activate.statusCode).toBe(200)

      const after = await server.inject({ method: 'GET', url: '/api/skills' })
      const names = after.json().map((s: { name: string }) => s.name)
      expect(names).toContain('beta-b')
      expect(names).not.toContain('alpha-a')

      // 写路由同样跟随新根：POST 落在 rootB/skills 下，rootA 不被触碰
      const created = await server.inject({ method: 'POST', url: '/api/skills', payload: { name: 'in-b', body: '# b' } })
      expect(created.statusCode).toBe(201)
      expect(existsSync(join(rootB, 'skills/in-b/SKILL.md'))).toBe(true)
      expect(existsSync(join(root, 'skills/in-b'))).toBe(false)
    } finally {
      rmSync(rootB, { recursive: true, force: true })
    }
  })
})
