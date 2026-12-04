/**
 * GitHub 技能导入编排层单测：fetchFn 全 mock（fixture 按 URL 分发）。
 * 覆盖：discover（默认分支回退 / path 限定 / 根单文件 SKILL.md / 上限截断
 * / tree truncated 警告 / 单文件 raw 失败兜底 / 404 与限流归一）+ import
 * （映射缺失 skip / builtin 冲突 / 本地同名 overwrite 门 / writeSkill 回调
 * / 拉取失败 skip 不阻断）。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  discoverGitHubSkills,
  githubTokenFromEnv,
  GitHubImportError,
  importGitHubSkills,
  MAX_IMPORT_SKILLS,
} from '../src/github-import.js'
import type { GitHubSource } from '@tyrese_guo_peng/recastflow-adapters'

type FetchCall = { url: string; headers: Record<string, string> }

/** 按 URL 精确匹配分发响应的 mock fetch（URL 确定性已知——前缀包含匹配会
 * 让 tree URL 误中 repo meta 路由）。raw 路由的 body 是纯文本原样返回，
 * API 路由的 body 才 JSON 序列化。 */
function mockFetch(routes: Array<{ match: string; status?: number; body: unknown }>): { fetchFn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
    const route = routes.find((r) => url === r.match || (r.match.startsWith('raw.githubusercontent.com') && url.includes(r.match)))
    if (route === undefined) throw new Error(`no route for ${url}`)
    const status = route.status ?? 200
    const isRaw = route.match.startsWith('raw.githubusercontent.com')
    const body = isRaw && status === 200 ? String(route.body) : JSON.stringify(route.body)
    return new Response(body, { status })
  }) as typeof fetch
  return { fetchFn, calls }
}

const REPO_META = { match: 'https://api.github.com/repos/owner/repo', body: { default_branch: 'main' } }

/** 两个技能的 tree fixture：skills/alpha 与 skills/beta 各一个 SKILL.md。 */
const TREE = {
  match: 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1',
  body: {
    tree: [
      { path: 'skills/alpha/SKILL.md', type: 'blob' },
      { path: 'skills/alpha/extra.txt', type: 'blob' },
      { path: 'skills/beta/SKILL.md', type: 'blob' },
      { path: 'docs/SKILL.md', type: 'blob' },
      { path: 'skills/nested', type: 'tree' },
    ],
  },
}

const RAW_ALPHA = {
  match: 'raw.githubusercontent.com/owner/repo/main/skills/alpha/SKILL.md',
  body: '---\nname: alpha\ndescription: alpha desc\n---\nbody\n',
}
const RAW_BETA = {
  match: 'raw.githubusercontent.com/owner/repo/main/skills/beta/SKILL.md',
  body: 'beta raw body without frontmatter',
}
const RAW_DOCS = {
  match: 'raw.githubusercontent.com/owner/repo/main/docs/SKILL.md',
  body: '---\ndescription: docs skill\n---\nbody\n',
}

const SOURCE: GitHubSource = { owner: 'owner', repo: 'repo' }

