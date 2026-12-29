import { appendFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

test('shows a live observed node graph without fetching a pipeline definition', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const path = join(process.env.CAESARFLOW_E2E_PROJECT!, '.caesarflow/sessions/session-facts.jsonl')
  const requests: string[] = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  const event = (data: Record<string, unknown>) => JSON.stringify({ ts: Date.now(), ...data }) + '\n'

  writeFileSync(path, event({ event: 'session_start', pipeline: 'demo', cli: 'claude-code' }) +
    event({ event: 'node_start', node: 'review' }))
  try {
    await expect.poll(async () => (await page.request.get(`${base}/api/sessions/session-facts`)).status()).toBe(200)
    await page.goto(base)
    await expect(page).toHaveURL(/\/sessions$/)
    await page.setViewportSize({ width: 1440, height: 960 })
    const list = page.getByRole('region', { name: '会话列表' })
    const main = page.getByRole('main')
    await expect(list.getByRole('combobox', { name: '按状态过滤' })).toBeVisible()
    expect((await list.boundingBox())!.width).toBeGreaterThan((await main.boundingBox())!.width * 0.8)
    await page.getByRole('searchbox', { name: '按关键字过滤会话' }).fill('session-facts')
    await page.getByTestId('session-row').filter({ hasText: 'session-facts' }).click()
    const detail = page.getByRole('region', { name: '会话详情' })
    await expect(detail).toBeVisible()
    expect((await detail.boundingBox())!.y).toBeGreaterThan((await list.boundingBox())!.y + (await list.boundingBox())!.height)
    await expect(page.getByRole('searchbox', { name: '按关键字过滤会话' })).toHaveValue('session-facts')
    await expect(page.getByTestId('session-token-usage')).toContainText('未采集')
    const facts = page.getByTestId('session-relationships')
    await expect(facts).toContainText('历史记录声明的流水线：demo')
    const graph = facts.getByTestId('session-observed-graph')
    const node = graph.getByRole('button', { name: /review/ })
    await expect(node).toBeVisible()
    await expect(node).toHaveAttribute('data-status', 'running')
    await expect(graph.locator('.vue-flow__edge-path').first()).toHaveCSS('stroke-dasharray', '5px, 5px')
    await expect(page.getByTestId('capture-button')).toHaveCount(0)
    appendFileSync(path, event({ event: 'tool_start', tool: 'Read', path: 'docs/example.md' }))
    await expect(page.getByTestId('timeline-row').filter({ hasText: 'docs/example.md' })).toBeVisible()
    await node.click()
    await expect(page.getByTestId('timeline-row')).toHaveCount(1)
    appendFileSync(path, event({ event: 'node_done', node: 'review' }) + event({ event: 'node_start', node: 'verify' }))
    await expect(node).toHaveAttribute('data-status', 'done')
    await expect(graph.getByRole('button', { name: /verify/ })).toBeVisible()
    await expect(graph.locator('.vue-flow__edge-path').nth(1)).toHaveAttribute('sourcePosition', 'right')
    await expect(page.getByTestId('timeline-row')).toHaveCount(2)
    appendFileSync(path, event({ event: 'token_usage', usageId: 'turn-1', model: 'model-observed', tokens: { input: 15, output: 4, cacheRead: 0, cacheWrite: 0 } }))
    await expect(page.getByTestId('session-token-usage')).toContainText('19 Token')
    await expect(page.getByTestId('session-models')).toContainText('model-observed')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByTestId('session-list-back').click()
    const row = page.getByTestId('session-row').filter({ hasText: 'session-facts' })
    await expect(row).toBeFocused()
    await row.press('Enter')
    await expect(page.getByRole('heading', { name: 'session-facts' })).toBeFocused()
    expect(requests.filter(url => url.startsWith('/api/pipelines'))).toEqual([])
  } finally {
    rmSync(path, { force: true })
  }
})

