# Plan 2 — Adapters 包实施计划（claude-code / opencode 编译器 + 部署 + 模板）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 @tyrese_guo_peng/recastflow-adapters —— 两个 CliAdapter（claude-code / opencode）把 caesarflow/v1 pipeline 编译为原生配置文件（agents/skills/入口 command/hooks），core 增加 diff/deploy/backup/rollback 与 topoOrder，adapters 增加 4 套内置 pipeline 模板与模板存在性校验，cli 增加 deploy/rollback 命令。

**Architecture:** compile 是纯函数（Pipeline → CompiledFile[] 相对路径集合），golden 快照钉住产物防格式漂移；diff/deploy/backup/rollback 是**与 target 无关的通用逻辑，放 core/deploy.ts**（对 spec §2 的偏差：spec 把 diff/deploy 列入 adapter 契约，但两家的 diff/deploy 行为完全相同，DRY 起见下沉 core——本计划已记录此偏差）；hooks 事件发射器本体（`recastflow hook`）在 Plan 3 实现，本计划生成引用它的 settings.json。模板存在性校验（spec §3 遗留项）在 adapters 层实现：compile 始终生成 agent 文件（builtin 模板取内容、项目模板生成委托说明），checkTemplates(projectRoot, pipeline) 在 deploy 前阻塞校验。

**Tech Stack:** TypeScript strict / ESM + NodeNext（相对导入带 `.js`）/ zod v3（已定）/ vitest 2.1（`toMatchSnapshot()` golden）/ commander + @clack/prompts（deploy 交互确认）/ node:fs 同步 API（deploy 小文件量，同步足够）

**前置事实（来自 Plan 1 实测，实施者必须知道）：**
- 根 `pnpm test` = `pnpm -r build && vitest run`；`packages/core/dist` 被 cli e2e 依赖，build 门禁已就位
- core barrel `packages/core/src/index.ts` 用 `export *`，新增模块 deploy.ts 要加一行
- 现有导出：`pipelineSchema/validateGraph/loadPipeline/emptyRun/applyEvent/parseSessionFile/CLI_IDS/TARGETS/CompileError` 等（全部从 `@tyrese_guo_peng/recastflow-core` barrel 可用）
- `CliAdapter` 契约目前只有 `detect(projectRoot): Promise<DetectResult>` + `compile(pipeline): CompiledFile[]`；`DetectResult { target, installed, details }`；`CompiledFile { path, content }`（path 相对用户项目根）
- core 的 `validate.ts` 已有三色 DFS `findCycle`；本计划加 `topoOrder`（复用同一 DFS 骨架）
- 测试基线：43 通过（core 40 + cli e2e 3），每任务结束必须全绿

---

### Task 1: hooks spike —— 验证两家事件通道（研究任务，非 TDD）

**Files:**
- Create: `docs/superpowers/spikes/2026-11-18-hooks-spike.md`

- [ ] **Step 1: 环境探测** — `which claude opencode; ls ~/.claude ~/.config/opencode 2>/dev/null`。记录哪些真实存在。

- [ ] **Step 2: claude-code 实测（若 claude 存在）** — 建 `/var/folders/.../opencode` 下的临时项目，写入 `.claude/settings.json`：
```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "Task", "hooks": [{ "type": "command", "command": "node $CLAUDE_PROJECT_DIR/.claude/spike-pretooluse.mjs" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node $CLAUDE_PROJECT_DIR/.claude/spike-stop.mjs" }] }]
  }
}
```
脚本内容：读 stdin 全量写入 `.claude/spike-<name>-stdin.json`。然后 `claude -p "use the general-purpose subagent to say hi"`。检查捕获的 stdin JSON 是否含 `session_id`、`tool_name:"Task"`、`tool_input.subagent_type`。若无法实测，改为 webfetch 官方 hooks 文档并标注"文档级验证"。

- [ ] **Step 3: opencode 调研** — webfetch opencode 插件文档（https://opencode.ai/docs/plugins/ ），确认 `tool.execute.before/after` 钩子签名与可获取的字段（session id / tool name / call args）。标注置信度。

- [ ] **Step 4: 结论落盘** — 写 `docs/superpowers/spikes/2026-11-18-hooks-spike.md`：① 两家通道各自实测/文档级验证结论 + 证据；② **决策块**：claude-code hooks 通道 go/no-go；opencode 通道 go（插件直写 JSONL）/fallback（转录解析 only）。后续 Task 5/6 的 hooks 产物以本决策为准。

- [ ] **Step 5: Commit** — `git add docs/superpowers/spikes && git commit -m "docs(spike): hooks event channel verification for both targets"`

---

### Task 2: core —— topoOrder + deploy.ts（diff/deploy/backup/rollback）

**Files:**
- Modify: `packages/core/src/validate.ts`（追加 topoOrder）
- Create: `packages/core/src/deploy.ts`
- Modify: `packages/core/src/index.ts`（barrel 加 `export * from './deploy.js'`）
- Test: `packages/core/test/deploy.test.ts`

