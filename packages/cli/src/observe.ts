/**
 * @file observe 命令的纯逻辑件（Plan 6 Task 3）：--targets 解析、安装执行与
 * 结果呈现。
 *
 * 刻意不依赖 commander——index.ts 顶层 parseAsync 不可导入测试（Plan 5 偏差
 * 记录），命令逻辑放本模块，index.ts 只做参数接线。安装编排不在这里展开：
 * installObservers（@tyrese_guo_peng/recastflow-adapters flow.ts）是 deploy 与 observe 共用的
 * 安装后端（「安装即监控」——observe 装的就是 deploy 会装的同一套 v2 钩子，
 * 不是两套系统），本模块只补 CLI 侧的输入解析与输出格式化。
 *
 * 观察模式与编排模式的唯一安装差异由 installObservers 保证：不建 pipelines/、
 * 不落任何 pipeline 产物——只装钩子，图从实际行为生长。
 */
import type { ObserverInstallResult } from '@tyrese_guo_peng/recastflow-adapters'
import { installObservers } from '@tyrese_guo_peng/recastflow-adapters'
import { TARGETS } from '@tyrese_guo_peng/recastflow-core'

/** parseObserveTargets 的判别结果：ok=false 时 error 为可直接展示的一行消息。 */
export type ParsedObserveTargets =
  | { ok: true; targets: string[] }
  | { ok: false; error: string }

/**
 * 解析 `--targets` 的逗号分隔值：缺省（undefined）= 全部已知 CLI（TARGETS，
 * 安装即监控的缺省语义：不挑目标，双 CLI 都装）；显式值 trim + 去空段
 * （镜像 deploy 的 --targets 容忍度），清洗后为空或含未知值都是用户输入
 * 错误——立即报错而非静默降级，拼错的 target 装了错钩子更难排查。
 */
export function parseObserveTargets(raw: string | undefined): ParsedObserveTargets {
  if (raw === undefined) return { ok: true, targets: [...TARGETS] }
  // dedup 保序：重复值会让 installObservers 对同一 target 规划两份 plan，
  // 第二份把首次刚写盘的文件再"modify"一遍并产生假备份目录——输入即清洗
  const seen = new Set<string>()
  const wanted = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '' && !seen.has(t) && (seen.add(t), true))
  if (wanted.length === 0) return { ok: false, error: 'no valid targets in --targets' }
  for (const t of wanted) {
    if (!TARGETS.some((x) => x === t)) {
      return { ok: false, error: `unknown target "${t}" (expected one of [${TARGETS.join(', ')}])` }
    }
  }
  return { ok: true, targets: wanted }
}

/**
 * 执行 observe 安装：mkdir `.caesarflow/` → 安装双 CLI 钩子（复用 deploy 的
 * 共享安装函数 installObservers）→ 幂等（重跑全 unchanged、零写盘）。
 * 直接透传 adapters 的判别结果——invalid-targets（防御性兜底，正常流里
 * parseObserveTargets 已先行拦截）由调用方收敛为一行 error。
 */
export function runObserve(projectRoot: string, targets: string[]): ObserverInstallResult {
  return installObservers(projectRoot, targets)
}

/**
 * 把安装结果格式化为逐行输出（stdout 流，全部英文）。written === 0 的 target
 * 标注 unchanged——幂等重跑的可见反馈；结尾一行固定给「监控已开启」状态与
 * `recastflow ui` 入口提示：observe 装完即监控，用户下一步就是开 web 看流。
 */
export function formatObserveOutcome(
  r: Exclude<ObserverInstallResult, { status: 'invalid-targets' }>,
): string[] {
  const lines = r.executed.map((e) =>
    e.written === 0
      ? `unchanged: ${e.target} — monitoring hooks already in place`
      : `monitoring: ${e.target} — ${e.written} file(s) installed`,
  )
  lines.push('Monitoring enabled. Watch live sessions: recastflow ui')
  return lines
}
