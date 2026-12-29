import { constants, type Stats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { parseSkillMarkdown } from '@recastflow/adapters'
import type { Target } from '@recastflow/core'

type Installation = { target: Target; scope: 'user' | 'project'; path: string; project?: string; compatibility?: true }
type InstalledSkill = { name: string; description: string; preview?: string; category?: string; installations: Installation[] }
type Location = Omit<Installation, 'path'> & { directory: string }
type Project = { root: string; name: string }

function userLocations(homeOverride?: string): Location[] {
  const home = homeOverride ?? homedir()
  const claude = (!homeOverride && process.env.CLAUDE_CONFIG_DIR) || join(home, '.claude')
  const config = (!homeOverride && process.env.XDG_CONFIG_HOME) || join(home, '.config')
  const claudeCompatibility = resolve(home, '.claude', 'skills')
  return [
    { directory: resolve(claude, 'skills'), target: 'claude-code', scope: 'user' },
    { directory: resolve(config, 'opencode', 'skills'), target: 'opencode', scope: 'user' },
    { directory: resolve(config, 'opencode', 'skill'), target: 'opencode', scope: 'user' },
    { directory: claudeCompatibility, target: 'opencode', scope: 'user', compatibility: true },
    { directory: resolve(home, '.agents', 'skills'), target: 'opencode', scope: 'user' },
  ]
}

function projectLocations({ root, name }: Project): Location[] {
  return [
    { directory: join(root, '.claude', 'skills'), target: 'claude-code', scope: 'project', project: name },
    { directory: join(root, '.opencode', 'skills'), target: 'opencode', scope: 'project', project: name },
    { directory: join(root, '.opencode', 'skill'), target: 'opencode', scope: 'project', project: name },
    { directory: join(root, '.claude', 'skills'), target: 'opencode', scope: 'project', project: name, compatibility: true },
    { directory: join(root, '.agents', 'skills'), target: 'opencode', scope: 'project', project: name },
  ]
}

type Match = { name: string; installation: Installation; resolvedPath: string; file: Stats }
const MAX_SKILL_BYTES = 256 * 1024
const isMissing = (error: NodeJS.ErrnoException) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? '')

async function readSkill(match: Match) {
  const file = await open(match.resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await file.stat()
    if (!info.isFile() || info.dev !== match.file.dev || info.ino !== match.file.ino) {
      throw Object.assign(new Error('skill file not found'), { statusCode: 404 })
    }
    if (info.size > MAX_SKILL_BYTES) throw Object.assign(new Error('skill file exceeds 256 KiB'), { statusCode: 413 })
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset > info.size) throw Object.assign(new Error('skill file changed while reading; try again'), { statusCode: 409 })
    return parseSkillMarkdown(buffer.toString('utf8', 0, offset), match.name)
  } finally {
    await file.close()
  }
}

async function scan({ directory, ...location }: Location): Promise<Match[]> {
  async function match(name: string, path: string): Promise<Match | undefined> {
    // Installed directories can be links. Only their regular Markdown files are previewable.
    try {
      const resolvedPath = join(await realpath(dirname(path)), basename(path))
      const file = await lstat(resolvedPath)
      if (!file.isFile()) return undefined
      return { name, installation: { ...location, path }, resolvedPath, file }
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return undefined
      throw error
    }
  }

  const maxDepth = location.target === 'opencode' ? 6 : 1
  async function walk(folder: string, depth: number): Promise<Match[]> {
    if (depth > 0) {
      const installed = await match(basename(folder), join(folder, 'SKILL.md'))
      if (installed) return [installed]
    }
    if (depth === maxDepth) return []
    const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
      if (isMissing(error)) return []
      throw error
    })
    const groups = await Promise.all(entries.map(async entry => {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') return []
      const path = join(folder, entry.name)
      if (depth === 0 && location.target === 'opencode' && entry.name !== 'SKILL.md' && entry.name.endsWith('.md') && !entry.isDirectory()) {
        const installed = await match(entry.name.slice(0, -3), path)
        return installed ? [installed] : []
      }
      if (entry.isDirectory()) return walk(path, depth + 1)
      // Accept linked skill directories but do not recurse into linked grouping directories.
      if (entry.isSymbolicLink()) {
        const installed = await match(entry.name, join(path, 'SKILL.md'))
        return installed ? [installed] : []
      }
      return []
    }))
    return groups.flat()
  }
  return walk(directory, 0)
}

