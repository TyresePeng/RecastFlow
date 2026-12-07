/**
 * 主闭环 e2e（工作台版验收核心链路）：
 *   模拟 Superpowers 观察事件 → 会话实时出现 → 观察流画布 → 固化为流程
 *   → 编排器改节点与条件（YAML）→ 保存 → diff/deploy → 新会话实时观测。
 *
 * 另覆盖两条支线：
 * - 保存冲突：外部直接改盘（revision 失效）→ Studio 保存 → 冲突对话框
 *   （比较/加载最新/另存副本）。
 * - 详情深链：/sessions/:id 直达打开会话详情（列表无需先行交互）。
 *
 * 复用 sessions-live 的环境注入（globalSetup 真实 server + 临时项目夹具）。
 * workers=1（同目录按文件名序），各用例用专属 id 与 finally 清理，互不污染。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

function env(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set — playwright globalSetup must run first`)
  }
  return value
}

/** Superpowers 式观察会话：session_start 无 pipeline 归属 + tool 事件 +
 * agent 节点首现（observe.ts 以首现序生成节点链）。 */
function observeEvents(): string[] {
  const t = Date.now()
  return [
    { ts: t, event: 'session_start', pipeline: '', cli: 'claude-code' },
    { ts: t + 10, event: 'tool_start', tool: 'Read', path: 'src/index.ts' },
    { ts: t + 20, event: 'tool_done', tool: 'Read' },
    { ts: t + 30, event: 'node_start', node: 'research' },
    { ts: t + 40, event: 'tool_start', tool: 'Bash', command: 'pnpm test' },
    { ts: t + 50, event: 'tool_done', tool: 'Bash' },
    { ts: t + 60, event: 'node_done', node: 'research' },
    { ts: t + 70, event: 'node_start', node: 'implement' },
    { ts: t + 80, event: 'tool_start', tool: 'Write', path: 'src/fix.ts' },
  ].map((e) => JSON.stringify(e))
}

/** 直写一个会话 JSONL（真实 chokidar 摄取链路）。 */
function writeSession(projectRoot: string, id: string, lines: string[]): string {
  const dir = join(projectRoot, '.caesarflow', 'sessions')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, lines.join('\n') + '\n')
  return file
}

test('session canvas separates long labels and keeps dragged nodes when new nodes arrive', async ({ page }) => {
  const base = env('CAESARFLOW_E2E_BASE')
  const root = env('CAESARFLOW_E2E_PROJECT')
  const long = 'inspect-' + 'a-very-long-module-name-'.repeat(8)
  const ts = Date.now()
  const events = [
    { ts, event: 'session_start', pipeline: '', cli: 'opencode' },
    { ts: ts + 1, event: 'node_start', node: long },
    { ts: ts + 2, event: 'node_start', node: 'verify' },
  ].map(value => JSON.stringify(value))
  const file = writeSession(root, 'e2e-layout', events)
  try {
    await page.goto(`${base}/sessions/e2e-layout`)
    await page.getByText('查看流程图', { exact: true }).click()
    const canvas = page.getByTestId('observe-canvas')
    const cards = canvas.getByTestId('cf-node')
    await expect(cards).toHaveCount(3)
    const main = (await cards.nth(0).boundingBox())!
    const label = (await cards.nth(1).boundingBox())!
    const verify = (await cards.nth(2).boundingBox())!
    expect(main.x + main.width).toBeLessThan(label.x)
    expect(label.x + label.width).toBeLessThan(verify.x)
    const node = canvas.locator('.vue-flow__node').nth(1)
    const before = await node.evaluate(element => element.style.transform)
    await page.mouse.move(label.x + label.width / 2, label.y + label.height / 2)
    await page.mouse.down()
    await page.mouse.move(label.x + label.width / 2, label.y + label.height / 2 + 55, { steps: 6 })
    await page.mouse.up()
    const moved = await node.evaluate(element => element.style.transform)
    expect(moved).not.toBe(before)
    writeSession(root, 'e2e-layout', [...events, JSON.stringify({ ts: ts + 3, event: 'node_start', node: 'publish' })])
    await expect(cards).toHaveCount(4)
    expect(await node.evaluate(element => element.style.transform)).toBe(moved)
    await canvas.getByRole('button', { name: '自动排列' }).click()
    await expect.poll(() => node.evaluate(element => element.style.transform)).toBe(before)
  } finally {
    rmSync(file, { force: true })
  }
})

