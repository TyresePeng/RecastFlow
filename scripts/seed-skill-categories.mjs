#!/usr/bin/env node
/**
 * 存量技能分类回填（一次性）：读 `<dataRoot>/skills/<name>/SKILL.md` 的名称与
 * description（frontmatter 优先，缺省取首个非空行），按关键词规则预标
 * 分类——写入 `<dataRoot>/library.skills-meta.json` 的 categories 表。
 *
 * 纪律：
 * - 只填缺失项：已有分类（或元数据文件已有该技能条目）的技能一律跳过，
 *   不覆盖用户已做的标注；
 * - 未命中任何规则的技能不写条目（留在「未分类」桶，等 UI 手动修）；
 * - 规则按序匹配，先命中先用——规则表在下方 RULES，按需增删后重跑。
 *
 * 用法：node scripts/seed-skill-categories.mjs [dataRoot]（缺省 ~/.recastflow）
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 关键词规则表：[分类, 命中词[]]，按序匹配（特异性高的在前）。 */
const RULES = [
  ['web3', ['web3', 'defi', 'solidity', 'nft', 'blockchain']],
  ['testing', ['test', 'tdd', 'e2e', 'mock', 'verification']],
  ['devops', ['deploy', 'ci', 'pipeline', 'bazel', 'monorepo', 'turborepo', 'nx', 'terraform', 'github-actions', 'gitlab', 'airflow', 'dbt', 'build', 'cloud', 'istio', 'linkerd', 'service-mesh', 'mtls', 'network', 'k8s', 'docker', 'cost']],
  ['git', ['git', 'worktree', 'branch', 'hook']],
  ['security', ['security', 'secrets', 'auth']],
  ['debugging', ['debug', 'diagnos', 'troubleshoot', 'error-handling']],
  ['review', ['review']],
  ['data', ['data', 'sql', 'postgres', 'spark', 'kpi', 'dashboard']],
  ['architecture', ['architecture', 'microservices', 'cqrs', 'event-store', 'saga', 'projection', 'api-design', 'system-design']],
  ['writing', ['writing', 'brainstorm', 'plan', 'storytelling', 'communication']],
  ['frontend', ['frontend', 'brand', 'landingpage', 'wcag', 'screen-reader']],
]

/** 词边界命中：关键词须出现在词首（`(^|[^a-z0-9])kw`）——避免 'ci' 误中
 * 'principles'、'pattern' 误中 'patterns' 之外的任意子串等噪声。 */
function hitsKeyword(haystack, keyword) {
  return new RegExp(`(^|[^a-z0-9])${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(haystack)
}

/** 两遍匹配：名称优先（词边界），全不中再用描述兜底（仅 ≥5 字符的关键词
 * 参与——短词 'test'/'plan'/'ci' 在自由文本里噪声太大）——描述里出现
 * 'deploy'/'review' 之类的强线索仍可归类，但不覆盖名称的强信号。 */
function matchCategory(name, description) {
  for (const [category, keywords] of RULES) {
    if (keywords.some((kw) => hitsKeyword(name, kw))) return category
  }
  const desc = description.toLowerCase()
  for (const [category, keywords] of RULES) {
    if (keywords.some((kw) => kw.length >= 5 && hitsKeyword(desc, kw))) return category
  }
  return null
}

const dataRoot = process.argv[2] ?? join(homedir(), '.caesarflow')
const skillsDir = join(dataRoot, 'skills')
const metaFile = join(dataRoot, 'library.skills-meta.json')

if (!existsSync(skillsDir)) {
  console.error(`skills 目录不存在：${skillsDir}`)
  process.exit(1)
}

/** frontmatter description 优先，缺省取首个非空行（与 server parseSkillMarkdown 的三级回退同思路，此处简化）。 */
function describeSkill(text) {
  const lines = text.split('\n')
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
      const m = /^description:\s*(.+)$/.exec(lines[i])
      if (m !== null) return m[1].trim()
    }
  }
  return lines.find((l) => l.trim() !== '')?.trim() ?? ''
}

const meta = existsSync(metaFile)
  ? (() => {
      try {
        return JSON.parse(readFileSync(metaFile, 'utf8'))
      } catch {
        return { categories: {}, origins: {} }
      }
    })()
  : { categories: {}, origins: {} }
meta.categories ??= {}
meta.origins ??= {}

const assigned = []
const skipped = []
for (const name of readdirSync(skillsDir).sort()) {
  const file = join(skillsDir, name, 'SKILL.md')
  if (!existsSync(file)) continue
  if (meta.categories[name] !== undefined) {
    skipped.push(`${name}（已有分类 ${meta.categories[name]}）`)
    continue
  }
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    skipped.push(`${name}（读取失败）`)
    continue
  }
  const category = matchCategory(name, describeSkill(text))
  if (category === null) continue
  meta.categories[name] = category
  assigned.push(`${name} → ${category}`)
}

if (assigned.length > 0) {
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n', 'utf8')
}

console.log(`已标注 ${assigned.length} 个，跳过 ${skipped.length} 个（已有分类/读取失败），未命中规则的不落盘。`)
for (const line of assigned) console.log(`  + ${line}`)
console.log('剩余技能留在「未分类」桶——在技能库页面用行内「分类」手动标注。')
