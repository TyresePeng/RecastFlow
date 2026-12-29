import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { compilePipelineManifest, formatPipelineManifest } from '@recastflow/core'
import { expect, test } from '@playwright/test'

test('previews and deploys a project-owned manifest without modifying the workflow source', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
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
  const topology = page.getByRole('heading', { name: '流程拓扑' })
  await expect(page.getByRole('button', { name: '预览部署' })).toBeInViewport({ ratio: 1 })
  const configuration = page.getByRole('heading', { name: '部署到 CLI' })
  const [configBox, topologyBox] = await Promise.all([configuration.boundingBox(), topology.boundingBox()])
  expect(configBox!.x).toBeGreaterThan(topologyBox!.x)
  expect(Math.abs(configBox!.y - topologyBox!.y)).toBeLessThan(Math.max(configBox!.height, topologyBox!.height))
  await expect(page.getByRole('button', { name: /新建|保存|删除|导入/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '开始托管运行' })).toHaveCount(0)
  await page.getByRole('button', { name: '预览部署' }).click()
  await page.getByTestId('deploy-diff').click()
  await expect(page.getByTestId('deploy-plan')).toHaveCount(1)
  expect(existsSync(join(root, '.claude/commands/pipeline-demo.md'))).toBe(false)
  await page.getByTestId('deploy-confirm').check()
  await page.getByTestId('deploy-confirm-write').click()
  await expect(page.getByTestId('deploy-result')).toHaveCount(1)
  await page.getByTestId('deploy-close').click()

  expect(readFileSync(sourceFile)).toEqual(source)
  expect(readFileSync(manifestFile)).toEqual(compiled)
  expect(errors).toEqual([])
})

test('puts deployment before the topology on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${process.env.CAESARFLOW_E2E_BASE!}/pipelines/demo`)
  const launch = page.getByRole('button', { name: '预览部署' })
  const topology = page.getByRole('heading', { name: '流程拓扑' })
  await expect(launch).toBeVisible()
  await expect(topology).toBeVisible()
  expect((await launch.boundingBox())!.y).toBeLessThan((await topology.boundingBox())!.y)
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
})

test('puts the available deployment action first for a deploy-only pipeline on mobile', async ({ page }) => {
  const file = join(process.env.CAESARFLOW_E2E_PROJECT!, 'pipelines/generated/deployment-only.manifest.json')
  writeFileSync(file, formatPipelineManifest(compilePipelineManifest({
    apiVersion: 'caesarflow/v1', name: 'deployment-only', targets: ['claude-code'], maxParallel: 2,
    nodes: [{ id: 'check', type: 'command', command: 'echo check' }],
  })))
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${process.env.CAESARFLOW_E2E_BASE!}/pipelines/deployment-only`)
    const deploy = page.getByRole('button', { name: '预览部署' })
    const topology = page.getByRole('heading', { name: '流程拓扑' })
    await expect(deploy).toBeInViewport({ ratio: 1 })
    expect((await deploy.boundingBox())!.y).toBeLessThan((await topology.boundingBox())!.y)
    await expect(page.getByRole('button', { name: '开始托管运行' })).toHaveCount(0)
  } finally {
    rmSync(file, { force: true })
  }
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
    await page.getByRole('button', { name: '预览部署' }).click()
    const preview = page.waitForRequest(request => request.url().includes('/api/') && request.url().includes('/diff'))
    await page.getByTestId('deploy-diff').click()
    expect(new URL((await preview).url()).searchParams.get('projectId')).toBe(basename(root))
    await expect(page.getByTestId('deploy-plan')).toBeVisible()
  } finally {
    rmSync(other, { force: true })
    await page.request.post(`${base}/api/projects/${encodeURIComponent(basename(root))}/activate`)
  }
})

test('browses a built-in template and applies it only to the selected project before deployment', async ({ page }) => {
  const base = process.env.CAESARFLOW_E2E_BASE!
  const root = process.env.CAESARFLOW_E2E_PROJECT!
  const source = join(root, 'project-b/pipelines/bugfix.cf.yaml')
  const manifest = join(root, 'project-b/pipelines/generated/bugfix.manifest.json')
  const deployed = join(root, 'project-b/.opencode/commands/pipeline-bugfix.md')
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${base}/pipelines`)
    await page.getByRole('link', { name: '内置模板' }).click()
    for (const name of ['feature-dev', 'bugfix', 'refactor', 'role-pack']) {
      await expect(page.getByRole('link', { name })).toBeVisible()
    }
    await page.getByRole('link', { name: 'bugfix' }).click()
    await expect(page.getByRole('heading', { name: 'bugfix' })).toBeVisible()
    await expect(page.getByTestId('cf-node')).toHaveCount(4)
    expect(await page.getByRole('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const apply = page.getByRole('button', { name: '应用到项目' })
    await expect(apply).toBeDisabled()
    await page.getByRole('combobox', { name: '目标项目' }).click()
    await page.getByRole('option', { name: 'project-b', exact: true }).click()
    await expect(apply).toBeEnabled()
    expect(existsSync(source)).toBe(false)
    await apply.click()
    await expect(page).toHaveURL(/\/pipelines\/bugfix\?projectId=project-b$/)
    await expect(page.getByTestId('app-toasts')).toContainText('模板已添加并编译')
    expect(existsSync(source)).toBe(true)
    expect(existsSync(manifest)).toBe(true)
    expect(existsSync(join(root, 'pipelines/bugfix.cf.yaml'))).toBe(false)
    expect(existsSync(deployed)).toBe(false)
    await page.getByRole('button', { name: '预览部署' }).click()
    await page.getByTestId('deploy-diff').click()
    await expect(page.getByTestId('deploy-plan').first()).toBeVisible()
    expect(existsSync(deployed)).toBe(false)
    await page.getByTestId('deploy-close').click()
    await page.getByRole('link', { name: '返回目录' }).click()
    await expect(page.getByRole('link', { name: 'bugfix' })).toBeVisible()
  } finally {
    rmSync(source, { force: true })
    rmSync(manifest, { force: true })
  }
})
