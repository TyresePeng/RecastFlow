import { describe, expect, it } from 'vitest'
import { parseGitHubSource } from '../src/github.js'

describe('parseGitHubSource', () => {
  it('parses the short owner/repo form without ref/path', () => {
    expect(parseGitHubSource('anthropics/skills')).toEqual({
      ok: true,
      source: { owner: 'anthropics', repo: 'skills' },
    })
  })
  it('parses full https URLs and strips paste noise (.git, #anchor, ?query, spaces)', () => {
    expect(parseGitHubSource('https://github.com/anthropics/skills')).toEqual({
      ok: true,
      source: { owner: 'anthropics', repo: 'skills' },
    })
    expect(parseGitHubSource('https://github.com/anthropics/skills.git')).toEqual({
      ok: true,
      source: { owner: 'anthropics', repo: 'skills' },
    })
    expect(parseGitHubSource(' https://github.com/anthropics/skills#readme ')).toEqual({
      ok: true,
      source: { owner: 'anthropics', repo: 'skills' },
    })
    expect(parseGitHubSource('https://github.com/anthropics/skills?tab=readme')).toEqual({
      ok: true,
      source: { owner: 'anthropics', repo: 'skills' },
    })
  })
  it('parses /tree/<ref>/<path> into ref + path', () => {
    expect(parseGitHubSource('https://github.com/owner/repo/tree/main/skills/foo')).toEqual({
      ok: true,
      source: { owner: 'owner', repo: 'repo', ref: 'main', path: 'skills/foo' },
    })
    expect(parseGitHubSource('owner/repo/tree/v1.2')).toEqual({
      ok: true,
      source: { owner: 'owner', repo: 'repo', ref: 'v1.2' },
    })
  })
  it('explicit ref/path overrides win over the URL', () => {
    expect(parseGitHubSource('https://github.com/owner/repo/tree/main/skills/foo', { ref: 'dev', path: 'other' })).toEqual({
      ok: true,
      source: { owner: 'owner', repo: 'repo', ref: 'dev', path: 'other' },
    })
    // 短格式 + 显式 ref：含斜杠分支名的唯一通道
    expect(parseGitHubSource('owner/repo', { ref: 'feature/x' })).toEqual({
      ok: true,
      source: { owner: 'owner', repo: 'repo', ref: 'feature/x' },
    })
  })
  it('rejects non-github, plaintext http, blob URLs and malformed input', () => {
    for (const bad of [
      '',
      '   ',
      'justone',
      'https://gitlab.com/owner/repo',
      'http://github.com/owner/repo',
      'https://github.com/owner/repo/blob/main/SKILL.md',
      'https://github.com/owner/repo/wiki',
      'owner/repo/tree', // tree 后无 ref
      'owner/repo/extra/deep',
      'owner//repo',
      '../etc/passwd',
      'owner/repo/tree/main/../../etc',
    ]) {
      const r = parseGitHubSource(bad)
      expect(r.ok, bad).toBe(false)
    }
    // tree/feature/x 不拒绝——单段 ref 语义下解析为 ref=feature, path=x
    // （多段 ref 需短格式 + 显式 ref 参数，见实现注释）
    expect(parseGitHubSource('owner/repo/tree/feature/x')).toEqual({
      ok: true,
      source: { owner: 'owner', repo: 'repo', ref: 'feature', path: 'x' },
    })
  })
  it('rejects invalid override values', () => {
    expect(parseGitHubSource('owner/repo', { ref: '' }).ok).toBe(false)
    expect(parseGitHubSource('owner/repo', { ref: '../x' }).ok).toBe(false)
    expect(parseGitHubSource('owner/repo', { path: '/abs' }).ok).toBe(false)
    expect(parseGitHubSource('owner/repo', { path: 'a//b' }).ok).toBe(false)
  })
  it('allows dots/underscores/dashes in segments but rejects traversal, spaces and empty segments', () => {
    expect(parseGitHubSource('some.org/my_repo-x').ok).toBe(true)
    expect(parseGitHubSource('owner/repo tree').ok).toBe(false)
    expect(parseGitHubSource('owner//repo').ok).toBe(false)
    expect(parseGitHubSource('owner/repo/').ok).toBe(true) // 尾斜杠是粘贴噪音
    expect(parseGitHubSource('owner/../repo').ok).toBe(false)
    // 段内连续点不构成遍历（GitHub 合法命名），仅整段 `..` 拒绝
    expect(parseGitHubSource('owner/re..po').ok).toBe(true)
  })
})
