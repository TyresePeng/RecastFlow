/**
 * 行级 diff 纯函数：部署预览（DeployDrawer）逐文件着色渲染的数据源。
 *
 * 不引外部库——行数几百量级的产物文件用标准 DP LCS 足够（O(n·m) 时间/
 * 空间对几百行毫无压力），产出 {type: same|add|del, text} 流供一栏式
 * 渲染（same 灰 / del 红 / add 绿）。
 *
 * 语义约定：
 * - null = 文件不存在：before null → 全 add（新建文件）；after null →
 *   全 del（文件被移除）；两者皆 null → 无行。
 * - 空串 = 存在的空文件：按零行处理（与 null 的"文件不存在"区分）。
 * - 尾部换行归一：'a\nb\n' 与 'a\nb' 视为相同行集合——剥离单个尾部 \n
 *   后再按 \n 切分，避免纯换行差异制造伪 diff。
 */

/** 单行 diff 片段：type 决定渲染着色，text 为不含换行符的行内容。 */
export type DiffLine = { type: 'same' | 'add' | 'del'; text: string }

/** 文本 → 行数组（null → null 侧；空串/仅换行 → 零行；剥单个尾 \n）。 */
function toLines(text: string | null): string[] | null {
  if (text === null) return null
  const stripped = text.endsWith('\n') ? text.slice(0, -1) : text
  return stripped === '' ? [] : stripped.split('\n')
}

/**
 * 逐行 LCS diff：before/after 为文件全文（或 null = 不存在）。
 * 回溯顺序——行相等取 same；不等时优先产出 del（保持"先删后增"的
 * 阅读顺序，修改行渲染为红行紧跟绿行）。
 */
export function diffLines(before: string | null, after: string | null): DiffLine[] {
  const b = toLines(before)
  const a = toLines(after)
  if (b === null && a === null) return []
  if (b === null) return (a as string[]).map(text => ({ type: 'add' as const, text }))
  if (a === null) return b.map(text => ({ type: 'del' as const, text }))

  // dp[i][j] = LCS 长度（before[i..] 与 after[j..]）；多一行一列的 0 边界
  const n = b.length
  const m = a.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = b[i] === a[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (b[i] === a[j]) {
      out.push({ type: 'same', text: b[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: b[i] })
      i++
    } else {
      out.push({ type: 'add', text: a[j] })
      j++
    }
  }
  while (i < n) out.push({ type: 'del', text: b[i++] })
  while (j < m) out.push({ type: 'add', text: a[j++] })
  return out
}
