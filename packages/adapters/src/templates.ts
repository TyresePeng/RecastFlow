/**
 * 内置模板表与模板存在性校验（spec §3 遗留项的适配层落点）。
 *
 * 三张内置表：
 * - {@link BUILTIN_AGENT_TEMPLATES}：agent 模板（四套内置 pipeline 用到的全部角色）
 * - {@link BUILTIN_SKILLS}：skill 模板（共享注册表，供两家 adapter 编译时取正文）
 * - {@link BUILTIN_PIPELINES}：四套开箱即用的 pipeline 模板
 *
 * 校验函数 {@link checkTemplates} 对应 spec §3 的"模板引用存在性"规则——
 * 该规则在设计文档中被延后，本模块在 adapter 层补齐：deploy 前阻塞校验
 * agent/skill 节点引用的 template 是否可解析（内置表或用户项目目录）。
 *
 * Plan 6 追加：项目本地技能（`<root>/skills/<name>/SKILL.md`）的解析与内容
 * 读取也收敛在本模块（{@link resolveSkillContent} 等）——内置表与本地技能
 * 同属"skill 模板解析"职责，且 checkTemplates / compile / deploySkills 三个
 * 消费方都要走"本地 > 内置"同一顺序，放在一处避免循环导入（本地解析依赖
 * BUILTIN_SKILLS 回退，内置存在性校验又依赖本地目录判定）。
 *
 * 所有导出表在模块初始化时被深冻结（含 pipeline 的 nodes/edges 数组与
 * 节点对象）；消费方如需修改，必须先自行拷贝（{ ...pipeline }、[...nodes]）。
 */
import type { Pipeline, Target } from '@recastflow/core'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSafeSegment } from './shared.js'

/** agent 模板：给 LLM 的一句角色说明（description）与任务指令（prompt），生成产物为英文。 */
export type AgentTemplate = { description: string; prompt: string }

const t = (description: string, prompt: string) => ({ description, prompt })

/**
 * 内置 agent 模板表。键为 template 名（与 DSL 中 agent 节点的 template 字段对应），
 * 共 13 个角色：feature-dev / bugfix / refactor 三套流程的角色 + role-pack 的
 * pm / architect / qa。prompt 精炼，只约定角色职责，具体流程上下文由编译期
 * 拼接的 Flow 段（shared.flowSection）补充。
 *
 * 表已被深冻结；消费方如需修改，先展开拷贝（{ ...tpl }）。
 */
export const BUILTIN_AGENT_TEMPLATES: Record<string, AgentTemplate> = {
  'spec-writer': t('Writes the spec from a feature request',
    'Write a concise spec (problem, goals, non-goals, acceptance criteria) to the artifact path assigned by the pipeline.'),
  'planner': t('Turns a spec into an implementation plan',
    'Turn the upstream spec into a step-by-step implementation plan with file-level changes and risks.'),
  'task-splitter': t('Splits a plan into a task checklist',
    'Split the plan into an ordered task checklist with estimates and dependencies.'),
  'implementer': t('Implements a task per the plan',
    'Implement exactly the assigned task from the plan. Keep changes minimal and consistent with existing style.'),
  'verifier': t('Verifies implementation against acceptance criteria',
    'Run the test suite and verify each acceptance criterion. Report pass/fail per criterion.'),
  // 库角色模板，未被内置 pipeline 引用，保留供用户 pipeline 使用，勿删
  'reviewer': t('Reviews the change for quality and correctness',
    'Review the diff for correctness, style, and hidden risks. List blocking vs non-blocking findings.'),
  'bug-reproducer': t('Reproduces a reported bug with a failing test',
    'Reproduce the reported bug with a minimal failing test. Capture the failure output.'),
  'fixer': t('Fixes the bug minimally',
    'Fix the bug with the smallest correct change. Do not refactor unrelated code.'),
  'analyzer': t('Analyzes the code area before refactoring',
    'Analyze the target area: structure, coupling, test coverage. Produce a refactor proposal.'),
  'refactorer': t('Executes the refactor without behavior change',
    'Execute the refactor per the plan. Behavior must not change; run tests to prove it.'),
  'pm': t('Defines requirements and priorities',
    'Define the requirement: users, jobs-to-be-done, success metrics, priorities.'),
  'architect': t('Designs the technical approach',
    'Design the approach: components, interfaces, data flow, trade-offs.'),
  'qa': t('Designs and runs acceptance checks',
    'Define acceptance checks and execute them. Report coverage of the requirement.'),
}

