/**
 * Playwright 冒烟配置（Plan 4 Task 6）。
 *
 * - 不用 webServer 选项：生命周期由 e2e/global-setup.ts 自管（起真实
 *   buildServer + tmp 项目夹具，listen 127.0.0.1 随机端口，teardown 关闭）。
 * - baseURL 不在此处配置：config 加载先于 globalSetup，真实 base 由
 *   globalSetup 写入 CAESARFLOW_E2E_BASE，测试里显式 goto。
 * - workers 1：冒烟是单文件单用例的全链路（列表→画布→deploy→sessions），
 *   步骤间有状态依赖（保存的 pipeline 是 deploy 与 sessions 的输入）。
 * - timeout 30s / expect 10s：本地回环服务，留出防抖（validate 500ms）与
 *   SSE（chokidar awaitWriteFinish）的天然延迟余量。
 */
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: 'list',
  globalSetup: './e2e/global-setup.ts',
  outputDir: './test-results',
})