- [ ] **Step 1: topoOrder 失败测试** — 追加到 `packages/core/test/validate.test.ts`：
```ts
import { topoOrder } from '../src/validate.js'

describe('topoOrder', () => {
  it('returns nodes in dependency order (upstream first)', () => {
    const p = {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [ { id: 'c', type: 'agent', template: 'x' }, { id: 'a', type: 'agent', template: 'x' }, { id: 'b', type: 'gate', mode: 'auto' } ],
      edges: [['a', 'b'], ['b', 'c']],
    } as const
    expect(topoOrder(p)).toEqual(['a', 'b', 'c'])
  })
})
```
Run: `pnpm --filter @tyrese_guo_peng/recastflow-core test` — FAIL（topoOrder 未定义）。

- [ ] **Step 2: 实现 topoOrder** — 追加到 `packages/core/src/validate.ts`（复用 pipeline 的邻接表，Kahn 算法，入度 0 先出队，保持插入顺序稳定）：
```ts
export function topoOrder(pipeline: Pipeline): string[] {
  const indeg = new Map<string, number>()
  for (const n of pipeline.nodes) indeg.set(n.id, 0)
  for (const [from, to] of pipeline.edges) indeg.set(to, (indeg.get(to) ?? 0) + 1)
  const queue = pipeline.nodes.filter(n => (indeg.get(n.id) ?? 0) === 0).map(n => n.id)
  const order: string[] = []
  while (queue.length > 0) {
    const id = queue.shift() as string
    order.push(id)
    for (const [from, to] of pipeline.edges) {
      if (from !== id) continue
      const d = (indeg.get(to) ?? 1) - 1
      indeg.set(to, d)
      if (d === 0) queue.push(to)
    }
  }
  return order
}
```
Run — PASS。

- [ ] **Step 3: deploy 失败测试** — 新建 `packages/core/test/deploy.test.ts`（tmpdir 里造项目根；覆盖 create/modify/unchanged 三态、备份、回滚、空回滚）：
```ts
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deployFiles, diffCompiled, rollbackLast } from '../src/deploy.js'
import type { CompiledFile } from '../src/adapter.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-deploy-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const files = (c: string): CompiledFile[] => [{ path: '.claude/agents/a.md', content: c }]

describe('diffCompiled', () => {
  it('create when missing, modify when different, unchanged when same', () => {
    expect(diffCompiled(root, files('v1'))[0]).toMatchObject({ status: 'create', before: null })
    writeFileSync(join(root, '.claude/agents/a.md'), 'v0')
    expect(diffCompiled(root, files('v1'))[0]).toMatchObject({ status: 'modify', before: 'v0' })
    expect(diffCompiled(root, files('v0'))[0]).toMatchObject({ status: 'unchanged' })
  })
})

describe('deployFiles', () => {
  it('writes files and backs up only pre-existing ones', () => {
    writeFileSync(join(root, '.claude/agents/a.md'), 'v0')
    writeFileSync(join(root, '.claude/agents/b.md'), 'v0')
    const r = deployFiles(root, files('v1'))
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v1')
    expect(r.backupDir).toBeTruthy()
    expect(readFileSync(join(r.backupDir as string, '.claude/agents/a.md'), 'utf8')).toBe('v0')
    expect(existsSync(join(r.backupDir as string, '.claude/agents/b.md'))).toBe(false)
  })
  it('backupDir is null on first deploy', () => {
    expect(deployFiles(root, files('v1')).backupDir).toBeNull()
  })
})

describe('rollbackLast', () => {
  it('restores the last backup and removes it', () => {
    writeFileSync(join(root, '.claude/agents/a.md'), 'v0')
    deployFiles(root, files('v1'))
    expect(rollbackLast(root)).toEqual(['.claude/agents/a.md'])
    expect(readFileSync(join(root, '.claude/agents/a.md'), 'utf8')).toBe('v0')
    expect(existsSync(join(root, '.caesarflow/backup'))).toBe(false)
  })
  it('returns [] when no backup exists', () => {
    expect(rollbackLast(root)).toEqual([])
  })
})
```
Run: FAIL（deploy.ts 不存在）。

- [ ] **Step 4: 实现 deploy.ts** — `packages/core/src/deploy.ts`：
```ts
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CompiledFile } from './adapter.js'

export type FileDiff = {
  path: string
  status: 'create' | 'modify' | 'unchanged'
  before: string | null
  after: string
}

export function diffCompiled(projectRoot: string, compiled: CompiledFile[]): FileDiff[] {
  return compiled.map(f => {
    const abs = join(projectRoot, f.path)
    const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    const status = before === null ? 'create' : before === f.content ? 'unchanged' : 'modify'
    return { path: f.path, status, before, after: f.content }
  })
}

export type DeployResult = { backupDir: string | null; written: string[] }

export function deployFiles(projectRoot: string, compiled: CompiledFile[]): DeployResult {
  const existing = compiled.filter(f => existsSync(join(projectRoot, f.path)))
  let backupDir: string | null = null
  if (existing.length > 0) {
    backupDir = join(projectRoot, '.caesarflow/backup', new Date().toISOString().replace(/[:.]/g, '-'))
    for (const f of existing) {
      const dst = join(backupDir, f.path)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(join(projectRoot, f.path), dst)
    }
  }
  for (const f of compiled) {
    const abs = join(projectRoot, f.path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, f.content)
  }
  return { backupDir, written: compiled.map(f => f.path) }
}

function restoreRecursive(src: string, dstRoot: string, restored: string[], rel = ''): void {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) restoreRecursive(s, dstRoot, restored, relPath)
    else {
      const d = join(dstRoot, relPath)
      mkdirSync(dirname(d), { recursive: true })
      copyFileSync(s, d)
      restored.push(relPath)
    }
  }
}

export function rollbackLast(projectRoot: string): string[] {
  const root = join(projectRoot, '.caesarflow/backup')
  if (!existsSync(root)) return []
  const dirs = readdirSync(root).sort()
  const last = dirs.at(-1)
  if (last === undefined) return []
  const restored: string[] = []
  restoreRecursive(join(root, last), projectRoot, restored)
  rmSync(join(root, last), { recursive: true })
  return restored
}
```

