/**
 * @file @recastflow/core 公共 barrel：下游包（cli/server/web/adapters）的
 * 唯一导入面——一律 `from '@recastflow/core'`，不得深路径导入内部模块，
 * 以便内部文件重组时公共 API 保持稳定。各模块一句话职责：
 *
 * - cli.ts     ：目标 CLI id 常量与类型（CLI_IDS / CliId）
 * - schema.ts  ：caesarflow/v1 DSL 的 zod schema（pipelineSchema 等）
 * - validate.ts：纯图校验器（validateGraph / findCycle）
 * - placeholders.ts：输入占位符文本扫描（findInputPlaceholders / hasMalformedInputPlaceholder）
 * - loader.ts  ：YAML 文本 → LoadResult 的纯解析层（loadPipeline）
 * - session.ts ：运行时进度模型（事件 schema / reducer / JSONL 解析）
 * - capture.ts ：观察固化（观察事件流 → pipeline 草稿 yaml）
 * - adapter.ts ：CLI 适配器统一契约（CliAdapter 及其结果类型）
 * - deploy.ts  ：通用部署层（diffCompiled / deployFiles / rollbackLast）
 */
export * from './cli.js'
export * from './schema.js'
export * from './validate.js'
export * from './placeholders.js'
export * from './authoring.js'
export * from './ir.js'
export * from './manifest.js'
export * from './loader.js'
export * from './session.js'
export * from './token-usage.js'
export * from './project.js'
export * from './capture.js'
export * from './adapter.js'
export * from './deploy.js'
