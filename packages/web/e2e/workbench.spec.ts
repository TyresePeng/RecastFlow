import { expect, test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

test('skill trend shows daily counts and supports keyboard navigation', async ({ page }) => {
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  await page.route('**/api/health', route => route.fulfill({ json: { ok: true, scope: 'global' } }))
  await page.route('**/api/skill-usage*', route => route.fulfill({ json: {
    daily: { [today]: 5, [yesterday]: 2 },
    skills: [
      { name: 'writing-plans', calls: 4, confirmedLoads: 0, daily: { [today]: 4 }, sessions: [] },
      { name: 'brainstorming', calls: 3, confirmedLoads: 0, daily: { [today]: 1, [yesterday]: 2 }, sessions: [] },
    ],
  } }))
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE}/`)
  const panel = page.getByRole('region', { name: '技能使用统计' })
  const current = panel.getByRole('button', { name: `${today}（UTC）：4 次调用` })
  await current.hover()
  await expect(panel.getByTestId('skill-day-value')).toHaveText('4 次调用')
  await current.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(panel.getByRole('button', { name: `${yesterday}（UTC）：0 次调用` })).toBeFocused()
  await expect(panel.getByTestId('skill-day-value')).toHaveText('0 次调用')
})

test('selects a session filter with the keyboard on a narrow dark screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE}/sessions`)
  const status = page.getByRole('combobox', { name: '按状态过滤' })
  await status.press('Enter')
  const options = page.getByRole('listbox')
  await expect(options).toBeVisible()
  const bounds = (await options.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
  await page.keyboard.press('End')
  await expect(options.getByRole('option', { name: '未知' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/status=unknown/)
  await expect(status).toBeFocused()
  await status.press('Enter')
  await page.keyboard.press('Escape')
  await expect(options).toBeHidden()
  await expect(status).toBeFocused()
})

test('creates skills in a dialog and deploys a selection to one CLI', async ({ page }) => {
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE}/skills`)
  for (const name of ['batch-first', 'batch-second', 'batch-untouched']) {
    await page.getByTestId('skill-create-open').click()
    const dialog = page.getByRole('dialog', { name: '新建技能' })
    await dialog.getByLabel('技能名').fill(name)
    await dialog.getByLabel('技能正文').fill(`---\nname: ${name}\ndescription: Browser test\n---\n# Skill`)
    await dialog.getByRole('button', { name: '创建技能' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await page.getByTestId('skill-import-open').click()
  await expect(page.getByRole('dialog', { name: '从 GitHub 导入技能' }).getByLabel('GitHub 仓库地址')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('checkbox', { name: '选择 batch-first', exact: true }).check()
  await page.getByRole('checkbox', { name: '选择 batch-second', exact: true }).check()
  await page.getByTestId('skill-deploy-selected').click()
  const deploy = page.getByRole('dialog', { name: '部署所选技能' })
  await expect(deploy.getByRole('list', { name: '所选技能' })).not.toContainText('batch-untouched')
  await deploy.getByRole('button', { name: 'opencode', exact: true }).click()
  await deploy.getByRole('button', { name: '部署 2 个技能' }).click()
  await expect(deploy.getByTestId('skill-deploy-result')).toContainText('claude-code')
  const root = process.env.CAESARFLOW_E2E_PROJECT!
  expect(existsSync(join(root, '.claude/skills/batch-first/SKILL.md'))).toBe(true)
  expect(existsSync(join(root, '.claude/skills/batch-second/SKILL.md'))).toBe(true)
  expect(existsSync(join(root, '.claude/skills/batch-untouched/SKILL.md'))).toBe(false)
})