- [ ] **Step 5: barrel** — `packages/core/src/index.ts` 加 `export * from './deploy.js'`。

- [ ] **Step 6: 全绿 + Commit** — `pnpm --filter @tyrese_guo_peng/recastflow-core test`（44 通过）+ tsc clean；`git add packages/core && git commit -m "feat(core): topoOrder + generic deploy with backup/rollback"`

---

### Task 3: adapters —— 内置模板表 + checkTemplates

**Files:**
- Create: `packages/adapters/src/templates.ts`
- Modify: `packages/adapters/package.json`（deps 加 `"@tyrese_guo_peng/recastflow-core": "workspace:*"`；删除 `src/index.ts` 占位符）
- Test: `packages/adapters/test/templates.test.ts`

- [ ] **Step 1: 失败测试** — `packages/adapters/test/templates.test.ts`：
```ts
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BUILTIN_AGENT_TEMPLATES, BUILTIN_PIPELINES, checkTemplates, resolveAgentTemplate } from '../src/templates.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cf-tpl-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('builtin tables', () => {
  it('has the four pipeline templates with valid shape', () => {
    for (const name of ['feature-dev', 'bugfix', 'refactor', 'role-pack']) {
      expect(BUILTIN_PIPELINES[name], name).toBeDefined()
    }
  })
  it('every builtin pipeline references only known agent templates', () => {
    for (const p of Object.values(BUILTIN_PIPELINES)) {
      const known = new Set(Object.keys(BUILTIN_AGENT_TEMPLATES))
      for (const n of p.nodes) {
        if (n.template) expect(known.has(n.template), `${p.name}/${n.id}`).toBe(true)
      }
    }
  })
})

describe('resolveAgentTemplate', () => {
  it('builtin first', () => {
    expect(resolveAgentTemplate('spec-writer', root)?.source).toBe('builtin')
  })
  it('project agent dir second', () => {
    mkdirSync(join(root, '.claude/agents'), { recursive: true })
    writeFileSync(join(root, '.claude/agents/custom-x.md'), '---\n---\n')
    expect(resolveAgentTemplate('custom-x', root)?.source).toBe('project')
  })
  it('undefined when nowhere', () => {
    expect(resolveAgentTemplate('nope', root)).toBeUndefined()
  })
})

describe('checkTemplates', () => {
  it('reports missing template refs as issues', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'ghost' }, { id: 'b', type: 'agent', template: 'spec-writer' }],
      edges: [],
    })
    expect(issues).toEqual([{ node: 'a', template: 'ghost' }])
  })
  it('passes when all templates resolvable', () => {
    const issues = checkTemplates(root, {
      apiVersion: 'caesarflow/v1', name: 't', targets: ['claude-code'],
      nodes: [{ id: 'a', type: 'agent', template: 'spec-writer' }], edges: [],
    })
    expect(issues).toEqual([])
  })
})
```
Run: `pnpm --filter @tyrese_guo_peng/recastflow-adapters test` — FAIL。注意 adapters 还没有依赖 core：`pnpm --filter @tyrese_guo_peng/recastflow-adapters add @tyrese_guo_peng/recastflow-core@workspace:*` 先行。

- [ ] **Step 2: 实现 templates.ts** — 12 个 agent 模板（四套 pipeline 用到的全部角色）+ 4 套 pipeline + 校验函数。prompt 保持精炼（生成产物为英文，面向 LLM）：
```ts
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type AgentTemplate = { description: string; prompt: string }

const t = (description: string, prompt: string) => ({ description, prompt })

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

export type TemplateSource = { source: 'builtin' | 'project' }

export function resolveAgentTemplate(name: string, projectRoot: string): TemplateSource | undefined {
  if (name in BUILTIN_AGENT_TEMPLATES) return { source: 'builtin' }
  for (const dir of ['.claude/agents', '.opencode/agent']) {
    if (existsSync(join(projectRoot, dir, `${name}.md`))) return { source: 'project' }
  }
  return undefined
}

export type TemplateIssue = { node: string; template: string }

export function checkTemplates(projectRoot: string, pipeline: Pipeline): TemplateIssue[] {
  const issues: TemplateIssue[] = []
  for (const n of pipeline.nodes) {
    if ((n.type === 'agent' || n.type === 'skill') && n.template && !resolveAgentTemplate(n.template, projectRoot)) {
      issues.push({ node: n.id, template: n.template })
    }
  }
  return issues
}
```
注意：BUILTIN_PIPELINES 的节点对象需满足 Pipeline 类型——若有类型摩擦（readonly/const 断言），以 `satisfies Pipeline` 收敛而非 `as`。