/**
 * 内置 skill 模板表。键为 template 名（与 DSL 中 skill 节点的 template 字段对应），
 * 值为 skill 的角色说明与指令正文，编译为各家的 skill 文件
 * （claude：`.claude/skills/<name>/SKILL.md`；opencode：`.opencode/skills/<name>/SKILL.md`）。
 *
 * 偏差记录：原计划（Task 5）把本表放在 claude-code.ts 内；按评审意见上移到
 * 本共享注册表，使 {@link checkTemplates} 能在适配层统一校验 skill 引用，
 * 两家 adapter 也复用同一份正文。
 *
 * 表已被深冻结；消费方如需修改，先展开拷贝（{ ...tpl }）。
 */
export const BUILTIN_SKILLS: Record<string, AgentTemplate> = {
  'git-workflow': t('Git branch/commit workflow skill',
    'Work on a dedicated branch per feature (e.g. feat/<short-name>). Commit in conventional-commit style (feat:, fix:, docs:, refactor:, test:, chore:). Before opening a PR, verify the checklist: tests pass, lint clean, docs updated, no leftover debug code.'),
}

/**
 * 内置 pipeline 模板表（四套，全部 targets 为 [claude-code, opencode]，gate 均 human）：
 *
 * - `feature-dev`：spec-kit 风格的门禁式功能流 specify→plan→tasks→implement→verify→review
 * - `bugfix`：reproduce→fix→verify→review
 * - `refactor`：analyze→plan→refactor→verify
 * - `role-pack`：BMAD 风格角色流 pm→architect→dev→qa→review
 *
 * 表已被深冻结（含每套 pipeline 的 targets/nodes/edges 数组与节点对象）；
 * 消费方如需修改，先拷贝（{ ...pipeline }、[...nodes]）再改。
 */
export const BUILTIN_PIPELINES: Record<string, Pipeline> = {
  'feature-dev': {
    apiVersion: 'caesarflow/v1', name: 'feature-dev', description: 'spec-kit style gated feature flow',
    targets: ['claude-code', 'opencode'],
    nodes: [
      { id: 'specify', type: 'agent', template: 'spec-writer' },
      { id: 'plan', type: 'agent', template: 'planner' },
      { id: 'tasks', type: 'agent', template: 'task-splitter' },
      { id: 'implement', type: 'agent', template: 'implementer' },
      { id: 'verify', type: 'agent', template: 'verifier' },
      { id: 'review', type: 'gate', mode: 'human' },
    ],
    edges: [['specify', 'plan'], ['plan', 'tasks'], ['tasks', 'implement'], ['implement', 'verify'], ['verify', 'review']],
  },
  'bugfix': {
    apiVersion: 'caesarflow/v1', name: 'bugfix', description: 'reproduce → fix → verify gate',
    targets: ['claude-code', 'opencode'],
    nodes: [
      { id: 'reproduce', type: 'agent', template: 'bug-reproducer' },
      { id: 'fix', type: 'agent', template: 'fixer' },
      { id: 'verify', type: 'agent', template: 'verifier' },
      { id: 'review', type: 'gate', mode: 'human' },
    ],
    edges: [['reproduce', 'fix'], ['fix', 'verify'], ['verify', 'review']],
  },
  'refactor': {
    apiVersion: 'caesarflow/v1', name: 'refactor', description: 'analyze → plan → refactor → verify',
    targets: ['claude-code', 'opencode'],
    nodes: [
      { id: 'analyze', type: 'agent', template: 'analyzer' },
      { id: 'plan', type: 'agent', template: 'planner' },
      { id: 'refactor', type: 'agent', template: 'refactorer' },
      { id: 'verify', type: 'agent', template: 'verifier' },
    ],
    edges: [['analyze', 'plan'], ['plan', 'refactor'], ['refactor', 'verify']],
  },
  'role-pack': {
    apiVersion: 'caesarflow/v1', name: 'role-pack', description: 'BMAD style role flow',
    targets: ['claude-code', 'opencode'],
    nodes: [
      { id: 'pm', type: 'agent', template: 'pm' },
      { id: 'architect', type: 'agent', template: 'architect' },
      { id: 'dev', type: 'agent', template: 'implementer' },
      { id: 'qa', type: 'agent', template: 'qa' },
      { id: 'review', type: 'gate', mode: 'human' },
    ],
    edges: [['pm', 'architect'], ['architect', 'dev'], ['dev', 'qa'], ['qa', 'review']],
  },
}

// —— 运行期硬化：内置表对外只读 ——————————————————————————————————————
// 模块初始化时深冻结全部导出表：表本身、每套 pipeline 的 targets/nodes/edges
// 数组、节点对象、边元组、模板对象。TS 类型标注保持不变（freeze 是运行期
// 行为）；消费方如需修改，必须先自行拷贝再改，防止误改污染共享常量。
for (const tpl of Object.values(BUILTIN_AGENT_TEMPLATES)) Object.freeze(tpl)
Object.freeze(BUILTIN_AGENT_TEMPLATES)
for (const s of Object.values(BUILTIN_SKILLS)) Object.freeze(s)
Object.freeze(BUILTIN_SKILLS)
for (const p of Object.values(BUILTIN_PIPELINES)) {
  for (const n of p.nodes) Object.freeze(n)
  Object.freeze(p.nodes)
  for (const e of p.edges) Object.freeze(e)
  Object.freeze(p.edges)
  Object.freeze(p.targets)
  Object.freeze(p)
}
Object.freeze(BUILTIN_PIPELINES)

