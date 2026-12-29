import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { buildServer } from '@recastflow/server/server'

test('merges library and installed skills without granting management actions to installed-only rows', async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), 'rf-installed-skills-e2e-'))
  const home = join(root, 'home')
  function seed(folder: string, name: string) {
    const dir = join(home, folder, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Example installed skill\n---\n# ${folder} instructions\n\nFollow the installed skill instructions.\n`)
  }
  seed('.claude/skills', 'shared-skill')
  seed('.config/opencode/skills', 'shared-skill')
  seed('.config/opencode/skills', 'opencode-only')
  seed('.config/opencode/skills', 'git-workflow')
  const dataRoot = join(root, 'data')
  const library = join(dataRoot, 'skills', 'shared-skill')
  mkdirSync(library, { recursive: true })
  writeFileSync(join(library, 'SKILL.md'), '---\nname: shared-skill\ndescription: Managed description\n---\nLibrary body\n')
  const app = buildServer({ dataRoot, installedSkillsHome: home, deployRoot: join(root, 'deployment'),
    webDist: fileURLToPath(new URL('../dist', import.meta.url)) })
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 })
    await page.goto(`${base}/skills`)
    const rows = page.getByTestId('skill-card')
    const shared = rows.filter({ has: page.getByRole('button', { name: 'shared-skill', exact: true }) })
    await expect(shared).toHaveCount(1)
    await expect(shared.getByText(/Managed description/)).toBeVisible()
    await expect(shared.getByText('Claude Code', { exact: true })).toBeVisible()
    await expect(shared.getByText('OpenCode', { exact: true })).toBeVisible()
    await expect(shared.getByTestId('skill-edit')).toBeVisible()
    await shared.getByTestId('skill-toggle').click()
    await expect(shared.getByTestId('skill-disabled-badge')).toBeVisible()
    await expect(shared.getByTestId('skill-toggle')).toHaveText('启用')
    const inventory = page.waitForResponse('**/api/installed-skills')
    await page.getByRole('button', { name: '刷新本机安装' }).click()
    await inventory
    await expect(page.getByRole('button', { name: '刷新本机安装' })).toBeEnabled()
    await expect(shared.getByTestId('skill-disabled-badge')).toBeVisible()
    await shared.getByTestId('skill-toggle').click()
    await expect(shared.getByTestId('skill-disabled-badge')).toHaveCount(0)
    const builtin = rows.filter({ has: page.getByRole('button', { name: 'git-workflow', exact: true }) })
    await expect(builtin.getByTestId('skill-category-edit')).toBeVisible()
    await expect(builtin.getByTestId('skill-view')).toHaveCount(1)
    const installed = rows.filter({ has: page.getByRole('button', { name: 'opencode-only', exact: true }) })
    await expect(installed.getByTestId('skill-source')).toHaveText('本机安装')
    await expect(installed.getByRole('checkbox')).toHaveCount(0)
    await expect(installed.getByRole('button', { name: /编辑|部署|删除/ })).toHaveCount(0)
    await installed.getByTestId('skill-category-edit').click()
    await installed.getByTestId('skill-category-input').fill('本机工具')
    await installed.getByTestId('skill-category-save').click()
    await expect(installed.getByTestId('skill-category')).toHaveText('本机工具')
    await page.reload()
    await page.getByTestId('skill-filter-category').getByText('本机工具', { exact: true }).click()
    await expect(rows).toHaveCount(1)
    await expect(installed.getByTestId('skill-category')).toHaveText('本机工具')
    await page.getByTestId('skill-filter-category').getByText('全部', { exact: true }).click()
    await expect(installed.getByText(/Follow the installed skill instructions/)).toBeVisible()
    await installed.getByRole('button', { name: '查看', exact: true }).click()
    const locations = page.getByRole('dialog', { name: '技能预览 opencode-only' })
    await expect(locations.getByRole('heading', { name: '.config/opencode/skills instructions' })).toBeVisible()
    await expect(locations.getByRole('combobox', { name: '版本' })).toHaveCount(0)
    await expect(locations.getByTestId('skill-viewer-path')).toHaveText(join(home, '.config', 'opencode', 'skills', 'opencode-only', 'SKILL.md'))
    await locations.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(shared.getByRole('button', { name: '本机内容', exact: true })).toHaveCount(0)
    await shared.getByTestId('skill-view').click()
    const sharedPreview = page.getByRole('dialog', { name: '技能预览 shared-skill' })
    const libraryBody = sharedPreview.getByText('Library body', { exact: true })
    await expect(libraryBody).toBeVisible()
    await expect(sharedPreview.getByTestId('skill-viewer-path')).toHaveCount(0)
    const versions = sharedPreview.getByRole('combobox', { name: '版本' })
    await expect(versions.locator('option')).toHaveCount(3)
    await versions.selectOption({ label: 'Claude Code · 用户级' })
    await expect(sharedPreview.getByRole('heading', { name: '.claude/skills instructions' })).toBeVisible()
    await versions.selectOption({ label: 'OpenCode · 用户级' })
    await expect(sharedPreview.getByRole('heading', { name: '.config/opencode/skills instructions' })).toBeVisible()
    await expect(sharedPreview.getByTestId('skill-viewer-path')).toHaveText(join(home, '.config', 'opencode', 'skills', 'shared-skill', 'SKILL.md'))
    await versions.selectOption({ label: '库内版本' })
    await expect(libraryBody).toBeVisible()
    await expect(sharedPreview.getByTestId('skill-viewer-path')).toHaveCount(0)
    let release = () => {}
    const delayed = new Promise<void>(resolve => { release = resolve })
    const details = '**/api/installed-skills/detail?*'
    await page.route(details, async route => {
      await delayed
      await route.continue()
    }, { times: 1 })
    try {
      const started = page.waitForRequest(details)
      await versions.selectOption({ label: 'Claude Code · 用户级' })
      await started
      await versions.selectOption({ label: '库内版本' })
      await expect(libraryBody).toBeVisible()
      const finished = page.waitForEvent('requestfinished', request => request.url().includes('/api/installed-skills/detail?'))
      release()
      await finished
      await expect(libraryBody).toBeVisible()
    } finally {
      release()
    }
    await sharedPreview.getByRole('button', { name: '关闭', exact: true }).click()
    await page.getByTestId('skill-search').fill('new-skill')
    await expect(page.getByTestId('skills-filter-empty')).toBeVisible()
    seed('.config/opencode/skills', 'new-skill')
    await page.getByRole('button', { name: '刷新本机安装' }).click()
    await expect(page.getByText('new-skill', { exact: true })).toBeVisible()
    await page.goto(`${base}/skills?view=installed`)
    await expect(installed).toHaveCount(1)
    await expect(shared).toHaveCount(1)
    await expect(page.getByRole('button', { name: '库内技能', exact: true })).toHaveCount(0)
  } finally {
    await page.close()
    app.server.closeAllConnections()
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})