- [ ] **Step 3: 清理占位符** — 删除 `packages/adapters/src/index.ts`（`export {}` 占位）。

- [ ] **Step 4: 全绿 + Commit** — `pnpm --filter @tyrese_guo_peng/recastflow-adapters test`（7 通过）+ `pnpm test`（51 通过）；`git add -A && git commit -m "feat(adapters): builtin template tables + template existence check"`

---

### Task 4: adapters —— 共享编译工具（prompt/frontmatter/入口命令）

**Files:**
- Create: `packages/adapters/src/shared.ts`
- Test: `packages/adapters/test/shared.test.ts`

- [ ] **Step 1: 失败测试** — `packages/adapters/test/shared.test.ts`：
```ts
import { describe, expect, it } from 'vitest'
import { artifactPath, renderFrontmatter, flowSection, entryCommand } from '../src/shared.js'
import type { Pipeline } from '@tyrese_guo_peng/recastflow-core'

const p: Pipeline = {
  apiVersion: 'caesarflow/v1', name: 'demo', targets: ['claude-code'],
  nodes: [
    { id: 'a', type: 'agent', template: 'spec-writer' },
    { id: 'g', type: 'gate', mode: 'human' },
    { id: 'c', type: 'command', command: 'git commit' },
  ],
  edges: [['a', 'g'], ['g', 'c']],
}

describe('artifactPath', () => {
  it('docs/recastflow/<pipeline>/<node>.md', () => {
    expect(artifactPath('demo', 'a')).toBe('docs/recastflow/demo/a.md')
  })
})

describe('renderFrontmatter', () => {
  it('renders --- block, skips empty values', () => {
    const fm = renderFrontmatter({ name: 'a', tools: ['Read', 'Glob'], model: undefined, description: '' })
    expect(fm).toBe('---\nname: a\ntools:\n  - Read\n  - Glob\n---\n')
  })
})

describe('flowSection', () => {
  it('states upstream artifacts, own artifact, downstream handoff', () => {
    const s = flowSection(p, 'a')
    expect(s).toContain('docs/recastflow/demo/a.md')
    expect(s).toContain('No upstream node')
    expect(s).toContain('g')
  })
  it('gate flow mentions waiting for human approval', () => {
    expect(flowSection(p, 'g')).toMatch(/approval/i)
  })
})

describe('entryCommand', () => {
  it('lists ordered steps with gate and command notes', () => {
    const s = entryCommand(p)
    expect(s).toContain('a')
    expect(s).toContain('AskUserQuestion')
    expect(s).toContain('git commit')
    expect(s).toContain('docs/recastflow/demo')
  })
})
```
Run: FAIL。

