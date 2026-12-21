import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expect, test } from '@playwright/test'

test('previews project-owned deployment and runs declared inputs against a pinned manifest', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const root = process.env.CAESARFLOW_E2E_PROJECT!
  const sourceFile = join(root, 'pipelines/demo.cf.yaml')
  const manifestFile = join(root, 'pipelines/generated/demo.manifest.json')
  const source = readFileSync(sourceFile)
  const compiled = readFileSync(manifestFile)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))

  await page.goto(`${base}/pipelines`)
  await page.getByRole('link', { name: 'demo', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'demo', exact: true })).toBeVisible()
  await expect(page.getByTestId('cf-node')).toHaveCount(3)
  await expect(page.getByTestId('cf-node').first()).toBeInViewport()
  await expect(page.getByRole('button', { name: /新建|保存|删除|导入/ })).toHaveCount(0)
  await page.getByRole('button', { name: '预览部署' }).click()
  await page.getByTestId('deploy-diff').click()
  await expect(page.getByTestId('deploy-plan')).toHaveCount(1)
  expect(existsSync(join(root, '.claude/commands/pipeline-demo.md'))).toBe(false)
  await page.getByTestId('deploy-confirm').check()
  await page.getByTestId('deploy-confirm-write').click()
  await expect(page.getByTestId('deploy-result')).toHaveCount(1)
  await page.getByTestId('deploy-close').click()

  await page.getByRole('textbox', { name: /subject/ }).fill('review docs')
  await page.getByRole('button', { name: '开始托管运行' }).click()
  await expect(page).toHaveURL(/\/runs\/[0-9a-f-]+/)
  await expect(page.getByRole('button', { name: '批准' })).toBeVisible()
  const runUrl = new URL(page.url())
  const detail = await (await page.request.get(`${base}/api${runUrl.pathname}${runUrl.search}`)).json()
  expect(detail.inputs).toEqual({ subject: 'review docs' })
  expect(readFileSync(sourceFile)).toEqual(source)
  expect(readFileSync(manifestFile)).toEqual(compiled)

  rmSync(manifestFile)
  try {
    await page.reload()
    const graph = page.getByTestId('managed-run-graph')
    await expect(graph.getByTestId('cf-node')).toHaveCount(3)
    await expect(graph.getByTestId('cf-node').first()).toBeInViewport()
    await page.getByRole('button', { name: '批准' }).click()
    await expect(page.getByText('finish：succeeded')).toBeVisible()
    await page.getByRole('link', { name: '返回运行历史' }).click()
    await expect(page.getByRole('link', { name: /demo · succeeded/ })).toHaveCount(1)
  } finally {
    writeFileSync(manifestFile, compiled)
  }
  expect(errors).toEqual([])
})

test('keeps a direct catalog detail bound to its project after another client changes the active root', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const root = process.env.CAESARFLOW_E2E_PROJECT!
  const other = join(root, 'project-b/pipelines/generated/demo.manifest.json')
  writeFileSync(other, readFileSync(join(root, 'pipelines/generated/demo.manifest.json')))
  try {
    await page.goto(`${base}/pipelines/demo`)
    await expect(page.getByRole('heading', { name: 'demo', exact: true })).toBeVisible()
    expect((await page.request.post(`${base}/api/projects/project-b/activate`)).ok()).toBe(true)
    await page.getByRole('textbox', { name: /subject/ }).fill('bound to the original project')
    await page.getByRole('button', { name: '开始托管运行' }).click()
    await expect(page.getByRole('button', { name: '批准' })).toBeVisible()
    const runUrl = new URL(page.url())
    expect(runUrl.searchParams.get('projectId')).toBe(basename(root))
    expect((await (await page.request.get(`${base}/api${runUrl.pathname}${runUrl.search}`)).json()).projectRoot).toBe(root)
    await page.getByRole('button', { name: '取消运行' }).click()
    await expect(page.getByRole('button', { name: '批准' })).toHaveCount(0)
  } finally {
    rmSync(other, { force: true })
    await page.request.post(`${base}/api/projects/${encodeURIComponent(basename(root))}/activate`)
  }
})