test('keeps a live graph in view on a narrow screen while the timeline follows new records', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const path = join(process.env.CAESARFLOW_E2E_PROJECT!, '.caesarflow/sessions/session-live-graph.jsonl')
  const event = (data: Record<string, unknown>) => JSON.stringify({ ts: Date.now(), ...data }) + '\n'
  const tool = (i: number) => event({ event: 'tool_start', tool: 'Read', path: `docs/example-${i}.md` })
  writeFileSync(path, event({ event: 'session_start', pipeline: '', cli: 'claude-code' }) +
    Array.from({ length: 30 }, (_, i) => tool(i)).join(''))
  try {
    await page.setViewportSize({ width: 390, height: 650 })
    await page.goto(`${base}/sessions`)
    await page.getByTestId('session-row').filter({ hasText: 'session-live-graph' }).click()
    const heading = page.getByRole('heading', { name: 'session-live-graph' })
    const timeline = page.getByTestId('session-timeline')
    const graph = page.getByTestId('session-observed-graph')
    await expect(graph).toContainText('暂无节点事件')
    await expect(heading).toBeInViewport()
    await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)

    const mainNode = graph.getByRole('button', { name: '主会话：查看全部事件' })
    const fit = graph.getByRole('button', { name: '适应画布' })
    await fit.focus()
    await fit.press('Tab')
    await expect(mainNode).toBeFocused()
    const mainY = (await mainNode.boundingBox())!.y
    appendFileSync(path, event({ event: 'node_start', node: 'review' }))
    const review = graph.getByRole('button', { name: 'review' })
    await expect(review).toBeInViewport({ ratio: 0.95 })
    await expect(mainNode).toBeInViewport({ ratio: 0.95 })
    await expect(mainNode).toBeFocused()
    // New events must not scroll the outer workbench toward the timeline.
    expect(Math.abs((await mainNode.boundingBox())!.y - mainY)).toBeLessThan(48)
    await expect.poll(() => timeline.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)

    await review.click()
    await expect(timeline.getByTestId('timeline-filter')).toContainText('review')
    writeFileSync(path, event({ event: 'session_start', pipeline: '', cli: 'claude-code' }) + event({ event: 'node_start', node: 'verify' }))
    await expect(review).toHaveCount(0)
    await expect(timeline.getByTestId('timeline-filter')).toHaveCount(0)
  } finally {
    rmSync(path, { force: true })
  }
})

test.describe('timeline dates', () => {
  test.use({ timezoneId: 'Asia/Shanghai', viewport: { width: 390, height: 844 } })

  test('shows full local dates for events on either side of midnight', async ({ page }) => {
    const base = process.env.CAESARFLOW_E2E_BASE!
    const path = join(process.env.CAESARFLOW_E2E_PROJECT!, '.caesarflow/sessions/session-midnight.jsonl')
    const before = '2026-01-15T15:59:58.000Z'
    const after = '2026-01-15T16:00:03.000Z'
    writeFileSync(path, [
      { ts: Date.parse(before), event: 'session_start', pipeline: '', cli: 'opencode' },
      { ts: Date.parse(after), event: 'tool_start', tool: 'Read', path: 'src/check-local-date.ts' },
    ].map(record => `${JSON.stringify(record)}\n`).join(''))
    try {
      await expect.poll(async () => (await page.request.get(`${base}/api/sessions/session-midnight`)).status()).toBe(200)
      await page.goto(`${base}/sessions/session-midnight`)
      const times = page.getByTestId('timeline-ts')
      await expect(times).toHaveText(['2026-01-15 23:59:58', '2026-01-16 00:00:03'])
      await expect(times.first()).toHaveAttribute('datetime', before)
      await expect(times.last()).toHaveAttribute('datetime', after)
      const timeline = page.getByTestId('session-timeline')
      expect(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    } finally {
      rmSync(path, { force: true })
    }
  })
})
