/**
 * @file @recastflow/core 的浏览器侧入口（不含 deploy）：web 画台的 vite
 * 构建/开发消费本入口——deploy.ts 依赖 node:fs/node:path，浏览器产物一旦
 * 拖入即构建失败（named import 落在 vite 的 browser-external 空桩上）。
 *
 * 与主 barrel（index.ts）的导出面除 deploy 外完全一致；package.json 的
 * "browser" 字段指向本模块的构建产物，任何面向浏览器的打包器自动改道。
 * 维护约定：新增 core 公共模块时，node-only 模块只进主 barrel；纯 JS 模块
 * 两个 barrel 都要补导出。
 */
export * from './cli.js'
export * from './schema.js'
export * from './validate.js'
export * from './placeholders.js'
export * from './authoring.js'
export * from './loader.js'
export * from './session.js'
export * from './token-usage.js'
export * from './capture.js'
export * from './adapter.js'
