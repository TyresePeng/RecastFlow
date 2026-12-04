/**
 * web 包 vitest 配置：jsdom 环境（组件测试需要 DOM；api client 纯逻辑在
 * node 环境同样可跑——根门禁 vitest 以默认 node 环境发现本包测试，两种
 * 运行路径都成立）+ vue 插件（组件测试 import .vue 单文件组件必需，
 * 与 vite.config.ts 的编译链路一致）。
 */
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    // 显式圈定单测目录：e2e/ 下的 Playwright 冒烟（*.spec.ts）与
    // playwright.config 不得被 vitest 误发现（spec.ts 命中 vitest 默认
    // include 模式）——e2e 由 playwright test 驱动，且依赖真实 server。
    include: ['src/**/*.test.ts'],
  },
})
