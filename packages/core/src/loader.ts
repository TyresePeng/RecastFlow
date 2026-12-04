/**
 * @file YAML 文本 → LoadResult 的纯解析层：接收字符串、返回结果对象，
 * 不触碰文件系统（读文件是 CLI/server 的职责），对应设计文档 §2 数据流的
 * 第一步「pipelines/*.cf.yaml → core: zod 校验」。
 */
import { parse } from 'yaml'
import { pipelineSchema, type Pipeline } from './schema.js'
import { validateGraph, type ValidationIssue } from './validate.js'

/**
 * 判别联合（discriminated union）：以 `ok` 字段为判别键，TypeScript 能在
 * `if (!result.ok)` 分支自动收窄出 `error`，在 ok 分支收窄出
 * `pipeline`/`warnings`，调用方无需手写类型守卫。
 *
 * 三类失败（YAML 语法错、schema 错、图错）统一收敛为 ok:false 的单 error
 * 字符串：语法错以 "YAML parse error:" 开头；schema 错为 `- 路径: 消息`
 * 多行文本；图错为 `- [CODE] 消息` 多行文本。CLI 的 validate 命令把 error
 * 原样打到 stderr 并 exit 1，三类失败对用户展示形态一致。
 */
export type LoadResult =
  | { ok: true; pipeline: Pipeline; warnings: ValidationIssue[] }
  | { ok: false; error: string }

/**
 * 解析并完整校验一段 pipeline 文本。三阶段流水线，任一失败即短路返回 ok:false：
 *
 * 1. YAML 语法解析（yaml.parse 抛错 → "YAML parse error: <原因>"）
 * 2. schema 校验（pipelineSchema.safeParse）——失败时把 zod issues 格式化为
 *    `- <字段路径>: <消息>` 多行文本（顶层问题路径为 `(root)`）
 * 3. 图校验（validateGraph）——存在 error 级问题时格式化为 `- [CODE] 消息`
 *    多行文本（与 zod 明细行风格对齐，CLI 展示统一）
 *
 * warnings（目前唯一来源是 ORPHAN_NODE）不阻断、随 ok:true 透传：
 * 孤儿节点常是用户编辑中的草稿，报 error 会把合法的中间态变成死局；
 * 是否提示、如何提示由调用方（CLI/server/UI）决定。
 */
export function loadPipeline(text: string): LoadResult {
  let raw: unknown
  try {
    raw = parse(text)
  } catch (e) {
    return { ok: false, error: `YAML parse error: ${(e as Error).message}` }
  }

  // 阶段 2：schema 校验——issues 逐条格式化为 `- 路径: 消息`，
  // 空路径（顶层问题，如未知键）显示为 `(root)`
  const parsed = pipelineSchema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map(i => `- ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n')
    return { ok: false, error: `schema validation failed:\n${details}` }
  }

  // 阶段 3：图校验——error 级问题阻断，warning 级透传
  const graphIssues = validateGraph(parsed.data)
  const errors = graphIssues.filter(i => i.level === 'error')
  if (errors.length > 0) {
    return {
      ok: false,
      error: errors.map(e => `- [${e.code}] ${e.message}`).join('\n'),
    }
  }
  return {
    ok: true,
    pipeline: parsed.data,
    warnings: graphIssues.filter(i => i.level === 'warning'),
  }
}