- [ ] **Step 2: 实现 shared.ts**：
```ts
import type { Pipeline, PipelineNode } from '@tyrese_guo_peng/recastflow-core'
import { topoOrder } from '@tyrese_guo_peng/recastflow-core'

export const ARTIFACT_ROOT = 'docs/recastflow'

export function artifactPath(pipelineName: string, nodeId: string): string {
  return `${ARTIFACT_ROOT}/${pipelineName}/${nodeId}.md`
}

type FrontmatterValue = string | string[] | undefined
export function renderFrontmatter(fields: Record<string, FrontmatterValue>): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => Array.isArray(v) ? `${k}:\n${v.map(x => `  - ${x}`).join('\n')}` : `${k}: ${v}`)
  return `---\n${lines.join('\n')}\n---\n`
}

function upstream(p: Pipeline, id: string): string[] {
  return p.edges.filter(([, to]) => to === id).map(([from]) => from)
}
function downstream(p: Pipeline, id: string): string[] {
  return p.edges.filter(([from]) => from === id).map(([, to]) => to)
}

/** 节点流程段：上游产物在哪、你产出什么、完成后交给谁（spec §4 软约束文本）。 */
export function flowSection(p: Pipeline, node: PipelineNode): string {
  const ups = upstream(p, node.id)
  const downs = downstream(p, node.id)
  const parts: string[] = []
  parts.push(ups.length === 0
    ? `Upstream: No upstream node. Gather requirements from the user request.`
    : `Upstream: ${ups.join(', ')}. Read their artifacts under ${ARTIFACT_ROOT}/${p.name}/ before starting.`)
  parts.push(`Your artifact: write your result to ${artifactPath(p.name, node.id)}.`)
  if (node.type === 'gate') {
    parts.push(downs.length === 0
      ? 'Gate: summarize the completed work, then wait for human approval before ending.'
      : `Gate: summarize the completed work, then ask the user for approval (AskUserQuestion style) before handing off to ${downs.join(', ')}.`)
  } else if (downs.length === 0) {
    parts.push('Downstream: none. This is the final step.')
  } else {
    parts.push(`Downstream: ${downs.join(', ')}. After finishing, hand off there.`)
  }
  return parts.map(s => `- ${s}`).join('\n')
}

/** pipeline 入口 command 正文：执行顺序（topo）+ 各节点职责 + gate 审批提示 + 产物路径约定。 */
export function entryCommand(p: Pipeline): string {
  const order = topoOrder(p)
  const byId = new Map(p.nodes.map(n => [n.id, n]))
  const lines: string[] = [
    `# pipeline ${p.name}`,
    p.description ?? '',
    '',
    'Execute the following steps strictly in order. All artifacts go under',
    `${ARTIFACT_ROOT}/${p.name}/<node-id>.md. Read upstream artifacts before each step.`,
    '',
  ]
  for (const [i, id] of order.entries()) {
    const n = byId.get(id)
    if (!n) continue
    const label = n.type === 'gate' ? 'GATE (wait for human approval before continuing)'
      : n.type === 'command' ? `run command: ${n.command}`
      : `agent (${n.template ?? n.id}) — delegate via the subagent named "${id}"`
    lines.push(`${i + 1}. ${id}: ${label}`)
    if (n.type === 'gate') lines.push(`   Use an AskUserQuestion-style prompt; do NOT proceed without explicit approval.`)
  }
  lines.push('', 'At every gate, stop and wait for the user. Do not skip gates.')
  return lines.join('\n')
}
```
- [ ] **Step 3: 全绿 + Commit** — adapters 测试通过；`git add packages/adapters && git commit -m "feat(adapters): shared compile utilities (frontmatter, flow text, entry command)"`

---

### Task 5: adapters —— ClaudeCodeAdapter.compile + golden 快照

**Files:**
- Create: `packages/adapters/src/claude-code.ts`
- Test: `packages/adapters/test/claude-code.test.ts`（含 golden 快照）

- [ ] **Step 1: 失败测试 + 快照** — 产物断言要点（shape 测试不用具体内容断言，由快照钉住）；
  注意：Task 4 加固后 frontmatter 标量一律单引号包裹（如 `name: 'specify'`）：
```ts
import { describe, expect, it } from 'vitest'
import { claudeCodeAdapter } from '../src/claude-code.js'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import { readFileSync } from 'node:fs'

const yaml = readFileSync(new URL('../../../pipelines/example.cf.yaml', import.meta.url), 'utf8')
const loaded = loadPipeline(yaml)
if (!loaded.ok) throw new Error('example pipeline must be valid')
const pipeline = loaded.pipeline

describe('claudeCodeAdapter.compile', () => {
  const files = claudeCodeAdapter.compile(pipeline)
  const byPath = new Map(files.map(f => [f.path, f.content]))

  it('emits one agent file per agent node with frontmatter', () => {
    expect(byPath.get('.claude/agents/specify.md')).toMatch(/^---\nname: 'specify'\n/)
    expect(byPath.get('.claude/agents/plan.md')).toBeDefined()
    expect(byPath.get('.claude/agents/implement.md')).toBeDefined()
  })
  it('tools whitelist lands in frontmatter', () => {
    expect(byPath.get('.claude/agents/specify.md')).toContain("- 'Read'")
  })
  it('emits entry command pipeline-<name>.md', () => {
    expect(byPath.get('.claude/commands/pipeline-feature-dev.md')).toContain('human-review')
    expect(byPath.get('.claude/commands/pipeline-feature-dev.md')).toMatch(/AskUserQuestion/)
  })
  it('emits hook script + settings.json with PreToolUse(Task|Agent) + SubagentStart/SubagentStop', () => {
    expect(byPath.get('.claude/hooks/caesarflow-report.mjs')).toContain('session_id')
    expect(JSON.parse(byPath.get('.claude/settings.json') as string)).toMatchObject({
      hooks: { PreToolUse: [{ matcher: 'Task|Agent' }], SubagentStart: [{}], SubagentStop: [{}] },
    })
  })
  it('all paths relative, no traversal', () => {
    for (const f of files) {
      expect(f.path.startsWith('/')).toBe(false)
      expect(f.path.includes('..')).toBe(false)
    }
  })
  it('GOLDEN: full compile output is pinned', () => {
    expect(files).toMatchSnapshot()
  })
})
```
外加一个 skill/command/gate-auto 覆盖 pipeline（`packages/adapters/test/fixtures/mixed.cf.yaml`）：
```yaml
apiVersion: caesarflow/v1
name: mixed-demo
targets: [claude-code]
nodes:
  - id: prep
    type: command
    command: "git checkout -b feature"
  - id: flow
    type: skill
    template: git-workflow
  - id: auto
    type: gate
    mode: auto
edges:
  - [prep, flow]
  - [flow, auto]
```
对 mixed 也做 shape 断言 + 快照（skill 产物 `.claude/skills/git-workflow/SKILL.md`；builtin skill 表在 Task 5 一并加入：`BUILTIN_SKILLS: Record<string, { description, prompt }>`，至少含 `git-workflow`）。

- [ ] **Step 2: 实现 claude-code.ts** — 要点：
```ts
import type { CliAdapter, CompiledFile, DetectResult } from '@tyrese_guo_peng/recastflow-core'
import type { Pipeline, PipelineNode } from '@tyrese_guo_peng/recastflow-core'
import { BUILTIN_AGENT_TEMPLATES, BUILTIN_SKILLS } from './templates.js'
import { artifactPath, entryCommand, flowSection, renderFrontmatter } from './shared.js'

