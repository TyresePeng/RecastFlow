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
  await expect(page.getByTestId('pipeline-card')).toHaveCount(1)
  await expect(page.getByTestId('pipeline-card')).toContainText('demo')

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
  await expect(page.getByTestId('pipeline-card').filter({ hasText: 'beta' })).toHaveCount(1, { timeout: 15_000 })
  await expect(page.getByTestId('pipeline-card').filter({ hasText: 'demo' })).toHaveCount(0)
  await expect(switcher).toBeFocused()

  // 切回主根：列表还原（同时恢复后续 smoke 依赖的前置状态）
  await switcher.click()
  await page.getByRole('option', { name: mainId, exact: true }).click()
  await expect(page.getByTestId('pipeline-card').filter({ hasText: 'demo' })).toHaveCount(1, { timeout: 15_000 })
  await expect(page.getByTestId('pipeline-card').filter({ hasText: 'beta' })).toHaveCount(0)

  expect(pageErrors).toEqual([])
})
