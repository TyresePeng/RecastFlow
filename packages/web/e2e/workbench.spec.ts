import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE}/overview`)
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

test('finds, previews and deploys a saved conversation skill to both project hosts', async ({ page }) => {
  const root = process.env.CAESARFLOW_E2E_PROJECT!
  const name = 'conversation-checklist'
  const directory = join(root, 'skills', name)
  const other = join(root, 'skills', 'conversation-unselected')
  const artifacts = ['.claude', '.opencode'].map(host => join(root, host, 'skills', name))
  const title = '从会话生成 Skill'
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE}/skills`)
  const entry = page.getByRole('button', { name: title })
  await expect(entry).toBeVisible()
  await entry.click()
  const guide = page.getByRole('dialog', { name: title })
  await expect(guide).toContainText('recastflow context-to-skill install')
  await expect(guide).toContainText('/context-to-skill')
  await expect(guide).toContainText('@context-to-skill')
  await expect(guide).toContainText('原来的对话')
  await expect(guide).toContainText('skills/<名称>/SKILL.md')
  expect(await guide.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  try {
    // A native CLI writes this file after the user's review; simulate only that boundary.
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'SKILL.md'), '---\nname: conversation-checklist\ndescription: A saved conversation skill\n---\n\n# Release checklist from the conversation\n')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'SKILL.md'), '# Unselected skill\n')
    await guide.getByRole('button', { name: '刷新技能列表' }).click()
    await expect(guide).toBeHidden()
    await expect(entry).toBeFocused()
    await page.getByTestId('skill-search').fill(name)
    const row = page.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) })
    await row.getByRole('button', { name: '查看' }).click()
    await expect(page.getByText('Release checklist from the conversation', { exact: true })).toBeVisible()
    await page.getByRole('dialog', { name: `技能预览 ${name}` }).getByRole('button', { name: '关闭', exact: true }).click()
    await row.getByTestId('skill-row-deploy').click()
    const deploy = page.getByRole('dialog', { name: '部署单个技能' })
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/api/skills/${name}/deploy`))
    await deploy.getByTestId('skill-deploy-button').click()
    expect((await response).status()).toBe(200)
    await expect(deploy.getByTestId('skill-deploy-result')).toHaveCount(2)
    for (const dir of artifacts) expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('Release checklist from the conversation')
    for (const host of ['.claude', '.opencode']) expect(existsSync(join(root, host, 'skills/conversation-unselected/SKILL.md'))).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
    for (const dir of artifacts) rmSync(dir, { recursive: true, force: true })
  }
})
