import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeProjectRoot, projectIdForRoot, projectSlug } from '../src/project.js'

describe('projectIdForRoot', () => {
  it('uses a lowercase directory slug and the first ten sha256 hex digits of the normalized absolute root', () => {
    const root = resolve('/tmp/My Project')
    const hash = createHash('sha256').update(root).digest('hex').slice(0, 10)
    expect(projectIdForRoot('/tmp/My Project/')).toBe(`my-project-${hash}`)
  })

  it('is stable for equivalent normalized paths and distinguishes equal directory names', () => {
    expect(projectIdForRoot('/tmp/a/../Demo')).toBe(projectIdForRoot('/tmp/Demo/'))
    expect(projectIdForRoot('/tmp/one/Demo')).not.toBe(projectIdForRoot('/tmp/two/Demo'))
  })

  it('does not require the directory to exist and handles roots without a slug character', () => {
    expect(projectSlug('/tmp/项目')).toBe('project')
    expect(projectIdForRoot('/definitely/not/created/项目')).toMatch(/^project-[a-f0-9]{10}$/)
  })

  it('normalizes relative paths against the current working directory', () => {
    expect(normalizeProjectRoot('.')).toBe(resolve('.'))
    expect(projectIdForRoot('.')).toBe(projectIdForRoot(resolve('.')))
  })
})