describe('githubTokenFromEnv', () => {
  it('prefers CAESARFLOW_GITHUB_TOKEN and ignores blank values', () => {
    expect(githubTokenFromEnv({ CAESARFLOW_GITHUB_TOKEN: ' t1 ', GITHUB_TOKEN: 't2' } as NodeJS.ProcessEnv)).toBe('t1')
    expect(githubTokenFromEnv({ GITHUB_TOKEN: 't2' } as NodeJS.ProcessEnv)).toBe('t2')
    expect(githubTokenFromEnv({ GITHUB_TOKEN: '  ' } as NodeJS.ProcessEnv)).toBeUndefined()
    expect(githubTokenFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined()
  })
})

describe('discoverGitHubSkills', () => {
  it('lists SKILL.md entries with parsed descriptions and falls back to default_branch', async () => {
    const { fetchFn, calls } = mockFetch([REPO_META, TREE, RAW_ALPHA, RAW_BETA, RAW_DOCS])
    const r = await discoverGitHubSkills({ source: SOURCE, fetchFn })
    expect(r.ref).toBe('main')
    expect(r.skills.map((s) => s.name).sort()).toEqual(['alpha', 'beta', 'docs'])
    const alpha = r.skills.find((s) => s.name === 'alpha')
    expect(alpha?.description).toBe('alpha desc')
    expect(alpha?.path).toBe('skills/alpha/SKILL.md')
    const beta = r.skills.find((s) => s.name === 'beta')
    expect(beta?.description).toBe('beta raw body without frontmatter')
    // API 调用恰好 2 次（repo meta + tree），raw 逐文件
    expect(calls.filter((c) => c.url.includes('api.github.com'))).toHaveLength(2)
    expect(calls.filter((c) => c.url.includes('raw.githubusercontent.com'))).toHaveLength(3)
  })
  it('explicit ref skips the repo metadata call; path option scopes the tree', async () => {
    const { fetchFn, calls } = mockFetch([
      { match: 'https://api.github.com/repos/owner/repo/git/trees/dev?recursive=1', body: { tree: [TREE.body.tree[0], TREE.body.tree[1]] } },
      // ref=dev → raw URL 带 dev 路径段（与 main 的 RAW_ALPHA fixture 不同）
      { match: 'raw.githubusercontent.com/owner/repo/dev/skills/alpha/SKILL.md', body: '---\nname: alpha\ndescription: alpha desc\n---\nbody\n' },
    ])
    const r = await discoverGitHubSkills({ source: { ...SOURCE, ref: 'dev', path: 'skills/alpha' }, fetchFn })
    expect(r.ref).toBe('dev')
    expect(r.skills.map((s) => s.name)).toEqual(['alpha'])
    // 无 repo meta 调用（ref 显式给出）
    expect(calls.filter((c) => c.url.includes('/repos/owner/repo') && !c.url.includes('/git/trees'))).toHaveLength(0)
  })
  it('repo-root single SKILL.md takes the repo name', async () => {
    const { fetchFn } = mockFetch([
      REPO_META,
      { match: 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1', body: { tree: [{ path: 'SKILL.md', type: 'blob' }] } },
      { match: 'raw.githubusercontent.com/owner/repo/main/SKILL.md', body: '---\ndescription: root skill\n---\n' },
    ])
    const r = await discoverGitHubSkills({ source: SOURCE, fetchFn })
    expect(r.skills).toEqual([{ name: 'repo', path: 'SKILL.md', description: 'root skill' }])
  })
  it('falls back to the contents API when raw is unreachable, with raw retries in between', async () => {
    // raw ×2 失败（网络抖动重试）→ contents API 回退命中（api.github.com 在
    // raw 被干扰的网络下通常仍可达）
    let rawAttempts = 0
    const fetchFn = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url.includes('raw.githubusercontent.com')) {
        rawAttempts++
        return new Response('boom', { status: 500 })
      }
      if (url === 'https://api.github.com/repos/owner/repo') {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1') {
        return new Response(JSON.stringify({ tree: [{ path: 'skills/alpha/SKILL.md', type: 'blob' }] }), { status: 200 })
      }
      if (url === 'https://api.github.com/repos/owner/repo/contents/skills/alpha/SKILL.md?ref=main') {
        // raw Accept 头直接回原文（不是 JSON）
        return new Response('---\ndescription: via contents api\n---\nbody\n', { status: 200 })
      }
      throw new Error(`no route for ${url}`)
    }) as typeof fetch
    const r = await discoverGitHubSkills({ source: SOURCE, fetchFn })
    expect(rawAttempts).toBe(2)
    expect(r.skills[0]?.description).toBe('via contents api')
    expect(r.skills[0]?.name).toBe('alpha')
  })
  it('caps at MAX_IMPORT_SKILLS with an omitted warning; truncated tree adds a warning', async () => {
    const many = Array.from({ length: MAX_IMPORT_SKILLS + 2 }, (_, i) => ({ path: `skills/s${String(i).padStart(2, '0')}/SKILL.md`, type: 'blob' }))
    const { fetchFn } = mockFetch([
      REPO_META,
      { match: 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1', body: { tree: many, truncated: true } },
      // raw 全部 404 → description 兜底技能名（不阻断）
      { match: 'raw.githubusercontent.com/owner/repo', status: 404, body: 'not found' },
    ])
    const r = await discoverGitHubSkills({ source: SOURCE, fetchFn })
    expect(r.skills).toHaveLength(MAX_IMPORT_SKILLS)
    expect(r.warnings.some((w) => w.includes('truncated'))).toBe(true)
    expect(r.warnings.some((w) => w.includes('2 skills omitted'))).toBe(true)
    // 兜底描述 = 技能名
    expect(r.skills.every((s) => s.description === s.name)).toBe(true)
  })
  it('normalizes GitHub errors: 404 / 403 rate limit / network failure', async () => {
    const notFound = mockFetch([{ match: 'https://api.github.com/repos/owner/repo', status: 404, body: '{"message":"Not Found"}' }])
    await expect(discoverGitHubSkills({ source: SOURCE, fetchFn: notFound.fetchFn }))
      .rejects.toMatchObject({ status: 404, message: expect.stringContaining('not found') })
    const limited = mockFetch([{ match: 'https://api.github.com/repos/owner/repo', status: 403, body: '{"message":"API rate limit exceeded"}' }])
    await expect(discoverGitHubSkills({ source: SOURCE, fetchFn: limited.fetchFn }))
      .rejects.toMatchObject({ status: 429 })
    const broken = mockFetch([])
    await expect(discoverGitHubSkills({ source: SOURCE, fetchFn: broken.fetchFn }))
      .rejects.toBeInstanceOf(GitHubImportError)
  })
  it('sends bearer token when provided', async () => {
    const { fetchFn, calls } = mockFetch([REPO_META, TREE, RAW_ALPHA, RAW_BETA, RAW_DOCS])
    await discoverGitHubSkills({ source: SOURCE, fetchFn, token: 'tok-1' })
    expect(calls.every((c) => c.headers.authorization === 'Bearer tok-1')).toBe(true)
  })
})

