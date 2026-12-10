/**
 * @file 通用部署层：diff 预览、写盘部署、备份与回滚。
 *
 * 规格偏差说明（对应设计文档 §2）：原稿把 diff/deploy 挂在 CliAdapter 契约上，
 * 但这三步操作与目标 CLI 无关——输入只是 CompiledFile（相对路径 + 文本内容），
 * 写哪个目录、如何备份、如何回滚对 claude-code / opencode 完全一致。故下沉到
 * core 作为纯通用实现，adapters 只保留 compile（纯函数编译），CliAdapter 契约
 * 保持最小面。若未来某 target 需要特殊部署语义，再以策略参数回填。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CompiledFile } from './adapter.js'

/**
 * 单个文件的 diff 结果。
 *
 * - `status`：create（目标不存在）/ modify（已存在且内容不同）/ unchanged
 * - `before`：磁盘上的当前内容，create 时为 null——供 CLI 预览展示旧值
 * - `after`：即将写入的编译产物内容
 */
export type FileDiff = {
  path: string
  status: 'create' | 'modify' | 'unchanged'
  before: string | null
  after: string
}

/**
 * 部署路径安全闸门：拒绝绝对路径与任何 `..` 路径段。这是落盘前的最后一道
 * 防线——schema/validate 都不约束 template 编译出的相对路径字符串，而 Plan 3
 * server 会把远程 YAML 直接送进 compile → deploy 链路，恶意路径必须在此拦截。
 * 未导出：供 diffCompiled（读侧）与 deployFiles（写侧）内部共用。
 */
function assertSafePath(path: string): void {
  if (path.startsWith('/') || path.split('/').includes('..')) {
    throw new Error(`unsafe deploy path: ${path}`)
  }
}

/**
 * 对比编译产物与磁盘现状，产出逐文件 diff（纯读，不写盘）。
 * 供 CLI `deploy --dry-run` 与部署前确认使用。
 * 读侧同样过 assertSafePath：恶意路径连磁盘读都不该发生。
 */
export function diffCompiled(projectRoot: string, compiled: CompiledFile[]): FileDiff[] {
  for (const f of compiled) assertSafePath(f.path)
  return compiled.map(f => {
    const abs = join(projectRoot, f.path)
    const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    const status = before === null ? 'create' : before === f.content ? 'unchanged' : 'modify'
    return { path: f.path, status, before, after: f.content }
  })
}

export type DeployResult = {
  /** 本次备份目录的绝对路径；首次部署（无任何被覆盖文件）时为 null */
  backupDir: string | null
  /** 已写入的相对路径列表 */
  written: string[]
}

/**
 * 备份目录名的时间戳部分，例如 `2026-01-01T00-00-00-000Z`。
 */
const STAMP_PATTERN = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/

/**
 * 解析备份目录名的时间戳（毫秒）。名字不合规（备份根下的杂散目录）时返回 NaN，
 * 调用方的比较自然为 false，不影响新备份的编号。
 */
function stampMs(name: string): number {
  const stamp = name.slice(0, name.lastIndexOf('-'))
  if (!STAMP_PATTERN.test(stamp)) return NaN
  return Date.parse(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.'))
}

/**
 * 下一次备份目录的时间戳（毫秒）。rollbackLast 按目录名排序取最后一层，目录名
 * 因此必须严格按部署先后递增，而墙上时钟给不出这个保证：连续部署可能落在同一
 * 毫秒（先后退化成随机后缀的字典序），时钟也可能被回拨。故以现有备份中最大的
 * 时间戳为下界，不够新就前移 1 毫秒——目录名只是排序 id，允许略超前于真实时间。
 */
function nextBackupMs(backupRoot: string): number {
  let ms = Date.now()
  // 备份根可能在读取前后被并发回滚删空移除：读不到就视为没有历史备份
  let entries: Dirent[]
  try { entries = readdirSync(backupRoot, { withFileTypes: true }) } catch { return ms }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const prev = stampMs(entry.name)
    if (prev >= ms) ms = prev + 1
  }
  return ms
}

/**
 * 把编译产物写入用户项目。覆盖任何已存在文件前，先将其复制进备份目录
 * `.caesarflow/backup/<timestamp>-<rand>/`（保持相对路径结构），供 rollbackLast
 * 原样恢复。只有真正会被覆盖的文件才进备份——全新部署不产生备份目录。
 * 时间戳中的 `:` 与 `.` 替换为 `-`，避免 Windows 非法路径字符；再追加 4 个
 * 随机字符后缀，防止并发的两个部署同时创建同名目录。时间戳以现有备份为下界
 * 严格递增（见 nextBackupMs），目录名即按部署先后排序，也是一次部署的稳定 id。
 * 全部路径先过 assertSafePath 再动盘：非法输入零落盘（无部分写入）。
 */
export function deployFiles(projectRoot: string, compiled: CompiledFile[]): DeployResult {
  for (const f of compiled) assertSafePath(f.path)
  const existing = compiled.filter(f => existsSync(join(projectRoot, f.path)))
  let backupDir: string | null = null
  if (existing.length > 0) {
    const suffix = Math.random().toString(36).slice(2, 6)
    const backupRoot = join(projectRoot, '.caesarflow/backup')
    const stamp = new Date(nextBackupMs(backupRoot)).toISOString().replace(/[:.]/g, '-')
    backupDir = join(backupRoot, `${stamp}-${suffix}`)
    for (const f of existing) {
      const dst = join(backupDir, f.path)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(join(projectRoot, f.path), dst)
    }
  }
  for (const f of compiled) {
    const abs = join(projectRoot, f.path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, f.content)
  }
  return { backupDir, written: compiled.map(f => f.path) }
}

/**
 * 递归恢复备份目录到项目根：还原相对路径结构，逐文件复制并记录路径。
 * rel 用 `/` 拼接，与 CompiledFile.path 的 POSIX 约定保持一致。
 */
function restoreRecursive(src: string, dstRoot: string, restored: string[], rel = ''): void {
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) restoreRecursive(s, dstRoot, restored, relPath)
    else {
      const d = join(dstRoot, relPath)
      mkdirSync(dirname(d), { recursive: true })
      copyFileSync(s, d)
      restored.push(relPath)
    }
  }
}

/**
 * 回滚最近一次部署：取 `.caesarflow/backup/` 下时间戳序最后的目录，将其内容
 * 原样恢复到项目根，然后删除该备份目录（回滚即消费，重复调用逐级回退）。
 * 删除后若备份根目录已空则一并移除，不在用户项目残留空目录
 * （`.caesarflow/` 本体保留，后续版本可能存放会话等运行时状态）。
 * 返回被恢复文件的相对路径列表；无任何备份时返回 []。
 */
export function rollbackLast(projectRoot: string): string[] {
  const root = join(projectRoot, '.caesarflow/backup')
  if (!existsSync(root)) return []
  // 只认目录：过滤备份根下的杂散文件（外部工具误放/手改），避免当备份目录恢复
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  const last = dirs.at(-1)
  if (last === undefined) return []
  const restored: string[] = []
  restoreRecursive(join(root, last), projectRoot, restored)
  rmSync(join(root, last), { recursive: true })
  if (readdirSync(root).length === 0) rmSync(root, { recursive: true })
  return restored
}