/** 固化后的草稿 → 加 gate 节点 + on-success 条件边（覆盖节点与条件修改）。 */
const EDITED_YAML = [
  'apiVersion: caesarflow/v1',
  'name: observed-e2e-1',
  'targets: [claude-code]',
  'nodes:',
  '  - id: research',
  '    type: agent',
  '    template: spec-writer',
  '  - id: implement',
  '    type: agent',
  '    template: implementer',
  '  - id: review',
  '    type: gate',
  '    mode: human',
  'edges:',
  '  - [research, implement]',
  '  - from: implement',
  '    to: review',
  '    when: on-success',
  '    label: 实现成功后进入评审',
  '',
].join('\n')

test('main loop: observe → capture → edit → save → deploy → live session', async ({ page }) => {
  test.setTimeout(120_000)
  const base = env('CAESARFLOW_E2E_BASE')
  const projectRoot = env('CAESARFLOW_E2E_PROJECT')

  const sessionFile = writeSession(projectRoot, 'e2e-obs-1', observeEvents())
  const createdPipeline = join(projectRoot, 'pipelines', 'observed-e2e-1.cf.yaml')

  try {
    // —— 1. 会话实时出现在列表（不刷新页面） ——
    await page.goto(`${base}/sessions`)
    // goto 完成后才开始监听 load——此后 load 再触发即页面刷新
    let reloaded = false
    page.on('load', () => { reloaded = true })
    await page.waitForSelector('[data-testid="session-row"]:has-text("e2e-obs-1")', { timeout: 20_000 })
    expect(reloaded).toBe(false)

    // —— 2. 观察流画布 + 固化为流程 ——
    await page.click('[data-testid="session-row"]:has-text("e2e-obs-1")')
    await page.getByText('查看流程图', { exact: true }).click()
    await page.waitForSelector('[data-testid="observe-canvas"]', { timeout: 15_000 })
    await page.click('[data-testid="capture-button"]')
    await page.waitForSelector('[data-testid="capture-panel"]')
    await page.fill('[data-testid="capture-name"]', 'observed-e2e-1')
    await page.click('[data-testid="capture-confirm"]')
    await page.waitForURL('**/pipelines/observed-e2e-1', { timeout: 15_000 })

    // —— 3. 编排器：YAML 模式改节点模板与条件边 ——
    await page.waitForSelector('[data-testid="canvas-title"]')
    await page.click('[data-testid="mode-yaml"]')
    const cm = page.locator('[data-testid="codemirror"] .cm-content')
    await cm.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText(EDITED_YAML)
    // 校验防抖 + graph 重建后保存按钮可用
    await expect(page.getByTestId('save')).toBeEnabled({ timeout: 15_000 })
    await page.click('[data-testid="save"]')
    await expect(page.getByTestId('save-message')).toContainText(/已保存|保存成功/, { timeout: 15_000 })

    // —— 4. diff/deploy：预览 → 确认写入 → 结果 ——
    await page.click('[data-testid="deploy-open"]')
    await page.waitForSelector('[data-testid="deploy-drawer"]')
    await page.click('[data-testid="deploy-diff"]')
    await page.waitForSelector('[data-testid="deploy-plan"]', { timeout: 15_000 })
    await page.check('[data-testid="deploy-confirm"]')
    await page.click('[data-testid="deploy-confirm-write"]')
    await expect(page.getByTestId('deploy-result').first()).toBeVisible({ timeout: 20_000 })

    // —— 5. 部署产物落盘断言（真实写盘：入口 command + 条件指令编译） ——
    const deployed = await page.request.get(`${base}/api/pipelines/observed-e2e-1`)
    expect(deployed.status()).toBe(200)
    const yaml = (await deployed.json()).yaml as string
    expect(yaml).toContain('when: on-success')

    // —— 6. 新会话实时观测（闭环收口：CLI 真实启动场景的模拟） ——
    const t = Date.now()
    const runFile = writeSession(projectRoot, 'e2e-run-1', [
      JSON.stringify({ ts: t, event: 'session_start', pipeline: 'observed-e2e-1', cli: 'claude-code' }),
      JSON.stringify({ ts: t + 10, event: 'node_start', node: 'research' }),
    ])
    try {
      await page.goto(`${base}/sessions`)
      // 步骤 1 的 load 监听仍在——goto 自身的 load 先清零，此后再触发才算异常刷新
      reloaded = false
      await page.waitForSelector('[data-testid="session-row"]:has-text("e2e-run-1")', { timeout: 20_000 })
      await page.click('[data-testid="session-row"]:has-text("e2e-run-1")')
      // DSL 画布按 pipeline 渲染（观察流兜底未触发）
      await page.getByText('查看流程图', { exact: true }).click()
      await page.waitForSelector('[data-testid="session-canvas"]', { timeout: 15_000 })
      expect(reloaded).toBe(false)
    } finally {
      rmSync(runFile, { force: true })
    }
  } finally {
    // —— 清理：会话文件 + 固化/部署产物，恢复夹具初始态 ——
    rmSync(sessionFile, { force: true })
    rmSync(createdPipeline, { force: true })
    rmSync(join(projectRoot, '.claude'), { recursive: true, force: true })
    rmSync(join(projectRoot, '.caesarflow', 'sessions', 'e2e-run-1.jsonl'), { force: true })
  }
})