describe('importGitHubSkills', () => {
  const makeOptions = (fetchFn: typeof fetch, over: Partial<Parameters<typeof importGitHubSkills>[0]> = {}) => ({
    source: SOURCE,
    names: ['alpha'],
    overwrite: false,
    fetchFn,
    writeSkill: vi.fn(),
    localNames: new Set<string>(),
    builtinNames: new Set<string>(),
    ...over,
  })

  it('imports selected skills through the writeSkill callback (path passed through, ref returned)', async () => {
    const { fetchFn } = mockFetch([REPO_META, TREE, RAW_ALPHA, RAW_BETA, RAW_DOCS])
    const opts = makeOptions(fetchFn, { names: ['alpha', 'docs'] })
    const r = await importGitHubSkills(opts)
    expect(r.imported).toEqual(['alpha', 'docs'])
    expect(r.skipped).toEqual([])
    expect(r.ref).toBe('main')
    expect(opts.writeSkill).toHaveBeenCalledTimes(2)
    // 第三参 = 仓库内 SKILL.md 路径（server 侧来源追溯落盘用）
    expect(opts.writeSkill).toHaveBeenCalledWith('alpha', expect.stringContaining('alpha desc'), 'skills/alpha/SKILL.md')
    expect(opts.writeSkill).toHaveBeenCalledWith('docs', expect.stringContaining('docs skill'), 'docs/SKILL.md')
  })
  it('skips names missing from the repo, builtin conflicts, and local conflicts without overwrite', async () => {
    const { fetchFn } = mockFetch([REPO_META, TREE, RAW_ALPHA, RAW_BETA, RAW_DOCS])
    const opts = makeOptions(fetchFn, {
      // docs 在仓库中存在且被标为内置 → builtin 短路（not-found 只对仓库里没有的名字）
      names: ['alpha', 'beta', 'ghost', 'docs'],
      localNames: new Set(['beta']),
      builtinNames: new Set(['docs']),
    })
    const r = await importGitHubSkills(opts)
    expect(r.imported).toEqual(['alpha'])
    expect(r.skipped).toEqual([
      { name: 'beta', reason: 'exists' },
      { name: 'ghost', reason: 'not-found' },
      { name: 'docs', reason: 'builtin' },
    ])
    expect(opts.writeSkill).toHaveBeenCalledTimes(1)
  })
  it('overwrite=true imports over local conflicts', async () => {
    const { fetchFn } = mockFetch([REPO_META, TREE, RAW_ALPHA, RAW_BETA, RAW_DOCS])
    const opts = makeOptions(fetchFn, {
      names: ['beta'],
      overwrite: true,
      localNames: new Set(['beta']),
    })
    const r = await importGitHubSkills(opts)
    expect(r.imported).toEqual(['beta'])
    expect(opts.writeSkill).toHaveBeenCalledWith('beta', expect.any(String), 'skills/beta/SKILL.md')
  })
  it('a failing raw fetch skips that skill without blocking others', async () => {
    const { fetchFn } = mockFetch([
      REPO_META,
      TREE,
      { match: 'raw.githubusercontent.com/owner/repo/main/skills/alpha/SKILL.md', status: 500, body: 'boom' },
      RAW_BETA,
      RAW_DOCS,
    ])
    const opts = makeOptions(fetchFn, { names: ['alpha', 'beta'] })
    const r = await importGitHubSkills(opts)
    expect(r.imported).toEqual(['beta'])
    expect(r.skipped).toEqual([{ name: 'alpha', reason: 'fetch-failed' }])
  })
  it('propagates repo-level discovery errors (404)', async () => {
    const { fetchFn } = mockFetch([{ match: 'https://api.github.com/repos/owner/repo', status: 404, body: 'nf' }])
    await expect(importGitHubSkills(makeOptions(fetchFn))).rejects.toBeInstanceOf(GitHubImportError)
  })
})
