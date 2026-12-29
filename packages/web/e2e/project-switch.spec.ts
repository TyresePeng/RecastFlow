/**
 * 项目切换冒烟（Plan 5 Task 5）：global-setup 经 buildServer 的 projects
 * 选项注册了第二项目根（project-b，含 pipelines/beta.cf.yaml）——多根下
 * 切换器出现（>1 根），选择后流水线列表切到新根（beta 卡片出现、demo
 * 消失），切回主根后列表还原（App epoch → router-view remount → 重拉）。
 * 全程收集 pageerror。
 *
 * 收尾切回主根保证用例顺序无关（smoke 依赖主根 demo 与干净会话列表）。
 */
import { expect, test } from '@playwright/test'
import { basename } from 'node:path'

/** globalSetup 注入的环境变量读取；缺失即配置错误，直接报错而非静默走错端口。 */
function env(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set — playwright globalSetup must run first`)
  }
  return value
}

test('project switcher swaps the pipeline list between registered roots', async ({ page }) => {
  // 切换是异步多步（activate → watcher/store 重建 → remount → 重拉），整
  // 用例放宽到 60s；单步断言 15s 已远超本地回环的实际耗时
  test.setTimeout(60_000)
  const base = env('CAESARFLOW_E2E_BASE')

  const pageErrors: Error[] = []
  page.on('pageerror', (e) => pageErrors.push(e))

  await page.goto(`${base}/pipelines`)
  const switcher = page.getByTestId('project-switcher')
  await expect(switcher).toBeVisible()
  // 两个根均含 pipelines/ → valid，选项文案即 id；主根恒在首位
  const mainId = await switcher.innerText()
  expect(mainId).not.toBe('project-b')

  // 主根列表：demo 卡片、无 beta
  const demo = page.getByRole('link', { name: 'demo', exact: true })
  const beta = page.getByRole('link', { name: 'beta', exact: true })
  await expect(demo).toBeVisible()

  // 切到 project-b → 列表换根：beta 出现、demo 消失
  let finishActivation!: () => void
  const activationReady = new Promise<void>(resolve => { finishActivation = resolve })
  await page.route('**/api/projects/project-b/activate', async route => {
    await activationReady
    await route.continue()
  })
  try {
    await switcher.press('ArrowDown')
    const search = page.getByRole('combobox', { name: '搜索项目' })
    await search.fill('project-b')
    await search.press('ArrowDown')
    await search.press('Enter')
    await expect(switcher).toBeDisabled()
  } finally {
    finishActivation()
  }
  try {
    await expect(beta).toBeVisible()
    await expect(demo).toHaveCount(0)
    await expect(switcher).toBeFocused()

    const workflowProject = page.getByRole('main').getByRole('combobox', { name: '项目', exact: true })
    await workflowProject.click()
    await page.getByRole('option', { name: mainId, exact: true }).click()
    await expect(demo).toBeVisible()
    await workflowProject.click()
    await page.getByRole('option', { name: /^当前项目/ }).click()
    await expect(page).toHaveURL(`${base}/pipelines`)
    await expect(beta).toBeVisible()

    await switcher.click()
    await page.getByRole('listbox').getByRole('option', { name: mainId, exact: true }).click()
    await expect(demo).toBeVisible()
    await expect(beta).toHaveCount(0)
    expect(pageErrors).toEqual([])
  } finally {
    const rootId = basename(env('CAESARFLOW_E2E_PROJECT'))
    await page.request.post(`${base}/api/projects/${encodeURIComponent(rootId)}/activate`)
  }
})

test('switching projects leaves the previous session detail and its filters', async ({ page }) => {
  const base = env('CAESARFLOW_E2E_BASE')
  const mainId = basename(env('CAESARFLOW_E2E_PROJECT'))
  await page.goto(`${base}/sessions/old-session?project=${encodeURIComponent(mainId)}&projectId=${encodeURIComponent(mainId)}`)
  try {
    await page.getByTestId('project-switcher').click()
    await page.getByRole('option', { name: 'project-b', exact: true }).click()
    await expect(page).toHaveURL(`${base}/sessions`)
  } finally {
    await page.request.post(`${base}/api/projects/${encodeURIComponent(mainId)}/activate`)
  }
})