/** 模板解析结果：来源为内置表（builtin）、项目本地技能目录（local）或用户项目已部署/手写目录（project）。 */
export type TemplateSource = { source: 'builtin' | 'local' | 'project' }

/**
 * 解析 agent 模板名：内置表优先，其次用户项目的 agent 目录
 * （`.claude/agents/<name>.md` 或 `.opencode/agent/<name>.md`）。
 * 两处都没有时返回 undefined——调用方（checkTemplates / compile）据此
 * 分别走"阻塞报错"与"生成委托说明"两条路径。
 */
export function resolveAgentTemplate(name: string, projectRoot: string): TemplateSource | undefined {
  if (name in BUILTIN_AGENT_TEMPLATES) return { source: 'builtin' }
  for (const dir of ['.claude/agents', '.opencode/agent']) {
    if (existsSync(join(projectRoot, dir, `${name}.md`))) return { source: 'project' }
  }
  return undefined
}

/**
 * 解析 skill 模板名（存在性判定，正文解析走 skills.resolveSkillContent）：
 * 顺序 **本地 > 内置 > 项目已部署目录**——`skills/<name>/SKILL.md`（Plan 6
 * 项目本地技能，与 compile 的正文解析顺序一致）→ 内置表 → `.claude/skills` /
 * `.opencode/skills`（此前版本部署的产物，保留以兼容"引用用户手动放置的
 * skill"的既有用法）。
 * 目录布局与 agent 不同（skill 是"目录 + SKILL.md"，agent 是单个 .md 文件），
 * 故与 {@link resolveAgentTemplate} 分拆而非复用。
 */
export function resolveSkillTemplate(name: string, projectRoot: string): TemplateSource | undefined {
  if (existsSync(join(projectRoot, LOCAL_SKILLS_DIR, name, 'SKILL.md'))) return { source: 'local' }
  if (name in BUILTIN_SKILLS) return { source: 'builtin' }
  for (const dir of ['.claude/skills', '.opencode/skills']) {
    if (existsSync(join(projectRoot, dir, name, 'SKILL.md'))) return { source: 'project' }
  }
  return undefined
}

/** 一条模板引用问题：哪个节点（node id）引用了哪个解析不到的模板（template 名）。 */
export type TemplateIssue = { node: string; template: string }

/**
 * 模板引用存在性校验（spec §3 规则，在 adapter 层实现）：遍历 pipeline 节点，
 * 按节点类型分派解析——agent 节点走 {@link resolveAgentTemplate}，
 * skill 节点走 {@link resolveSkillTemplate}；凡引用的 template 解析不到的，
 * 收集为 {@link TemplateIssue}。deploy 前调用，非空即阻塞。
 */
export function checkTemplates(projectRoot: string, pipeline: Pipeline): TemplateIssue[] {
  const issues: TemplateIssue[] = []
  for (const n of [...pipeline.nodes, ...(pipeline.groups ?? []).flatMap(group => group.nodes)]) {
    const resolve = n.type === 'agent' ? resolveAgentTemplate
      : n.type === 'skill' ? resolveSkillTemplate
      : undefined
    if (n.template && resolve && !resolve(n.template, projectRoot)) {
      issues.push({ node: n.id, template: n.template })
    }
  }
  return issues
}

// ———— Plan 6：项目本地技能（skills/<name>/SKILL.md）的解析与内容读取 ————

/** 本地技能目录约定（相对项目根）：`<root>/skills/<name>/SKILL.md`。 */
export const LOCAL_SKILLS_DIR = 'skills'

/** 首行回退 description 的截断上限：description 只进 frontmatter/卡片摘要，不进正文。 */
export const DESCRIPTION_MAX = 100

/** skill 文件在产物侧的路径约定（与两家 adapter 的 skillFile 编译产物一致）。 */
export function skillArtifactPath(target: Target, name: string): string {
  return target === 'claude-code' ? `.claude/skills/${name}/SKILL.md` : `.opencode/skills/${name}/SKILL.md`
}

export type ParsedSkill = {
  /** 正文（frontmatter 之后的全部内容，trim 后） */
  body: string
  /** 展示用描述（frontmatter / 首行回退 / 名字兜底） */
  description: string
}

