/**
 * @file init 向导的纯逻辑件（Plan 3）：内置模板 → 覆盖 targets → YAML 文本。
 *
 * 刻意不依赖 @clack/prompts——交互编排（提问顺序、取消处理）在 index.ts 的
 * init 命令里，这里只保留两个可单测的纯函数：
 * - {@link buildPipelineYaml}：内置表 deep-freeze（templates.ts 运行期硬化），
 *   浅拷贝 pipeline + 拷贝 targets 后再覆盖，绝不触碰共享常量；产物必须能被
 *   loadPipeline 原样吃回（roundtrip 契约，单测钉住）
 * - {@link nextAvailablePath}：用户项目 pipelines/ 下同名文件不覆盖，
 *   追加 -2、-3 序号后缀找空位（幂等重入友好：init 可重复执行）
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Target } from '@tyrese_guo_peng/recastflow-core'
import { BUILTIN_PIPELINES } from '@tyrese_guo_peng/recastflow-adapters'
import { stringify } from 'yaml'

/**
 * 由内置模板生成 pipeline YAML 文本：模板原样、targets 换成用户选择。
 *
 * @param name - 内置模板名（BUILTIN_PIPELINES 的键，如 'feature-dev'）
 * @param targets - 用户选择的目标 CLI（multiselect 产物，非空）
 * @returns 可直接被 loadPipeline 解析的 YAML 文本
 */
export function buildPipelineYaml(name: keyof typeof BUILTIN_PIPELINES, targets: Target[]): string {
  const pipeline = BUILTIN_PIPELINES[name]
  // 深拷贝（表已 deep-freeze，浅拷贝顶层 + 数组拷贝足够——stringify 只读）
  const customized = { ...pipeline, targets: [...targets] }
  return stringify(customized)
}

/**
 * 在 <projectRoot>/pipelines/ 下为 base 找一个不存在的落盘路径：base 空闲
 * 原样返回，被占用则依次尝试 feature-dev-2.cf.yaml、-3……
 *
 * @param projectRoot - 用户项目根（init 的 process.cwd()）
 * @param base - 期望文件名，形如 '<template>.cf.yaml'（必须带 .cf.yaml 后缀）
 * @returns 不与现有文件冲突的绝对路径（父目录 pipelines/ 不要求已存在）
 */
export function nextAvailablePath(projectRoot: string, base: string): string {
  const dir = join(projectRoot, 'pipelines')
  const stem = base.replace(/\.cf\.yaml$/, '')
  let n = 1
  const candidate = (n: number): string => (n === 1 ? base : `${stem}-${n}.cf.yaml`)
  while (existsSync(join(dir, candidate(n)))) n++
  return join(dir, candidate(n))
}
