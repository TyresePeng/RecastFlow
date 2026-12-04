/**
 * @file /api/pipelines REST 集成测试：buildServer({ projectRoot }) +
 * fastify.inject()，不真实 listen。每个用例独立 tmpdir 项目根（beforeEach
 * 播种 example/other，afterEach 清理），fixtures 与 cli e2e 同源约定——
 * example.cf.yaml 原样拷自仓库根，保证与真实用户项目一致。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPipeline } from '@tyrese_guo_peng/recastflow-core'
import { buildServer } from '../src/server.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '../../../')

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cf-server-'))
  mkdirSync(join(root, 'pipelines'), { recursive: true })
  writeFileSync(join(root, 'pipelines/example.cf.yaml'), readFileSync(join(repoRoot, 'pipelines/example.cf.yaml'), 'utf8'))
  writeFileSync(join(root, 'pipelines/other.cf.yaml'), OTHER_YAML)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

// 合法最小 pipeline：单 gate 节点（单节点图豁免孤儿检测，warnings 为空）
const OTHER_YAML = [
  'apiVersion: caesarflow/v1',
  'name: other-demo',
  'targets: [claude-code]',
  'nodes:',
  '  - id: review',
  '    type: gate',
  '    mode: human',
].join('\n')

// PUT 的合法修改版：仍叫 feature-dev（URL 名对应 example.cf.yaml），内容可辨析地变了
const MODIFIED_YAML = [
  'apiVersion: caesarflow/v1',
  'name: feature-dev',
  'description: modified via api',
  'targets: [claude-code, opencode]',
  'nodes:',
  '  - id: specify',
  '    type: agent',
  '    template: spec-writer',
].join('\n')

// 两个互不相连的 agent 节点：loadPipeline 放行但带 2 条 ORPHAN_NODE warning
// （单节点图豁免孤儿检测，故必须两节点）——warnings 透传用例共用
const ORPHAN_YAML = [
  'apiVersion: caesarflow/v1',
  'name: orphan',
  'targets: [claude-code]',
  'nodes:',
  '  - id: a',
  '    type: agent',
  '    template: spec-writer',
  '  - id: b',
  '    type: agent',
  '    template: planner',
  'edges: []',
].join('\n')

// skill 模板含 '/'：checkTemplates 可解析（预创建项目侧 skill）但编译期
// assertSafeSegment 拒绝——deploy 必须以 500 { error } 收敛编译抛错、零落盘
const UNSAFE_SKILL_YAML = [
  'apiVersion: caesarflow/v1',
  'name: unsafe-skill',
  'targets: [claude-code]',
  'nodes:',
  '  - id: sk',
  '    type: skill',
  '    template: a/b',
].join('\n')

// 首次写入用：pipelines 目录尚不存在的全新项目根
const FOO_YAML = [
  'apiVersion: caesarflow/v1',
  'name: foo',
  'targets: [claude-code]',
  'nodes:',
  '  - id: review',
  '    type: gate',
  '    mode: human',
].join('\n')

// 图错 fixture：边指向未定义节点 → EDGE_UNKNOWN_NODE（error 级，loadPipeline ok:false）
const BROKEN_GRAPH_YAML = [
  'apiVersion: caesarflow/v1',
  'name: broken-graph',
  'targets: [claude-code]',
  'nodes:',
  '  - id: a',
  '    type: agent',
  '    template: spec-writer',
  'edges:',
  '  - [a, ghost-node]',
].join('\n')

// ghost 模板 fixture：DSL 形状/图全部合法，只有 template 引用解析不到——
// validate 端点不做 checkTemplates（deploy 闸门职责），故必须返回 ok:true
const GHOST_YAML = [
  'apiVersion: caesarflow/v1',
  'name: ghost-demo',
  'targets: [claude-code]',
  'nodes:',
  '  - id: spec',
  '    type: agent',
  '    template: no-such-template',
].join('\n')

// 播种辅助：往当前项目根的 pipelines/ 里写一个 fixture 文件
function seed(file: string, yaml: string): void {
  writeFileSync(join(root, 'pipelines', file), yaml)
}

const app = () => buildServer({ projectRoot: root })

describe('GET /api/pipelines', () => {
  it('lists seeded pipelines sorted by file with parsed names and validity', async () => {
    seed('broken.cf.yaml', 'hello') // 解析失败的文件：valid:false，name 兜底为文件名去后缀，无 nodes/targets
    const res = await app().inject({ method: 'GET', url: '/api/pipelines' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([
      { file: 'broken.cf.yaml', name: 'broken', valid: false },
      // description 由 DSL 透传（列表页搜索/卡片展示），缺省省键
      { file: 'example.cf.yaml', name: 'feature-dev', description: '标准特性开发流程（spec-kit 式阶段门禁）', valid: true, nodes: 4, targets: ['claude-code', 'opencode'] },
      { file: 'other.cf.yaml', name: 'other-demo', valid: true, nodes: 1, targets: ['claude-code'] },
    ])
  })

  it('ignores directory entries whose name ends with .cf.yaml (EISDIR)', async () => {
    mkdirSync(join(root, 'pipelines/dir.cf.yaml'))
    const res = await app().inject({ method: 'GET', url: '/api/pipelines' })
    expect(res.statusCode).toBe(200)
    expect(res.json().map((p: { file: string }) => p.file)).toEqual(['example.cf.yaml', 'other.cf.yaml'])
  })
})

describe('GET /api/pipelines/:name', () => {
  it('returns the exact yaml text and parsed pipeline name', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/pipelines/example' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.yaml).toBe(readFileSync(join(root, 'pipelines/example.cf.yaml'), 'utf8'))
    expect(body.name).toBe('feature-dev')
  })

  it('404s with an error body for unknown pipeline names', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/pipelines/nope' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBeDefined()
  })

  it('404s (not 500) when the pipelines directory itself is missing (ENOENT)', async () => {
    rmSync(join(root, 'pipelines'), { recursive: true, force: true })
    const res = await app().inject({ method: 'GET', url: '/api/pipelines/example' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBeDefined()
  })
})

describe('PUT /api/pipelines/:name', () => {
  it('writes valid yaml to disk; invalid yaml is rejected with 400 and disk untouched', async () => {
    const file = join(root, 'pipelines/example.cf.yaml')
    const app1 = app()

    const res = await app1.inject({ method: 'PUT', url: '/api/pipelines/example', payload: { yaml: MODIFIED_YAML } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    expect(readFileSync(file, 'utf8')).toBe(MODIFIED_YAML)

    // 非法 yaml（可解析但过不了 schema）→ 400，磁盘保持原样
    const bad = await app1.inject({ method: 'PUT', url: '/api/pipelines/example', payload: { yaml: 'hello' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBeDefined()
    expect(readFileSync(file, 'utf8')).toBe(MODIFIED_YAML)
  })

  it('creates the pipelines directory on first-ever write (ENOENT → mkdir recursive)', async () => {
    rmSync(join(root, 'pipelines'), { recursive: true, force: true })
    const res = await app().inject({ method: 'PUT', url: '/api/pipelines/foo', payload: { yaml: FOO_YAML } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    expect(readFileSync(join(root, 'pipelines/foo.cf.yaml'), 'utf8')).toBe(FOO_YAML)
  })
})

describe('POST /api/pipelines/:name/validate', () => {
  it('returns DSL-only verdict: 200 for ok and for graph errors; missing templates pass (no checkTemplates)', async () => {
    seed('broken-graph.cf.yaml', BROKEN_GRAPH_YAML)
    seed('ghost-demo.cf.yaml', GHOST_YAML)
    const app1 = app()

    const ok = await app1.inject({ method: 'POST', url: '/api/pipelines/example/validate' })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true, warnings: [] })

    // 图错也是"校验结论"而非请求错误 → 200 + ok:false（error 明细随行）
    const bad = await app1.inject({ method: 'POST', url: '/api/pipelines/broken-graph/validate' })
    expect(bad.statusCode).toBe(200)
    const body = bad.json()
    expect(body.ok).toBe(false)
    expect(body.error).toContain('EDGE_UNKNOWN_NODE')

    // DSL-only 铁证：ghost 模板 yaml 通过 validate（模板存在性属 deploy 闸门）
    const ghost = await app1.inject({ method: 'POST', url: '/api/pipelines/ghost-demo/validate' })
    expect(ghost.statusCode).toBe(200)
    expect(ghost.json().ok).toBe(true)
  })
})

describe('POST /api/pipelines/:name/validate — draft yaml body', () => {
  it('validates the draft yaml from the body instead of the on-disk file', async () => {
    const app1 = app()
    // 盘上 example 合法，但草稿（同名 body.name 不校验、只校验文本）图错 → 结论必须来自草稿
    const draft = BROKEN_GRAPH_YAML.replace('name: broken-graph', 'name: example')
    const bad = await app1.inject({ method: 'POST', url: '/api/pipelines/example/validate', payload: { yaml: draft } })
    expect(bad.statusCode).toBe(200)
    const body = bad.json()
    expect(body.ok).toBe(false)
    expect(body.error).toContain('EDGE_UNKNOWN_NODE')

    // 反向：盘上文件非法，草稿合法 → ok:true（读的是草稿，不是盘上文件）
    seed('broken-graph.cf.yaml', BROKEN_GRAPH_YAML)
    const ok = await app1.inject({ method: 'POST', url: '/api/pipelines/broken-graph/validate', payload: { yaml: OTHER_YAML } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true, warnings: [] })
  })

  it('returns ok:false (not 500) for a syntactically invalid yaml draft', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/pipelines/example/validate',
      payload: { yaml: 'foo: [unclosed' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(false)
    expect(res.json().error).toContain('YAML parse error')
  })

  it('400s when body.yaml is not a string', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/example/validate', payload: { yaml: 42 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('yaml must be a string')
  })

  it('empty string yaml falls back to the on-disk file (non-empty string required)', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/example/validate', payload: { yaml: '' } })
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
  })

  it('no body keeps the on-disk legacy behavior', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/example/validate' })
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
  })
})

describe('POST /api/pipelines/:name/diff', () => {
  it('returns per-target plans (files/diffs/counts, no write subset) and writes nothing to disk', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/example/diff', payload: {} })
    expect(res.statusCode).toBe(200)
    const { plans } = res.json()
    expect(plans.map((p) => p.target)).toEqual(['claude-code', 'opencode'])
    for (const p of plans) {
      expect(Object.keys(p).sort()).toEqual(['counts', 'diffs', 'files', 'target'])
      expect(p.files.length).toBeGreaterThan(0)
      expect(p.diffs).toHaveLength(p.files.length)
    }
    expect(existsSync(join(root, '.claude'))).toBe(false)
    expect(existsSync(join(root, '.opencode'))).toBe(false)
  })

  it('422s when requested targets are not a subset of pipeline targets', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/pipelines/example/diff',
      payload: { targets: ['not-a-target'] },
    })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toContain('not in pipeline targets')
  })

  it('passes loader warnings (ORPHAN_NODE) through in the response', async () => {
    seed('orphan.cf.yaml', ORPHAN_YAML)
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/orphan/diff', payload: {} })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.plans.map((p: { target: string }) => p.target)).toEqual(['claude-code'])
    expect(body.warnings).toHaveLength(2)
    expect(body.warnings.every((w: { code: string }) => w.code === 'ORPHAN_NODE')).toBe(true)
  })
})

describe('POST /api/pipelines/:name/deploy', () => {
  it('refuses to write after the pipeline changes between preview and confirmation', async () => {
    seed('draft.cf.yaml', `apiVersion: caesarflow/v1\nname: draft\ntargets: [claude-code]\nnodes: [{id: run, type: command, command: original}]\nedges: []\n`)
    const app1 = app()
    const preview = await app1.inject({ method: 'POST', url: '/api/pipelines/draft/diff' })
    expect(preview.statusCode).toBe(200)
    seed('draft.cf.yaml', `apiVersion: caesarflow/v1\nname: draft\ntargets: [claude-code]\nnodes: [{id: run, type: command, command: changed}]\nedges: []\n`)
    const deploy = await app1.inject({ method: 'POST', url: '/api/pipelines/draft/deploy', payload: { confirm: true, fingerprint: preview.json().fingerprint } })
    expect(deploy.statusCode).toBe(409)
    expect(existsSync(join(root, '.claude/commands/pipeline-draft.md'))).toBe(false)
  })

  it('rejects confirm:false with 400 before touching disk, writes artifacts with confirm:true, then reports unchanged', async () => {
    const app1 = app()

    const denied = await app1.inject({ method: 'POST', url: '/api/pipelines/example/deploy', payload: { confirm: false } })
    expect(denied.statusCode).toBe(400)
    expect(denied.json().error).toContain('confirm')
    expect(existsSync(join(root, '.claude'))).toBe(false)

    const preview = async () => (await app1.inject({ method: 'POST', url: '/api/pipelines/example/diff' })).json().fingerprint
    const deploy = (fingerprint?: string) => app1.inject({ method: 'POST', url: '/api/pipelines/example/deploy', payload: { confirm: true, fingerprint } })
    expect((await deploy()).statusCode).toBe(409)
    const fingerprint = await preview()
    const res = await deploy(fingerprint)
    expect(res.statusCode).toBe(200)
    const { results, warnings } = res.json()
    expect(results.map((r: { target: string }) => r.target)).toEqual(['claude-code', 'opencode'])
    for (const r of results) expect(r.written).toBeGreaterThan(0)
    expect(existsSync(join(root, '.claude/agents/specify.md'))).toBe(true)
    // example 无孤儿节点 → warnings 透传为空数组（与 cli deploy 语义一致）
    expect(warnings).toEqual([])

    // 二次部署：全部 unchanged → 空结果 + unchanged 标记，不再重复写盘
    expect((await deploy(fingerprint)).statusCode).toBe(409)
    const again = await deploy(await preview())
    expect(again.statusCode).toBe(200)
    expect(again.json()).toEqual({ results: [], unchanged: true, warnings: [] })
  })

  it('500s with the compile error message when compile throws (unsafe skill path)', async () => {
    seed('unsafe-skill.cf.yaml', UNSAFE_SKILL_YAML)
    // 预创建项目侧 skill 让 checkTemplates（模板闸门）通过——抛错点在编译期
    // assertSafeSegment，而非 missing-templates 422
    mkdirSync(join(root, '.claude/skills/a/b'), { recursive: true })
    writeFileSync(join(root, '.claude/skills/a/b/SKILL.md'), '# project skill')
    const res = await app().inject({ method: 'POST', url: '/api/pipelines/unsafe-skill/deploy', payload: { confirm: true } })
    expect(res.statusCode).toBe(500)
    expect(res.json().error).toMatch(/not a safe/)
    // 编译抛错发生在 planDeploy（只读）阶段 → 零落盘
    expect(existsSync(join(root, '.claude/agents'))).toBe(false)
  })
})

describe('pipeline name guards', () => {
  it('blocks path traversal and names that do not match ID_PATTERN', async () => {
    const app1 = app()
    // ../ 穿越经 URL 编码投递：必须被 ID_PATTERN 拦截（400/404 均可），绝不读 pipelines 之外
    const trav = await app1.inject({ method: 'GET', url: '/api/pipelines/..%2F..%2Fetc' })
    expect([400, 404]).toContain(trav.statusCode)

    const badPut = await app1.inject({
      method: 'PUT',
      url: '/api/pipelines/Feature_Dev',
      payload: { yaml: 'hello' },
    })
    expect(badPut.statusCode).toBe(400)
    expect(badPut.json().error).toContain('invalid pipeline name')
  })
})

describe('GET /api/templates', () => {
  it('returns builtin pipelines/agents/skills as JSON-safe { name, description? } DTOs', async () => {
    const res = await app().inject({ method: 'GET', url: '/api/templates' })
    expect(res.statusCode).toBe(200)
    const body = res.json()

    // 三表齐全：4 套内置 pipeline、≥13 个 agent 角色、≥1 个 skill
    expect(body.pipelines.map((p: { name: string }) => p.name).sort()).toEqual([
      'bugfix',
      'feature-dev',
      'refactor',
      'role-pack',
    ])
    expect(body.agents.length).toBeGreaterThanOrEqual(13)
    expect(body.skills.map((s: { name: string }) => s.name)).toContain('git-workflow')

    // JSON 可序列化（无冻结对象残留 / undefined 键 / 循环引用）+ 条目形状收敛
    expect(JSON.parse(JSON.stringify(body))).toEqual(body)
    for (const t of [...body.pipelines, ...body.agents, ...body.skills]) {
      expect(Object.keys(t).every((k) => k === 'name' || k === 'description')).toBe(true)
      expect(typeof t.name).toBe('string')
      if ('description' in t) expect(typeof t.description).toBe('string')
    }
  })
})

describe('POST /api/pipelines', () => {
  it('creates from provided yaml: 201 { file, name }, file on disk, listed as valid', async () => {
    const yaml = [
      'apiVersion: caesarflow/v1',
      'name: my-flow',
      'targets: [claude-code]',
      'nodes:',
      '  - id: review',
      '    type: gate',
      '    mode: human',
    ].join('\n')
    const res = await app().inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow', yaml } })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({ file: 'pipelines/my-flow.cf.yaml', name: 'my-flow' })
    expect(readFileSync(join(root, 'pipelines/my-flow.cf.yaml'), 'utf8')).toBe(yaml)

    // 创建后列表可见且 valid:true（nodes/targets 随 summary 附带）
    const list = await app().inject({ method: 'GET', url: '/api/pipelines' })
    expect(list.json()).toContainEqual({
      file: 'my-flow.cf.yaml',
      name: 'my-flow',
      valid: true,
      nodes: 1,
      targets: ['claude-code'],
    })
  })

  it('422s with the invalid-dsl payload when yaml name does not match body name', async () => {
    // OTHER_YAML 的 name 字段是 other-demo ≠ my-flow
    const res = await app().inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow', yaml: OTHER_YAML } })
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.status).toBe('invalid-dsl')
    expect(typeof body.error).toBe('string')
    expect(existsSync(join(root, 'pipelines/my-flow.cf.yaml'))).toBe(false)
  })

  it('409s with an error body when the pipeline file already exists', async () => {
    const app1 = app()
    const first = await app1.inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow' } })
    expect(first.statusCode).toBe(201)
    const again = await app1.inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow' } })
    expect(again.statusCode).toBe(409)
    expect(again.json()).toEqual({ error: 'pipeline already exists' })
  })

  it('generates a minimal skeleton when yaml is omitted; file passes loadPipeline with matching name', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow' } })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({ file: 'pipelines/my-flow.cf.yaml', name: 'my-flow' })
    const text = readFileSync(join(root, 'pipelines/my-flow.cf.yaml'), 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    const loaded = loadPipeline(text)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) expect(loaded.pipeline.name).toBe('my-flow')
  })

  it('instantiates a builtin template under the new name when template is given', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/pipelines',
      payload: { name: 'my-feature', template: 'feature-dev' },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({ file: 'pipelines/my-feature.cf.yaml', name: 'my-feature' })
    const text = readFileSync(join(root, 'pipelines/my-feature.cf.yaml'), 'utf8')
    const loaded = loadPipeline(text)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.pipeline.name).toBe('my-feature')
      expect(loaded.pipeline.nodes.length).toBeGreaterThanOrEqual(5)
    }
    const list = await app().inject({ method: 'GET', url: '/api/pipelines' })
    expect(list.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'my-feature.cf.yaml',
          name: 'my-feature',
          valid: true,
          nodes: 6,
          targets: ['claude-code', 'opencode'],
        }),
      ]),
    )
  })

  it('400s for unknown template names', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/pipelines',
      payload: { name: 'my-feature', template: 'no-such-template' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('unknown template')
    expect(existsSync(join(root, 'pipelines/my-feature.cf.yaml'))).toBe(false)
  })

  it('400s when both yaml and template are provided (mutually exclusive)', async () => {
    const res = await app().inject({
      method: 'POST',
      url: '/api/pipelines',
      payload: { name: 'my-flow', yaml: OTHER_YAML, template: 'feature-dev' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('provide either yaml or template, not both')
  })

  it('400s when yaml is present but not a string (matches PUT semantics)', async () => {
    const res = await app().inject({ method: 'POST', url: '/api/pipelines', payload: { name: 'my-flow', yaml: 42 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('yaml must be a string')
  })

  it('400s invalid names (path traversal / empty / uppercase) before touching the filesystem', async () => {
    const app1 = app()
    for (const name of ['../evil', '', 'UPPER']) {
      const res = await app1.inject({ method: 'POST', url: '/api/pipelines', payload: { name } })
      expect(res.statusCode).toBe(400)
      expect(res.json().error).toContain('invalid pipeline name')
      expect(existsSync(join(root, 'pipelines'))).toBe(true)
    }
  })
})

describe('DELETE /api/pipelines/:name', () => {
  it('removes the file: 204 with empty body, gone from disk and from the list', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/pipelines/example' })
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')
    expect(existsSync(join(root, 'pipelines/example.cf.yaml'))).toBe(false)
    const list = await app().inject({ method: 'GET', url: '/api/pipelines' })
    expect(list.json().map((p: { name: string }) => p.name)).toEqual(['other-demo'])
  })

  it('404s with an error body for unknown pipeline names', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/pipelines/ghost' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'pipeline not found' })
  })

  it('400s path traversal names before touching the filesystem', async () => {
    const res = await app().inject({ method: 'DELETE', url: '/api/pipelines/..%2Fevil' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('invalid pipeline name')
  })

  it('400s when the name resolves to a directory instead of a file (EISDIR guard)', async () => {
    mkdirSync(join(root, 'pipelines/dir.cf.yaml'))
    const res = await app().inject({ method: 'DELETE', url: '/api/pipelines/dir' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('not a file')
    expect(existsSync(join(root, 'pipelines/dir.cf.yaml'))).toBe(true)
  })
})

describe('web dist serving', () => {
  it('returns a JSON hint without webDist; serves index.html (with SPA fallback) when webDist exists', async () => {
    const bare = await app().inject({ method: 'GET', url: '/' })
    expect(bare.statusCode).toBe(404)
    expect(bare.json()).toEqual({ error: 'web ui not built' })

    // /api 未命中路由与"前端未构建"无关：常规 JSON 404，不提示 web ui
    const bareApiMiss = await app().inject({ method: 'GET', url: '/api/unknown' })
    expect(bareApiMiss.statusCode).toBe(404)
    expect(bareApiMiss.json()).toEqual({ error: 'not found' })

    // webDist 指向不存在的目录：视同未提供，仍走 JSON 提示
    const ghost = await buildServer({ projectRoot: root, webDist: join(root, 'no-such-dist') }).inject({ method: 'GET', url: '/' })
    expect(ghost.statusCode).toBe(404)
    expect(ghost.json()).toEqual({ error: 'web ui not built' })

    const dist = join(root, 'web-dist')
    mkdirSync(dist)
    writeFileSync(join(dist, 'index.html'), '<html>recastflow ui</html>')
    const served = buildServer({ projectRoot: root, webDist: dist })
    const home = await served.inject({ method: 'GET', url: '/' })
    expect(home.statusCode).toBe(200)
    expect(home.body).toContain('recastflow ui')
    // 非 /api 的 GET 未命中静态文件 → 回退 index.html（SPA 前端路由）
    const spa = await served.inject({ method: 'GET', url: '/some/spa/route' })
    expect(spa.statusCode).toBe(200)
    expect(spa.body).toContain('recastflow ui')
    // /api 未命中路由仍是 JSON 404，不被 SPA 兜底吞掉
    const apiMiss = await served.inject({ method: 'GET', url: '/api/unknown' })
    expect(apiMiss.statusCode).toBe(404)
    expect(apiMiss.json().error).toBeDefined()
  })
})