/**
 * 解析本地 SKILL.md 文本。容错优先：frontmatter 缺失/残缺都按纯正文兜底，
 * 绝不抛错——本地技能是用户手写文件，解析失败不该炸掉 deploy 链路。
 * frontmatter 解析刻意不用 yaml 库：只取 name/description 两个简单标量，
 * `key: value` 逐行拆分 + 去引号足够，且避免为用户手写文件引入整份 yaml
 * 解析器的报错面（任何残缺都以"没有 frontmatter"处理）。
 * description 回退链：frontmatter description → 正文首个非空行（剥掉 markdown
 * 标题 `#` 前缀，截断到 {@link DESCRIPTION_MAX}）→ 调用方给定的名字兜底。
 */
export function parseSkillMarkdown(text: string, fallbackName: string): ParsedSkill {
  const trimmed = text.trim()
  let rest = trimmed
  let description: string | undefined
  const lines = trimmed.split('\n')
  if (lines[0]?.trim() === '---') {
    const close = lines.slice(1).findIndex(l => l.trim() === '---')
    if (close !== -1) {
      const fmLines = lines.slice(1, close + 1)
      for (let i = 0; i < fmLines.length; i++) {
        const line = fmLines[i] ?? ''
        const idx = line.indexOf(':')
        if (idx === -1) continue
        const key = line.slice(0, idx).trim()
        const value = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
        if (key !== 'description' || value.length === 0) continue
        if (/^[>|][+-]?$/.test(value)) {
          // YAML 多行块标量（> 折叠 / | 保留）：收集后续缩进行拼成一段——
          // GitHub 生态技能普遍用块标量写长 description，单行解析会把
          // 标记本身当值
          const chunks: string[] = []
          let j = i + 1
          for (; j < fmLines.length; j++) {
            const next = fmLines[j] ?? ''
            if (next.trim() === '') {
              chunks.push('')
              continue
            }
            if (/^[ \t]/.test(next)) {
              chunks.push(next.trim())
              continue
            }
            break
          }
          description = chunks.join(' ').replace(/\s+/g, ' ').trim()
          i = j - 1
        } else {
          description = value
        }
        // name 字段刻意忽略：frontmatter 的 name 可能与目录名漂移，产物一律
        // 以目录名（唯一事实来源）为准，防止同名技能两套名字
      }
      rest = lines.slice(close + 2).join('\n')
    }
    // 闭合缺失 → frontmatter 不成立，整份文本按正文处理（rest 保持 trimmed）
  }
  const body = rest.trim()
  const firstLine = body.split('\n').find(l => l.trim().length > 0)
  const derived = firstLine?.replace(/^#+\s*/, '').trim()
  const capped = derived !== undefined && derived.length > DESCRIPTION_MAX ? derived.slice(0, DESCRIPTION_MAX) : derived
  return { body, description: description ?? (capped && capped.length > 0 ? capped : fallbackName) }
}

export type ResolvedSkill = ParsedSkill & {
  /** 来源：本地目录命中（local）或内置表回退（builtin） */
  source: 'local' | 'builtin'
}

/**
 * 统一的 skill 内容解析（compile 的 skill 正文、deploySkills 共用）：
 * 本地 `<root>/skills/<name>/SKILL.md` 优先，内置表回退；两处皆无返回
 * undefined。本地与内置同名 → 本地覆盖内置（Plan 6 锁定决策，与
 * {@link resolveSkillTemplate} 的存在性顺序一致）。
 */
export function resolveSkillContent(name: string, projectRoot: string): ResolvedSkill | undefined {
  const localPath = join(projectRoot, LOCAL_SKILLS_DIR, name, 'SKILL.md')
  if (existsSync(localPath)) {
    const parsed = parseSkillMarkdown(readFileSync(localPath, 'utf8'), name)
    return { ...parsed, source: 'local' }
  }
  const builtin = BUILTIN_SKILLS[name]
  if (builtin) return { body: builtin.prompt, description: builtin.description, source: 'builtin' }
  return undefined
}

/**
 * 列出全部本地技能名（目录名即技能名）。跳过两类目录：无 SKILL.md 的散目录、
 * 名字不安全的目录（{@link assertSafeSegment}）——本地 skills/ 是用户手写区，
 * 杂散条目跳过而非报错，deploy 链路不被无关目录炸掉。
 * 返回按名字排序（deploy 产物顺序确定性）。
 */
export function listLocalSkills(projectRoot: string): string[] {
  const dir = join(projectRoot, LOCAL_SKILLS_DIR)
  if (!existsSync(dir)) return []
  const names = readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .filter(name => {
      try {
        assertSafeSegment(name, 'local skill name')
      } catch {
        return false
      }
      return existsSync(join(dir, name, 'SKILL.md'))
    })
  return names.sort()
}
