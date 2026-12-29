/** Capture the real workbench with isolated demo data. Run `pnpm build` first. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServer } from '../packages/server/dist/server.js'
import { compilePipelineManifest, formatPipelineManifest, loadPipeline, projectIdForRoot } from '../packages/core/dist/index.js'

const { chromium } = createRequire(new URL('../packages/web/package.json', import.meta.url))('@playwright/test')
const shots = fileURLToPath(new URL('../docs/images/', import.meta.url))
const webDist = fileURLToPath(new URL('../packages/web/dist/', import.meta.url))
const sandbox = mkdtempSync(join(tmpdir(), 'recastflow-readme-'))
const dataRoot = join(sandbox, 'data')
const deployRoot = join(sandbox, 'cli-home')
const day = 86_400_000
const now = Date.now()
const midnight = new Date(now).setUTCHours(0, 0, 0, 0)
const recent = Math.max(midnight + 10_000, now - 90_000)
const timestamp = new Date(now).toISOString()

function project(name, cli) {
  const root = join(sandbox, name)
  const id = projectIdForRoot(root)
  const directory = join(dataRoot, 'projects', id)
  mkdirSync(root, { recursive: true })
  mkdirSync(join(directory, 'sessions'), { recursive: true })
  writeFileSync(join(directory, 'project.json'), JSON.stringify({ id, name, root, cli, createdAt: timestamp, updatedAt: timestamp }))
  return { id, root, directory, cli }
}

function saveManifest(owner, source) {
  const loaded = loadPipeline(source)
  if (!loaded.ok) throw new Error(loaded.error)
  const manifest = compilePipelineManifest(loaded.pipeline)
  const generated = join(owner.root, 'pipelines', 'generated')
  mkdirSync(generated, { recursive: true })
  writeFileSync(join(generated, `${manifest.pipeline.name}.manifest.json`), formatPipelineManifest(manifest))
}

function saveSession(owner, id, ts, events, pipeline = '') {
  const rows = [{ ts, event: 'session_start', cli: owner.cli, pipeline }, ...events.map(([offset, e]) => ({ ts: ts + offset, ...e }))]
  writeFileSync(join(owner.directory, 'sessions', `${id}.jsonl`), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)
}

function tool(offset, name, description, metadata = {}, duration = 700, exitCode = 0) {
  return [
    [offset, { event: 'tool_start', tool: name, description, callId: `call-${offset}`, ...metadata }],
    [offset + duration, { event: 'tool_done', tool: name, callId: `call-${offset}`, status: exitCode === 0 ? 'completed' : 'failed', ...(name === 'bash' ? { exitCode } : {}) }],
  ]
}

function usage(offset, id, input, output, cacheRead) {
  return [offset, { event: 'token_usage', usageId: id, model: id.startsWith('api') ? 'anthropic/claude-sonnet' : 'openai/gpt-5', tokens: { input, output, cacheRead, cacheWrite: 0 } }]
}

// Use only portable commands in the managed demo, so no CLI host or login is needed.
const checkoutWorkflow = `apiVersion: caesarflow/v1
name: checkout-review
description: 检查结账回归案例，在记录结果前等待人工评审。
targets: [opencode]
inputs:
  - name: scenario
    type: string
    required: true
    description: 本次评审的结账场景
nodes:
  - id: verify
    type: command
    command: echo Checkout regression checked
  - id: review
    type: gate
    mode: human
  - id: record
    type: command
    command: echo Review recorded
edges:
  - [verify, review]
  - [review, record]
`

const inventoryWorkflow = `apiVersion: caesarflow/v1
name: inventory-checks
description: 检查库存 API 的契约和回归。
targets: [claude-code]
nodes:
  - id: verify
    type: command
    command: echo Inventory contract checked
  - id: review
    type: gate
    mode: human
edges:
  - [verify, review]
`

const captures = new Map()
let app
let browser
try {
  mkdirSync(deployRoot, { recursive: true })
  const store = project('Storefront', 'opencode')
  const api = project('Inventory API', 'claude-code')
  saveManifest(store, checkoutWorkflow)
  saveManifest(api, inventoryWorkflow)
  saveSession(store, 'checkout-demo', recent, [
    ...tool(1500, 'skill', '加载结账评审清单', { skill: 'checkout-checklist' }),
    ...tool(2500, 'read', '读取结账逻辑', { path: 'src/checkout.ts' }),
    [5800, { event: 'node_start', node: 'checkout-test-agent' }],
    ...tool(6500, 'apply_patch', '补充结账回归测试', { path: 'src/checkout.test.ts' }),
    [10500, { event: 'node_done', node: 'checkout-test-agent' }],
    ...tool(11500, 'bash', '运行结账回归测试', { command: 'pnpm test -- checkout' }, 3100, 1),
    usage(16000, 'web-checkout', 96300, 4250, 154200),
    [18000, { event: 'session_end', status: 'failed' }],
  ])
  saveSession(store, 'checkout-test-agent', recent + 6000, [
    [1, { event: 'session_parent', parentId: 'checkout-demo' }],
    usage(1600, 'web-agent', 18500, 1900, 36600), [1800, { event: 'session_end', status: 'done' }],
  ])
  saveSession(api, 'inventory-review', recent + 15000, [
    [1000, { event: 'gate_wait', node: 'review' }], usage(1400, 'api-review', 65500, 3900, 73000),
  ], 'inventory-checks')
  saveSession(store, 'checkout-follow-up', recent + 45000, [
    [1000, { event: 'tool_start', tool: 'read', path: 'src/checkout.ts' }], usage(1400, 'web-follow-up', 79600, 2650, 111000),
  ])
  const volume = [74000, 199000, 126000, 290000, 161000, 322000]
  for (const [i, input] of volume.entries()) {
    const owner = i % 3 === 0 ? api : store
    const name = `${owner === api ? 'api' : 'web'}-review-${i + 1}`
    const ts = midnight - (volume.length - i) * day + 12 * 3_600_000
    const skill = owner === api ? 'api-review-notes' : 'checkout-checklist'
    const toolName = owner === api ? 'Skill' : 'skill'
    saveSession(owner, name, ts, [
      ...Array.from({ length: i % 4 + 1 }, (_, count) => tool(2000 * (count + 1), toolName, undefined, { skill })).flat(),
      usage(9500, name, input, 4100 + i * 1500, Math.floor(input * 1.3)),
      [10000, { event: 'session_end', status: i === 4 ? 'failed' : 'done' }],
    ])
  }

  app = buildServer({ dataRoot, deployRoot, installedSkillsHome: deployRoot, webDist })
  const base = await app.listen({ host: '127.0.0.1', port: 0 })
  for (const [name, description, category, body] of [
    ['checkout-checklist', '修改结账流程前，先覆盖折扣、库存与支付校验。', '回归测试', '1. 阅读现有结账测试。\n2. 为失败路径补测试。\n3. 运行结账回归测试。'],
    ['api-review-notes', '评审 API 变更时记录兼容性和验证方法。', '代码评审', '1. 对比接口契约。\n2. 核对调用方及错误码。'],
    ['release-readiness', '发布前核对构建、测试和更新说明。', '版本发布', '1. 运行构建与测试。\n2. 总结用户可见的变更。'],
  ]) {
    const created = await app.inject({ method: 'POST', url: '/api/skills', payload: { name, body: `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n` } })
    if (created.statusCode !== 201) throw new Error(created.body)
    const categorized = await app.inject({ method: 'PATCH', url: `/api/skills/${name}`, payload: { category } })
    if (categorized.statusCode !== 200) throw new Error(categorized.body)
  }
  const deployed = await app.inject({ method: 'POST', url: '/api/skills/deploy', payload: { targets: ['opencode'], skills: ['checkout-checklist'] } })
  if (deployed.statusCode !== 200) throw new Error(deployed.body)

  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', colorScheme: 'light', timezoneId: 'Asia/Shanghai' })
  page.setDefaultTimeout(10_000)
  async function shot(name, subject = page) {
    await page.evaluate(() => document.fonts.ready)
    captures.set(name, await subject.screenshot({ animations: 'disabled' }))
  }

  await page.goto(`${base}/sessions`)
  await page.getByTestId('session-children-toggle').click()
  await page.getByText('checkout-test-agent', { exact: true }).waitFor()
  await shot('session-list')

  await page.setViewportSize({ width: 1440, height: 1100 })
  await page.goto(`${base}/sessions/checkout-demo?projectId=${encodeURIComponent(store.id)}`)
  await page.getByTestId('session-relationships').getByRole('link', { name: 'checkout-test-agent' }).waitFor()
  const observed = page.getByTestId('session-observed-graph')
  await observed.getByRole('button', { name: 'checkout-test-agent', exact: true }).waitFor()
  await observed.locator('.vue-flow__edge-path[d]').waitFor({ state: 'attached' })
  await page.getByTestId('auto-follow').click()
  await page.getByTestId('files-panel').locator('summary').click()
  await page.getByTestId('timeline-row').filter({ hasText: '运行结账回归测试' }).click()
  await page.getByText('pnpm test -- checkout', { exact: true }).waitFor()
  await shot('session-detail', page.locator('section.detail').filter({ has: page.getByTestId('session-relationships') }))

  await page.setViewportSize({ width: 1600, height: 960 })
  await page.goto(`${base}/pipelines/library/templates/bugfix`)
  await page.getByRole('combobox', { name: '目标项目' }).click()
  await page.getByRole('option', { name: 'Storefront', exact: true }).click()
  await page.getByTestId('cf-node').nth(3).waitFor()
  await page.locator('.vue-flow__edge-path[d]').first().waitFor({ state: 'attached' })
  await shot('pipeline-template-detail')

  await page.goto(`${base}/pipelines?projectId=${encodeURIComponent(store.id)}`)
  await page.getByRole('link', { name: 'checkout-review', exact: true }).click()
  await page.getByTestId('cf-node').nth(2).waitFor()
  await shot('pipeline-catalog-detail')

  await page.getByRole('button', { name: '预览部署', exact: true }).click()
  await page.getByTestId('deploy-diff').click()
  await page.getByTestId('deploy-plan').waitFor()
  await shot('deploy-preview')
  await page.getByTestId('deploy-close').click()

  await page.setViewportSize({ width: 1600, height: 780 })
  await page.goto(`${base}/skills`)
  await page.getByRole('button', { name: 'checkout-checklist', exact: true }).waitFor()
  await page.getByRole('row').filter({ hasText: 'checkout-checklist' }).getByText('opencode · current · configured', { exact: true }).waitFor()
  await shot('skill-library')
  const conversationGuide = '从会话生成 Skill'
  await page.getByRole('button', { name: conversationGuide, exact: true }).click()
  const guide = page.getByRole('dialog', { name: conversationGuide, exact: true })
  await guide.getByText('recastflow context-to-skill install', { exact: true }).waitFor()
  await shot('context-to-skill-guide')

  await page.setViewportSize({ width: 1440, height: 1060 })
  await page.goto(`${base}/overview`)
  await page.getByTestId('overview-recent').waitFor()
  await page.getByRole('heading', { name: '技能使用', exact: true }).waitFor()
  await page.getByTestId('skill-day-value').waitFor()
  await shot('workbench-overview')

  await page.setViewportSize({ width: 1440, height: 1480 })
  await page.goto(`${base}/usage`)
  await page.getByRole('button', { name: '切换为输入与输出' }).click()
  await page.getByRole('navigation', { name: 'Token 会话排行分页' }).waitFor()
  await shot('token-dashboard')
} finally {
  await browser?.close()
  await app?.close()
  rmSync(sandbox, { recursive: true, force: true })
}

// Publish only after every browser step succeeds, leaving existing images intact on capture failures.
mkdirSync(shots, { recursive: true })
for (const [name, image] of captures) {
  writeFileSync(join(shots, `${name}.png`), image)
  console.log(`Captured ${name}.png`)
}
