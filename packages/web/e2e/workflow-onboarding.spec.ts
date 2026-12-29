import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { buildServer } from '@recastflow/server/server'

test('retired run links lead to the project catalog without invoking managed runs', async ({ page }) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'recastflow-first-run-'))
  const dataRoot = join(sandbox, 'data')
  const projectName = '同名项目'.repeat(16)
  for (const id of ['with-source', 'empty']) {
    const root = join(sandbox, id)
    const directory = join(dataRoot, 'projects', id)
    mkdirSync(join(directory, 'sessions'), { recursive: true })
    mkdirSync(join(root, 'pipelines'), { recursive: true })
    writeFileSync(join(directory, 'project.json'), JSON.stringify({
      id, root, name: projectName, cli: 'opencode', createdAt: 0, updatedAt: 0,
    }))
  }
  const source = join(sandbox, 'with-source', 'pipelines', 'custom.pipeline.ts')
  writeFileSync(source, 'throw new Error("catalog must never execute a source file")\n')
  const app = buildServer({ dataRoot, installedSkillsHome: join(sandbox, 'cli-home'), deployRoot: join(sandbox, 'cli-home'), webDist: fileURLToPath(new URL('../dist', import.meta.url)) })

  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 })
    const ambiguousRequests: string[] = []
    page.on('request', request => {
      const { pathname, search } = new URL(request.url())
      if (pathname.startsWith('/api/runs') || pathname.startsWith('/api/demo') || (pathname === '/api/pipelines' && !search)) ambiguousRequests.push(request.url())
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${base}/runs/demo/stale-id`)
    await expect(page.getByRole('heading', { name: '网页托管运行已停用' })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '主导航' }).getByText('托管运行')).toHaveCount(0)
    await page.getByRole('link', { name: '打开流水线' }).click()
    await expect(page.getByText('先选择一个项目')).toBeVisible()
    const picker = page.getByRole('main').getByRole('combobox', { name: '项目' })
    await picker.press('ArrowDown')
    await page.getByRole('option', { name: /with-source$/ }).focus()
    await page.getByRole('option', { name: /with-source$/ }).press('Enter')
    await expect(picker).toBeFocused()
    await expect(page).toHaveURL(/\/pipelines\?projectId=with-source$/)
    await expect(page.getByText('项目有流水线源码，尚未编译')).toBeVisible()
    await expect(page.getByText('recastflow compile', { exact: true })).toBeVisible()
    await picker.click()
    await page.getByRole('option', { name: /empty$/ }).click()
    await expect(page.getByText('项目还没有流水线')).toBeVisible()
    await expect(page.getByText('recastflow init', { exact: true })).toBeVisible()
    expect(await page.getByRole('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

    await expect(page.getByRole('link', { name: '体验审批演示' })).toHaveCount(0)
    await page.goto(`${base}/sessions?tab=tokens&projectId=empty`)
    await expect(page).toHaveURL(/\/usage\?projectId=empty$/)
    await expect(page.getByRole('heading', { name: '用量', exact: true })).toBeVisible()
    expect(ambiguousRequests).toEqual([])
  } finally {
    await page.close()
    app.server.closeAllConnections()
    await app.close()
    rmSync(sandbox, { recursive: true, force: true })
  }
})