type Categories = { read: () => Record<string, string>; set: (name: string, category: string | null) => string | null }
export const MAX_SKILL_CATEGORY_LENGTH = 32

export function registerInstalledSkills(app: FastifyInstance, projects: () => Project[], homeOverride: string | undefined, categoryStore: () => Categories) {
  async function discover() {
    const locations = [...userLocations(homeOverride), ...projects().flatMap(projectLocations)]
    return (await Promise.all(locations.map(scan))).flat()
  }
  const hasInstallation = async (name: string) => (await discover()).some(item => item.name === name)

  app.get('/api/installed-skills', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const categories = categoryStore()
    const byName = new Map<string, InstalledSkill>()
    const sources = new Map<string, Map<string, Match>>()
    for (const match of await discover()) {
      const { name, installation } = match
      const skill = byName.get(name) ?? { name, description: name, installations: [] }
      if (!skill.installations.some(item => item.target === installation.target && item.path === installation.path)) {
        skill.installations.push(installation)
      }
      byName.set(name, skill)
      const files = sources.get(name) ?? new Map<string, Match>()
      if (!files.has(installation.path)) files.set(installation.path, match)
      sources.set(name, files)
    }
    const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
    const saved = categories.read()
    return Promise.all(skills.map(async skill => {
      if (Object.hasOwn(saved, skill.name)) skill.category = saved[skill.name]
      for (const match of sources.get(skill.name)?.values() ?? []) {
        const text = await readSkill(match).catch(() => undefined)
        if (!text) continue
        if (skill.description === skill.name) skill.description = text.description.slice(0, 400)
        const excerpt = text.body.replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim()
        if (excerpt && !skill.preview) {
          skill.preview = excerpt.length > 120 ? `${excerpt.slice(0, 119).trimEnd()}…` : excerpt
        }
        if (skill.preview && skill.description !== skill.name) break
      }
      return skill
    }))
  })

  app.patch<{ Querystring: { name?: string }; Body: { category?: unknown } }>('/api/installed-skills/category', async (req, reply) => {
    const categories = categoryStore()
    const { name } = req.query
    const raw = req.body?.category
    if (typeof name !== 'string' || !name || (raw !== null && typeof raw !== 'string')) {
      return reply.code(400).send({ error: 'name and a string or null category are required' })
    }
    const category = typeof raw === 'string' ? raw.trim() || null : null
    if (category && category.length > MAX_SKILL_CATEGORY_LENGTH) {
      return reply.code(400).send({ error: `category must be at most ${MAX_SKILL_CATEGORY_LENGTH} characters` })
    }
    if (!await hasInstallation(name)) return reply.code(404).send({ error: 'installed skill not found' })
    return { ok: true, name, category: categories.set(name, category) }
  })

  app.get<{ Querystring: { name?: string; path?: string } }>('/api/installed-skills/detail', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    // A path selects an existing inventory entry; it is never used as an arbitrary file argument.
    const match = (await discover()).find(item => item.name === req.query.name && item.installation.path === req.query.path)
    if (!match) return reply.code(404).send({ error: 'installed skill not found' })
    const { path } = match.installation
    try {
      return { path, body: (await readSkill(match)).body }
    } catch (error) {
      if (isMissing(error as NodeJS.ErrnoException)) return reply.code(404).send({ error: 'installed skill not found' })
      throw error
    }
  })
  return hasInstallation
}
