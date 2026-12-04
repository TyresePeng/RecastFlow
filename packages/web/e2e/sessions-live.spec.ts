/**
 * 列表实时性冒烟（Plan 5 Task 5）：/sessions 页挂载即订阅全局 SSE 列表流
 * （Plan 5 Task 4 的 useSessionsList）——直接往 tmp 项目的
 * .caesarflow/sessions/ 写一个新 .jsonl（session_start + node_start，文件
 * 名即合法会话 id），断言列表**不刷新页面**自动出现新行（真实 chokidar →
 * store.onUpdate → SSE 重推链路；对比 smoke 旧链路的「轮询 server + 手动
 * reload」，本用例验证的正是实时化后不再需要刷新）。
 *
 * 用例顺序无关设计（workers=1，同目录 spec 按文件名序执行）：初始断言只
 * 针对本用例专属会话 id；收尾删除盘上文件并经两次 activate（绕行
 * project-b，直连主根会被幂等短路跳过重建）强制 reset + reloadFromDisk，
 * 恢复干净的内存列表——后续 smoke 的「初始 0 行」断言不受本用例污染。
 */
import { rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expect, test } from '@playwright/test'

/** globalSetup 注入的环境变量读取；缺失即配置错误，直接报错而非静默走错端口。 */
function env(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set — playwright globalSetup must run first`)
  }
  return value
}

test('sessions list receives a new session live without a page reload', async ({ page }) => {
  // 超时余量：waitForSelector 给足 chokidar awaitWriteFinish + SSE 推送，
  // 整用例放宽到 60s（默认 30s 在最坏路径下偏紧）
  test.setTimeout(60_000)
  const base = env('CAESARFLOW_E2E_BASE')
  const projectRoot = env('CAESARFLOW_E2E_PROJECT')

  const pageErrors: Error[] = []
  page.on('pageerror', (e) => pageErrors.push(e))

  await page.goto(`${base}/sessions`)
  // 初始断言只针对本用例专属会话 id（其他用例可能已写入会话——顺序无关）
  const targetRow = page.getByTestId('session-row').filter({ hasText: 'e2e-live-1' })
  await expect(targetRow).toHaveCount(0)

  // goto 完成后才开始监听 load——此后 load 再触发即页面刷新
  let reloaded = false
  page.on('load', () => { reloaded = true })

  // 直写新会话 JSONL（真实 chokidar 增量摄取 → onUpdate → SSE 重推）
  const sessionFile = join(projectRoot, '.caesarflow', 'sessions', 'e2e-live-1.jsonl')
  writeFileSync(sessionFile, [
    JSON.stringify({ ts: Date.now(), event: 'session_start', pipeline: 'demo', cli: 'claude-code' }),
    JSON.stringify({ ts: Date.now(), event: 'node_start', node: 'start' }),
  ].join('\n') + '\n')

  // 失败也要恢复环境：残留会话文件/未 reset 的 store 会让下游 smoke 的
  // 「初始 0 行」断言以误导性症状失败——故收尾强制 finally 化
  try {
    // 不刷新页面：等列表流把新会话推上来
    await page.waitForSelector('[data-testid="session-row"]:has-text("e2e-live-1")', { timeout: 20_000 })
    expect(reloaded).toBe(false)
    await expect(targetRow).toContainText('demo')
    await expect(targetRow.getByTestId('cli-badge')).toHaveText('claude-code')
    expect(pageErrors).toEqual([])
  } finally {
    // —— 收尾：恢复环境（见文件头「顺序无关」说明）——
    rmSync(sessionFile, { force: true })
    expect((await page.request.post(`${base}/api/projects/project-b/activate`)).status()).toBe(200)
    expect((await page.request.post(`${base}/api/projects/${encodeURIComponent(basename(projectRoot))}/activate`)).status()).toBe(200)
  }
})
