/**
 * Playwright 冒烟（Plan 4 Task 6，spec §8 全链路）：单文件单用例——步骤间
 * 有状态依赖（画布保存的 pipeline 是 deploy 与 sessions 的输入），串成一条
 * 完整链路：
 *
 * 1. `/` 列表 → demo 卡片（名称/节点数可见）
 * 2. 画布 → 3 节点渲染 → palette 插入 agent 节点 → 真实 handle 拖拽连线
 *    → Save（拦截 PUT 请求 + 临时项目落盘断言）
 * 3. Deploy 抽屉 → targets → 生成 diff（行级渲染）→ per-plan confirm 勾选
 *    → 确认写入 → written 计数展示 + 服务器侧产物断言（.claude/）
 * 4. `/sessions` 直写 session JSONL（真实 chokidar 聚合链路）→ 列表出现
 *    → 详情 SSE：node 'start' running → 追加 node_done → 5s 内翻绿 done
 * 5. 全程收集 pageerror → 断言无未捕获异常
 *
 * 环境（global-setup.ts 注入）：CAESARFLOW_E2E_BASE / CAESARFLOW_E2E_PROJECT。
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { parse as parseYaml } from 'yaml'

/** globalSetup 注入的环境变量读取；缺失即配置错误，直接报错而非静默走错端口。 */
function env(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set — playwright globalSetup must run first`)
  }
  return value
}

test('smoke: list → canvas edit/save → deploy → sessions SSE', async ({ page }) => {
  const projectRoot = env('CAESARFLOW_E2E_PROJECT')
  const base = env('CAESARFLOW_E2E_BASE')

  // —— 步骤 5 的收集器：全程监听未捕获异常 ——
  const pageErrors: Error[] = []
  page.on('pageerror', (e) => pageErrors.push(e))

  // —— 步骤 1：列表（工作台版路由：流程列表在 /pipelines，/ 为概览）——
  await page.goto(`${base}/pipelines`)
  const card = page.getByTestId('pipeline-card')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText('demo')
  await expect(card.getByTestId('node-count')).toHaveText('3 个节点')
  await expect(card.getByTestId('target-tag')).toHaveText('claude-code')

  // —— 步骤 2：画布（插入节点 + 连线 + 保存）——
  await card.click()
  await expect(page.getByTestId('canvas-title')).toHaveText('demo')
  await page.getByTestId('mode-graph').click()
  await expect(page.locator('.vue-flow__node')).toHaveCount(3)

  // 插入即选中 → 右侧属性面板出现挤压画布区，fit-view 的初始视口不再适配
  // ——点击 Controls 的 fit-view 控件让全部节点回到可视区（真实 UI 操作）。
  // 注意：插入触发的 validate（防抖 500ms）响应到达时 ValidationPanel 撑开
  // 头部，画布整体下移——若拖拽中途发生会让鼠标坐标整体偏移、连线 drop 落
  // 空。先等首次 validate 响应落地再读 handle 坐标（模拟真实用户等界面稳定）。
  const firstValidate = page
    .waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/validate'), { timeout: 10_000 })
    .catch(() => null)
  await page.getByTestId('palette-item').first().click()
  const agentNode = page.locator('.vue-flow__node', { hasText: 'spec-writer' })
  await expect(agentNode).toHaveCount(1)
  await firstValidate
  await page.waitForTimeout(300)

  await page.locator('.vue-flow__controls-fitview').click()
  await page.waitForTimeout(400)

  // 连线：真实指针手势——agent 节点 source handle 拖到 finish 节点 target
  // handle（VueFlow 按 connectionRadius 做几何匹配，终点落在 handle 中心即命中）
  const sourceHandle = agentNode.locator('.vue-flow__handle.source')
  const targetHandle = page.locator('.vue-flow__node', { hasText: 'finish' }).locator('.vue-flow__handle.target')
  // VueFlow 连线 drop 依赖 pointerup 时 connectionRadius（flow 坐标 20，缩放后
  // 仅 ~8 屏幕像素）内的几何匹配——期间任何布局位移都会让 drop 落空。自愈式
  // 拖拽：读坐标 → 校验终点 elementFromPoint 确实命中 handle → 未命中则等待
  // 布局稳定后重读（上限 5 轮）；拖拽终点前小步进 + 停顿，确保最终 mousemove
  // 处理完毕再抬起。
  let connected = false
  for (let attempt = 0; attempt < 5 && !connected; attempt++) {
    const sourceBox = await sourceHandle.boundingBox()
    const targetBox = await targetHandle.boundingBox()
    if (sourceBox === null || targetBox === null) throw new Error('flow handles not visible')
    const sx = sourceBox.x + sourceBox.width / 2
    const sy = sourceBox.y + sourceBox.height / 2
    const tx = targetBox.x + targetBox.width / 2
    const ty = targetBox.y + targetBox.height / 2
    const hits = await page.evaluate(([sx2, sy2, tx2, ty2]) => {
      const isHandle = (x: number, y: number): boolean => {
        const el = document.elementFromPoint(x, y)
        return el !== null && el.classList.contains('vue-flow__handle')
      }
      return { source: isHandle(sx2, sy2), target: isHandle(tx2, ty2) }
    }, [sx, sy, tx, ty])
    if (!hits.source || !hits.target) {
      await page.waitForTimeout(300)
      continue
    }
    await page.mouse.move(sx, sy)
    await page.mouse.down()
    await page.mouse.move(sx + 15, sy, { steps: 3 })
    await page.mouse.move(tx, ty, { steps: 12 })
    await page.waitForTimeout(150)
    await page.mouse.up()
    await expect(page.locator('.vue-flow__edge')).toHaveCount(3, { timeout: 2_000 }).catch(() => {})
    connected = (await page.locator('.vue-flow__edge').count()) === 3
  }
  expect(connected).toBe(true)

  // 保存：门禁（validate 防抖通过）解除后点击，拦截 PUT 并断言落盘内容
  const saveButton = page.getByTestId('save')
  await expect(saveButton).toBeEnabled()
  const putPromise = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes('/api/pipelines/demo'))
  await saveButton.click()
  const put = await putPromise
  expect((await put.response())?.status()).toBe(200)
  await expect(page.getByTestId('save-message')).toHaveText('已保存')

  const saved = parseYaml(readFileSync(join(projectRoot, 'pipelines', 'demo.cf.yaml'), 'utf8')) as {
    name: string
    nodes: { id: string; type: string; template?: string }[]
    edges: [string, string][]
  }
  expect(saved.name).toBe('demo')
  expect(saved.nodes.map((n) => n.id)).toContain('spec-writer')
  expect(saved.edges).toContainEqual(['spec-writer', 'finish'])

  // —— 步骤 3：Deploy 抽屉（diff → confirm → 写盘）——
  await page.getByTestId('deploy-open').click()
  const drawer = page.getByTestId('deploy-drawer')
  await expect(drawer).toBeVisible()
  await expect(page.getByTestId('deploy-target')).toHaveCount(1)
  await expect(page.getByTestId('deploy-target')).toBeChecked()

  await page.getByTestId('deploy-diff').click()
  const plan = page.getByTestId('deploy-plan')
  await expect(plan).toHaveCount(1)
  await expect(plan).toContainText('claude-code')
  expect(await page.getByTestId('deploy-file').count()).toBeGreaterThan(0)
  await expect(page.getByTestId('deploy-line').first()).toBeVisible()

  const confirmCheckbox = page.getByTestId('deploy-confirm')
  await expect(confirmCheckbox).toBeVisible()
  await confirmCheckbox.click()
  const writeButton = page.getByTestId('deploy-confirm-write')
  await expect(writeButton).toBeEnabled()
  await writeButton.click()
  await expect(page.getByTestId('deploy-result')).toContainText('个文件')

  // 服务器侧断言：编译产物真实写入 tmp 项目（入口 command + 新增 agent）
  expect(existsSync(join(projectRoot, '.claude', 'commands', 'pipeline-demo.md'))).toBe(true)
  expect(existsSync(join(projectRoot, '.claude', 'agents', 'spec-writer.md'))).toBe(true)

  // —— 步骤 4：Sessions（直写 JSONL → chokidar → SSE 状态色）——
  await page.goto(`${base}/sessions`)
  await expect(page.getByTestId('session-row')).toHaveCount(0)

  const sessionFile = join(projectRoot, '.caesarflow', 'sessions', 'e2e-smoke-1.jsonl')
  writeFileSync(sessionFile, [
    JSON.stringify({ ts: Date.now(), event: 'session_start', pipeline: 'demo', cli: 'claude-code' }),
    JSON.stringify({ ts: Date.now(), event: 'node_start', node: 'start' }),
  ].join('\n') + '\n')

  // chokidar 增量摄取有 awaitWriteFinish 延迟——先轮询 server 确认聚合完成，
  // 再刷新 UI（会话列表为挂载时一次性拉取，无自动刷新）
  await expect.poll(async () => {
    const res = await page.request.get(`${base}/api/sessions`)
    return ((await res.json()) as unknown[]).length
  }, { timeout: 10_000 }).toBe(1)
  await page.reload()
  const sessionRow = page.getByTestId('session-row')
  await expect(sessionRow).toHaveCount(1)
  await expect(sessionRow).toContainText('demo')
  await expect(sessionRow.getByTestId('cli-badge')).toHaveText('claude-code')

  await sessionRow.click()
  const startNode = page.locator('.vue-flow__node', { hasText: 'start' })
  await expect(startNode).toHaveCount(1)
  const startNodeBody = startNode.locator('[data-testid="cf-node"]')
  await expect(startNodeBody).toHaveClass(/status-running/)

  // 追加 node_done → SSE 帧推送 → 节点 5s 内翻绿（真实 chokidar→store→SSE 链路）
  appendFileSync(sessionFile, `${JSON.stringify({ ts: Date.now(), event: 'node_done', node: 'start' })}\n`)
  await expect(startNodeBody).toHaveClass(/status-done/, { timeout: 5000 })
  await expect(page.locator('[data-testid="event-badge"][data-kind="node_done"]')).toBeVisible({ timeout: 5000 })

  // —— 步骤 5：全程无未捕获页面错误 ——
  expect(pageErrors).toEqual([])
})