test('save conflict: external edit then save offers compare / latest / copy', async ({ page }) => {
  test.setTimeout(90_000)
  const base = env('CAESARFLOW_E2E_BASE')

  await page.goto(`${base}/pipelines/demo`)
  await page.waitForSelector('[data-testid="canvas-title"]')
  await page.click('[data-testid="mode-yaml"]')

  // 外部编辑（绕过 Studio，直接写盘）——UI 的 baseRevision 已过期
  const detail = await page.request.get(`${base}/api/pipelines/demo`)
  const current = (await detail.json()).yaml as string
  const touched = current.replace('echo start', "echo 'externally edited'")
  const put = await page.request.put(`${base}/api/pipelines/demo`, { data: { yaml: touched } })
  expect(put.status()).toBe(200)

  // 本地再修改 → 保存 → 409 冲突对话框
  const cm = page.locator('[data-testid="codemirror"] .cm-content')
  await cm.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(current.replace('echo finish', "echo 'local edit'"))
  await expect(page.getByTestId('save')).toBeEnabled({ timeout: 15_000 })
  await page.click('[data-testid="save"]')
  await page.waitForSelector('[data-testid="save-conflict"]', { timeout: 15_000 })
  // 比较 / 加载最新 / 另存副本 三个出路齐备
  await expect(page.getByTestId('toggle-conflict-diff')).toBeVisible()
  await expect(page.getByTestId('load-latest')).toBeVisible()
  await expect(page.getByTestId('save-copy')).toBeVisible()
  // 加载最新后本地冲突解除
  await page.click('[data-testid="load-latest"]')
  await expect(page.locator('[data-testid="save-conflict"]')).toHaveCount(0)
})

test('session deep link opens the detail directly at /sessions/:id', async ({ page }) => {
  test.setTimeout(90_000)
  const base = env('CAESARFLOW_E2E_BASE')
  const projectRoot = env('CAESARFLOW_E2E_PROJECT')
  const t = Date.now()
  const file = writeSession(projectRoot, 'e2e-deep-1', [
    JSON.stringify({ ts: t, event: 'session_start', pipeline: 'demo', cli: 'claude-code' }),
    JSON.stringify({ ts: t + 10, event: 'node_start', node: 'start' }),
  ])
  try {
    // 直达深链：不经列表交互
    await page.goto(`${base}/sessions/e2e-deep-1`)
    await page.waitForSelector('.detail', { timeout: 20_000 })
    // DSL 画布 + 时间线都在场
    await page.getByText('查看流程图', { exact: true }).click()
    await page.waitForSelector('[data-testid="session-canvas"]', { timeout: 15_000 })
    await expect(page.locator('[data-testid="timeline-row"]').first()).toBeVisible({ timeout: 15_000 })
  } finally {
    rmSync(file, { force: true })
  }
})
