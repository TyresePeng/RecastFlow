import { appendFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

test('opens a session deep link and streams recorded facts without fetching a pipeline graph', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const path = join(process.env.CAESARFLOW_E2E_PROJECT!, '.caesarflow/sessions/session-facts.jsonl')
  const requests: string[] = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  const event = (data: Record<string, unknown>) => JSON.stringify({ ts: Date.now(), ...data }) + '\n'

  writeFileSync(path, event({ event: 'session_start', pipeline: 'demo', cli: 'claude-code' }) +
    event({ event: 'node_start', node: 'review' }))
  try {
    await expect.poll(async () => (await page.request.get(`${base}/api/sessions/session-facts`)).status()).toBe(200)
    await page.goto(`${base}/sessions/session-facts`)
    const facts = page.getByTestId('session-relationships')
    await expect(facts).toContainText('历史记录声明的流水线：demo')
    await expect(facts.getByRole('button', { name: 'review' })).toBeVisible()
    await expect(page.getByTestId('cf-node')).toHaveCount(0)
    await expect(page.getByTestId('capture-button')).toHaveCount(0)
    appendFileSync(path, event({ event: 'tool_start', tool: 'Read', path: 'docs/example.md' }))
    await expect(page.getByTestId('timeline-row').filter({ hasText: 'docs/example.md' })).toBeVisible()
    await facts.getByRole('button', { name: 'review' }).click()
    await expect(page.getByTestId('timeline-row')).toHaveCount(1)
    expect(requests.filter(url => url.startsWith('/api/pipelines'))).toEqual([])
  } finally {
    rmSync(path, { force: true })
  }
})