function agentFile(p: Pipeline, n: PipelineNode & { type: 'agent' }): CompiledFile {
  const builtin = n.template ? BUILTIN_AGENT_TEMPLATES[n.template] : undefined
  const body = builtin
    ? `${builtin.prompt}\n\n## Flow\n${flowSection(p, n)}`
    : `Delegate to the existing project agent named "${n.template}".\n\n## Flow\n${flowSection(p, n)}`
  const fm = renderFrontmatter({ name: n.id, description: builtin?.description ?? n.template, tools: n.tools, model: n.model })
  return { path: `.claude/agents/${n.id}.md`, content: `${fm}\n${body}\n` }
}

function skillFile(p: Pipeline, n: PipelineNode & { type: 'skill' }): CompiledFile {
  const builtin = n.template ? BUILTIN_SKILLS[n.template] : undefined
  const fm = renderFrontmatter({ name: n.id, description: builtin?.description ?? n.template })
  const body = builtin?.prompt ?? `Reference the project skill "${n.template}".`
  return { path: `.claude/skills/${n.template ?? n.id}/SKILL.md`, content: `${fm}\n${body}\n\n## Flow\n${flowSection(p, n)}\n` }
}

export const HOOK_SCRIPT = `#!/usr/bin/env node
// recastflow hook emitter — Plan 3 implements \`recastflow hook\` (reads the same stdin JSON).
// This standalone script appends raw events so Plan 2 can be tested without the CLI installed.
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

let raw = ''
process.stdin.on('data', (d) => { raw += d })
process.stdin.on('end', async () => {
  try {
    const input = JSON.parse(raw)
    const sessionId = input.session_id
    if (!sessionId) process.exit(0)
    const dir = join(process.cwd(), '.caesarflow/sessions')
    await mkdir(dir, { recursive: true })
    const event = input.hook_event_name === 'PreToolUse' && input.tool_name === 'Task'
      ? { ts: Date.now(), event: 'node_start', node: input.tool_input?.subagent_type }
      : { ts: Date.now(), event: 'node_done', node: null }
    await appendFile(join(dir, sessionId + '.jsonl'), JSON.stringify(event) + '\\n')
  } catch { process.exit(0) } // hooks must never break the CLI
})
`

