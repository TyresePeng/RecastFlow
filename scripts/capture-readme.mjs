/** Capture the real workbench with isolated demo data. Run `pnpm build` first. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServer } from '../packages/server/dist/server.js'
import { projectIdForRoot } from '../packages/core/dist/index.js'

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
  return { id, directory, cli }
}

function saveSession(owner, id, ts, events, pipeline = '') {
  const rows = [{ ts, event: 'session_start', cli: owner.cli, pipeline }, ...events.map(([offset, e]) => ({ ts: ts + offset, ...e }))]
  writeFileSync(join(owner.directory, 'sessions', `${id}.jsonl`), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)
}

function tool(offset, name, description, metadata = {}, duration = 700) {
  return [
    [offset, { event: 'tool_start', tool: name, description, callId: `call-${offset}`, ...metadata }],
    [offset + duration, { event: 'tool_done', tool: name, callId: `call-${offset}`, status: 'completed', ...(name === 'bash' ? { exitCode: 0 } : {}) }],
  ]
}

function usage(offset, id, input, output, cacheRead) {
  return [offset, { event: 'token_usage', usageId: id, model: id.startsWith('api') ? 'anthropic/claude-sonnet' : 'openai/gpt-5', tokens: { input, output, cacheRead, cacheWrite: 0 } }]
}

const workflow = `apiVersion: caesarflow/v1
name: checkout-review
description: 检查结账逻辑、补回归测试，验证通过后人工评审。
targets: [opencode]
nodes:
  - id: inspect
    type: agent
    template: spec-writer
  - id: implement
    type: agent
    template: implementer
  - id: verify
    type: command
    command: pnpm test -- checkout
  - id: review
    type: gate
    mode: human
edges:
  - [inspect, implement]
  - [implement, verify]
  - from: verify
    to: review
    when: on-success
    label: 测试通过后人工评审
`

let app
let browser
try {
  mkdirSync(shots, { recursive: true })
  mkdirSync(deployRoot, { recursive: true })
  const store = project('Storefront', 'opencode')
  const api = project('Inventory API', 'claude-code')
  saveSession(store, 'checkout-demo', recent, [
    [1000, { event: 'node_start', node: 'inspect' }],
    ...tool(1500, 'skill', '加载结账评审清单', { skill: 'checkout-checklist' }),
    ...tool(2500, 'read', '读取结账逻辑', { path: 'src/checkout.ts' }),
    [5000, { event: 'node_done', node: 'inspect' }],
    [6000, { event: 'node_start', node: 'implement' }],
    ...tool(6500, 'apply_patch', '补充结账回归测试', { path: 'src/checkout.test.ts' }),
    [9500, { event: 'node_done', node: 'implement' }],
    [11000, { event: 'node_start', node: 'verify' }],
    ...tool(11500, 'bash', '运行结账回归测试', { command: 'pnpm test -- checkout' }, 3100),
    [15100, { event: 'node_done', node: 'verify' }],
    usage(16000, 'web-checkout', 96300, 4250, 154200),
    [18000, { event: 'session_end', status: 'done' }],
  ])
  saveSession(store, 'checkout-test-agent', recent + 6000, [
    [1, { event: 'session_parent', parentId: 'checkout-demo' }],
    usage(1600, 'web-agent', 18500, 1900, 36600), [1800, { event: 'session_end', status: 'done' }],
  ])
  saveSession(api, 'inventory-review', recent + 15000, [
    [1000, { event: 'gate_wait', node: 'review' }], usage(1400, 'api-review', 65500, 3900, 73000),
  ], 'inventory-checks')
  saveSession(store, 'checkout-follow-up', recent + 45000, [
    [1000, { event: 'node_start', node: 'verify' }], usage(1400, 'web-follow-up', 79600, 2650, 111000),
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

  const pipelines = join(dataRoot, 'pipelines')
  mkdirSync(pipelines, { recursive: true })
  for (const [name, title, target, command] of [
    ['inventory-checks', '检查库存 API 的契约和回归', 'claude-code', 'pnpm test -- inventory'],
    ['release-notes', '核对变更并生成发布说明', 'opencode', 'pnpm test'],
  ]) {
    writeFileSync(join(pipelines, `${name}.cf.yaml`), `apiVersion: caesarflow/v1\nname: ${name}\ndescription: ${title}\ntargets: [${target}]\nnodes:\n  - id: verify\n    type: command\n    command: ${command}\n`)
  }
  app = buildServer({ dataRoot, deployRoot, webDist })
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

  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', colorScheme: 'light', timezoneId: 'Asia/Shanghai' })
  async function shot(name) {
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' })
    console.log(`Captured ${name}.png`)
  }

  await page.goto(`${base}/sessions`)
  await page.getByTestId('session-children-toggle').click()
  await page.getByText('checkout-test-agent', { exact: true }).waitFor()
  await shot('session-list')

  await page.goto(`${base}/sessions/checkout-demo?projectId=${store.id}`)
  await page.getByTestId('capture-button').waitFor()
  await page.getByText('查看流程图', { exact: true }).click()
  await page.getByTestId('observe-canvas').getByTestId('cf-node').nth(3).waitFor()
  await page.getByTestId('auto-follow').click()
  await page.getByTestId('observe-canvas').getByRole('button', { name: '适应画布' }).click()
  await page.getByTestId('capture-button').evaluate(button => button.closest('.detail').scrollIntoView({ block: 'start' }))
  await shot('session-workbench')

  await page.getByTestId('capture-button').click()
  await page.getByTestId('capture-name').fill('checkout-review')
  await page.getByTestId('capture-confirm').click()
  await page.waitForURL('**/pipelines/checkout-review')
  await page.getByTestId('mode-yaml').click()
  await page.locator('[data-testid="codemirror"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(workflow)
  await page.getByTestId('save').click()
  await page.getByTestId('save-message').waitFor()
  await page.getByTestId('mode-split').click()
  const graph = page.getByTestId('graph-editor')
  await graph.getByTestId('cf-node').nth(3).waitFor()
  await page.getByRole('button', { name: '收起节点库', exact: true }).click()
  await page.getByTestId('auto-layout').click()
  await page.getByTestId('fit-view').click()
  await page.waitForTimeout(250)
  await shot('workflow-studio')

  await page.getByTestId('deploy-open').click()
  await page.getByTestId('deploy-diff').click()
  await page.getByTestId('deploy-plan').waitFor()
  await shot('deploy-preview')

  await page.goto(`${base}/pipelines`)
  await page.getByText('checkout-review', { exact: true }).waitFor()
  await shot('pipeline-library')

  await page.setViewportSize({ width: 1600, height: 780 })
  await page.goto(`${base}/skills`)
  await page.getByRole('button', { name: 'checkout-checklist', exact: true }).waitFor()
  await shot('skill-library')

  await page.setViewportSize({ width: 1440, height: 1060 })
  await page.goto(`${base}/`)
  await page.getByTestId('overview-recent').waitFor()
  await page.getByRole('heading', { name: '技能使用', exact: true }).waitFor()
  await page.getByTestId('skill-day-value').waitFor()
  await shot('workbench-overview')

  await page.setViewportSize({ width: 1440, height: 1480 })
  await page.goto(`${base}/sessions?tab=tokens`)
  await page.getByRole('button', { name: '切换为输入与输出' }).click()
  await page.getByRole('navigation', { name: 'Token 会话排行分页' }).waitFor()
  await shot('token-dashboard')
} finally {
  await browser?.close()
  await app?.close()
  rmSync(sandbox, { recursive: true, force: true })
}
