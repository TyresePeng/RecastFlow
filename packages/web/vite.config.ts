/**
 * vite 构建配置。
 *
 * - plugin-vue：编译 .vue 单文件组件。
 * - resolve.alias：@tyrese_guo_peng/recastflow-core 改道到不含 deploy（node:fs/path）的
 *   browser barrel TS 源——Plan 4 锁定决策"web 消费 core TS 源（免构建
 *   产物）"，且浏览器产物绝不能拖入 core 的 node 侧模块。类型侧不受影响
 *   （vue-tsc 仍读 dist/index.d.ts）。
 * - server.proxy：仅 dev 便利——vite dev server 把 /api 转发到本机
 *   `recastflow ui`（默认端口 4317），免 CORS；生产形态是 fastify 直接
 *   托管 dist 产物（同源），proxy 不参与。
 */
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@tyrese_guo_peng/recastflow-core': fileURLToPath(new URL('../core/src/browser.ts', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:4317',
    },
  },
})
