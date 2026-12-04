#!/usr/bin/env node
/**
 * @file @tyrese_guo_peng/recastflow-server 独立启动入口。仅 listen 127.0.0.1（本地回环）——
 * REST 无鉴权且 deploy 会真实写盘，绝不暴露公网。日常入口是 cli `ui` 命令
 * （Task 5）；本文件供 `node packages/server/dist/index.js` 直启调试。
 * CAESARFLOW_PROJECT_ROOT 指定项目根（缺省 cwd），CAESARFLOW_PORT 缺省 4317。
 */
import { buildServer } from './server.js'

const projectRoot = process.env.CAESARFLOW_PROJECT_ROOT ?? process.cwd()
const port = Number(process.env.CAESARFLOW_PORT ?? 4317)
const server = buildServer({ projectRoot })
// listen 失败（端口被占用 EADDRINUSE / 端口变量非数字 NaN 等）必须可见：
// 静默退出会让用户误以为服务已在后台运行
server.listen({ port, host: '127.0.0.1' }).catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