export const claudeCodeAdapter: CliAdapter = {
  target: 'claude-code',
  async detect(projectRoot) {
    const installed = await import('node:fs').then(fs => fs.existsSync(`${projectRoot}/.claude`))
    return { target: 'claude-code', installed, details: installed ? '.claude config dir found' : 'no .claude dir in project' }
  },
  compile(pipeline) {
    const files: CompiledFile[] = []
    for (const n of pipeline.nodes) {
      if (n.type === 'agent') files.push(agentFile(pipeline, n))
      if (n.type === 'skill') files.push(skillFile(pipeline, n))
    }
    files.push({ path: `.claude/commands/pipeline-${pipeline.name}.md`, content: entryCommand(pipeline) })
    files.push({ path: '.claude/hooks/caesarflow-report.mjs', content: HOOK_SCRIPT })
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: 'Task|Agent', hooks: [{ type: 'command', command: 'node .claude/hooks/caesarflow-report.mjs' }] }],
        SubagentStart: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/caesarflow-report.mjs' }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/caesarflow-report.mjs' }] }],
      },
    }
    files.push({ path: '.claude/settings.json', content: JSON.stringify(settings, null, 2) + '\n' })
    return files
  },
}
```
实现时以 spike 决策（Task 1）校准 PreToolUse/Stop 的 matcher 结构；node_done 归属到具体节点的逻辑（从 session 文件尾部找最近 node_start）在 Plan 3 的 `recastflow hook` 里完善，本任务脚本注释说明该边界。

> **回同步注记（Plan 2 实际落地）**：settings 生成三通道 hooks——`PreToolUse(matcher: 'Task|Agent')` + `SubagentStart` + `SubagentStop`，command 均为 `node .claude/hooks/caesarflow-report.mjs`（上方草图的 Stop-only 写法已过时，以本注记与已回同步的片段为准）；脚本事件映射：SubagentStart→node_start、SubagentStop→node_done、PreToolUse(Task|Agent)→node_start 兜底（旧版 CLI 无 SubagentStop 时 node_done 不落盘，Plan 3 取代）。

- [ ] **Step 3: 快照落盘** — 首跑 `pnpm --filter @tyrese_guo_peng/recastflow-adapters test -- -u` 生成 `__snapshots__`，逐个文件人工过一遍内容再提交（禁止盲提交快照）。

- [ ] **Step 4: 全绿 + Commit** — `pnpm test` 全绿；`git add packages/adapters && git commit -m "feat(adapters): claude-code compiler with hooks + golden snapshots"`

---

### Task 6: adapters —— OpencodeAdapter.compile + golden 快照

**Files:**
- Create: `packages/adapters/src/opencode.ts`
- Test: `packages/adapters/test/opencode.test.ts`（+ `fixtures/mixed.cf.yaml` 复用）

**产物布局（spec §4）：** agent → `.opencode/agent/<id>.md`；skill → `.opencode/skills/<template>/SKILL.md`；入口 → `.opencode/commands/pipeline-<name>.md`（与 claude 同构，opencode 同样支持 markdown command）；hooks → `.opencode/plugins/caesarflow.ts`（本地 TS 插件）。

- [ ] **Step 1: 失败测试 + 快照** — 与 Task 5 同构：agent/frontmatter 断言、入口命令断言、插件文件存在且含 `tool.execute.before` 字样、路径安全性、`toMatchSnapshot()`（example + mixed 两棵树）。
- [ ] **Step 2: 实现 opencode.ts** — agent/skill 复用 shared（frontmatter 字段按 opencode 习惯：`description` + `mode: subagent`）；插件以 Task 1 spike 决策为准，框架：
```ts
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export const PLUGIN_SOURCE = `import type { Plugin } from '@opencode-ai/plugin'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

async function report(sessionId: string | undefined, event: string, node: string | null) {
  if (!sessionId) return
  const dir = join(process.cwd(), '.caesarflow/sessions')
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, sessionId + '.jsonl'), JSON.stringify({ ts: Date.now(), event, node }) + '\\n')
}

export const caesarflowPlugin: Plugin = async ({ project }) => ({
  'tool.execute.before': async (input, output) => {
    try {
      const node = output.args?.subagent_type ?? output.args?.command
      await report(input.sessionID, 'node_start', typeof node === 'string' ? node : null)
    } catch {}
  },
  'tool.execute.after': async (input) => {
    try { await report(input.sessionID, 'node_done', null) } catch {}
  },
})
`
```
以 spike 结论校准字段名（sessionID/args 的真实形状）；若 spike 判 fallback，则插件文件仍生成但内部注释声明"事件通道未验证，进度以转录兜底"，并且 UI 侧（Plan 4）依赖 observe。

> **回同步注记（Plan 2 实际落地）**：插件按 spawn 工具名双名容差过滤——opencode 1.19.0 为 `task`、v2 改名 `subagent`，`tool.execute.before/after` 钩子对两名俱收（`input.tool` 非这两名即静默跳过）。

- [ ] **Step 3: 快照落盘（同 Task 5 纪律）**
- [ ] **Step 4: 全绿 + Commit** — `git add packages/adapters && git commit -m "feat(adapters): opencode compiler with plugin + golden snapshots"`

---

### Task 7: adapters —— detect 实现 + barrel + 双家契约测试套件

**Files:**
- Create: `packages/adapters/src/index.ts`（barrel：`claudeCodeAdapter` / `opencodeAdapter` / `ADAPTERS: Record<Target, CliAdapter>` / templates + shared 导出）
- Test: `packages/adapters/test/contract.test.ts`

- [ ] **Step 1: detect 完整实现** — 两家 detect 逻辑（补充 Task 5/6 中只查项目目录的雏形）：
```ts
async function detectBinary(cmd: string): Promise<boolean> {
  try { await import('node:child_process').then(cp => cp.exec(`which ${cmd}`)); return true } catch { return false }
}
```
installed = 项目标记目录存在 **或** 二进制在 PATH；details 写明命中来源（`binary found` / `config dir found` / `not found`）。

- [ ] **Step 2: 契约套件** — `packages/adapters/test/contract.test.ts`，统一函数对 `Object.values(ADAPTERS)` 逐家跑（tmpdir 项目根）：
```ts
for (const adapter of Object.values(ADAPTERS)) {
  describe(`contract: ${adapter.target}`, () => {
    it('detect on empty project → not installed with details', async () => {
      const r = await adapter.detect(tmpRoot)
      expect(r.target).toBe(adapter.target)
      expect(r.installed).toBe(false)
      expect(r.details.length).toBeGreaterThan(0)
    })
    it('compile → all relative paths, entry command present, no traversal', () => {
      const files = adapter.compile(examplePipeline)
      expect(files.some(f => f.path.includes(`pipeline-${examplePipeline.name}`))).toBe(true)
      for (const f of files) { expect(f.path.startsWith('/')).toBe(false); expect(f.path.includes('..')).toBe(false) }
    })
    it('compile is deterministic (pure)', () => {
      expect(adapter.compile(examplePipeline)).toEqual(adapter.compile(examplePipeline))
    })
  })
}
```
- [ ] **Step 3: barrel + 全绿 + Commit** — adapters barrel 就位；`pnpm test` 全绿；`git add packages/adapters && git commit -m "feat(adapters): detect impl, ADAPTERS registry, shared contract suite"`

---

### Task 8: cli —— deploy / rollback 命令贯通（含 e2e）

**Files:**
- Modify: `packages/cli/src/index.ts`（新增两命令）
- Modify: `packages/cli/package.json`（deps 加 `"@clack/prompts": "^1.0.0"`、`"@tyrese_guo_peng/recastflow-adapters": "workspace:*"`）
- Test: `packages/cli/test/deploy.e2e.test.ts`

**deploy 语义：** `recastflow deploy <file> [--targets claude-code,opencode] [--yes]` → loadPipeline → validateGraph → checkTemplates（adapters）→ 对每个 target：compile → diffCompiled 打印逐文件 status（create/modify/unchanged + 修改行数）→ 无 `--yes` 时 @clack/prompts confirm（cancel 即中止）→ deployFiles → 打印 written + backupDir。targets 默认 pipeline.targets；不在 pipeline.targets 里的显式 target 报错退出 1。
**rollback 语义：** `recastflow rollback` → core rollbackLast → 打印恢复清单；无备份时提示退出 0。

- [ ] **Step 1: e2e 失败测试** — `packages/cli/test/deploy.e2e.test.ts`（沿用 Task 1 计划的 execFileSync + 本地 tsx 模式，cwd 指向 tmpdir 项目根）：
```ts
// 1) deploy example.cf.yaml --yes → exit 0；断言 <tmp>/.claude/agents/specify.md、.claude/commands/pipeline-feature-dev.md、.opencode/agent/specify.md 存在
// 2) 再次 deploy（改写 example 内容前先 modify 一个产物文件）→ backupDir 打印存在；rollback → 内容还原
// 3) deploy 带非法 --target foo → exit 1，stderr 含 "not in pipeline targets"
// 4) missing template：fixtures/ghost.cf.yaml（template: ghost）deploy → exit 1，stderr 含 "missing template"
```
fixtures：`packages/cli/test/fixtures/ghost.cf.yaml`（nodes: [{id: a, type: agent, template: ghost}]）。测试内 `node_modules/.bin/tsx` 解析与 Plan 1 相同（`resolve(here, '../node_modules/.bin/tsx')`）。

- [ ] **Step 2: 实现** — cli/src/index.ts 增加 `deploy`/`rollback` 子命令；交互 confirm 用 @clack/prompts 的 `confirm()`（`program.parseAsync()` 已是 async，直接 await）。diff 打印格式：
```
plan: claude-code — 4 create, 0 modify, 1 unchanged
  + .claude/agents/specify.md
  ~ .claude/settings.json (12 lines changed)
  = .claude/hooks/caesarflow-report.mjs
```
- [ ] **Step 3: 全绿 + Commit** — `pnpm test`（预计 +4 cli e2e）；`git add -A && git commit -m "feat(cli): deploy and rollback commands with diff preview and template gating"`

---

### Task 9: 收尾 —— README 更新 + 全仓绿

**Files:**
- Modify: `README.md`（deploy/rollback 用法、Plan 2 状态翻绿、core 描述去掉"无 IO"例外说明 deploy.ts）

- [ ] **Step 1: README** — 状态表 Plan 2 → ✅；新增 `## Deploy` 小节（deploy/rollback 命令示例 + diff 预览说明 + 备份位置 `.caesarflow/backup/`）；包结构表 core 描述补 "+ 通用 diff/deploy/backup/rollback"。
- [ ] **Step 2: 全仓门禁** — `pnpm test` 全绿；`pnpm build` 全绿；手工跑一次 `recastflow deploy pipelines/example.cf.yaml --yes` 到 /var/folders 临时目录并 `tree` 产物确认结构（结果贴进报告）。
- [ ] **Step 3: Commit** — `git commit -am "docs: plan 2 README updates"`

---

## Plan 2 验收清单（终审用）

- [ ] 两家 compile 的 golden 快照提交且经人工审阅
- [ ] `checkTemplates` 阻断 ghost 模板（e2e 证明）
- [ ] deploy 备份 + rollback 往返测试通过（core + cli e2e 双层）
- [ ] spike 文档存在且含 go/no-go 决策块
- [ ] 全仓 `pnpm test` / `pnpm build` 绿；提交历史按任务粒度可读

---

## 实现偏差记录（Plan 2 完成后补记）

- diff/deploy/backup/rollback 下沉 core/deploy.ts（spec §2 契约偏差，架构注记已记录）；CliAdapter 契约保持 detect+compile 不变
- BUILTIN_SKILLS 从 Task 5 的 claude-code.ts 移入 templates.ts 共享注册表
- hooks 按 spike 决策生成：PreToolUse(Task|Agent) + SubagentStart + SubagentStop（计划 Task 5 片段的 Stop-only 写法已过时，以下方回同步的片段为准）；opencode 插件 task|subagent 双名容差
- settings.json 全量替换（deploy diff 预览兜底，Plan 3 可加 JSON merge）
- detect 用 which() 探测二进制，POSIX-only（Windows 降级为目录探测）
- mode-aware gate 文本、单引号 frontmatter、delegate 按目标措辞（Task 4 加固）
- 真机 hook 验证遗留：claude -p 非交互挂起未解，synthetic-stdin 已证脚本逻辑；**Plan 3 必须含真机验证任务**（记录为 Plan 3 待办）
- **Plan 3 step 0 待办：从 packages/cli/src/index.ts:74-191 提取 deploy 编排（load→targets→checkTemplates→compile+diff→deploy）为可复用模块，server 端点复用同一语义**
