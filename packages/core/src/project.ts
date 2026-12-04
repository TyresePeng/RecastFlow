/**
 * 集中存储的项目标识。只依赖路径文本，不读取文件系统或解析符号链接；
 * runtime 与 server 因而能在项目目录尚未创建时算出同一个 id。
 */
import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'

/** 规范化绝对项目根：去掉相对段与末尾分隔符，不触碰文件系统。 */
export function normalizeProjectRoot(root: string): string {
  return resolve(root)
}

/** 目录名的小写 ASCII slug；没有可用字母数字时以 project 兜底。 */
export function projectSlug(root: string): string {
  const normalized = normalizeProjectRoot(root)
  const slug = basename(normalized)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'project'
}

/**
 * 稳定项目 id：`<目录名 slug>-<规范化绝对 root 的 sha256 前 10 位>`。
 * root 不经过 realpath，避免函数引入 IO，也避免目标目录是否存在影响结果。
 */
export function projectIdForRoot(root: string): string {
  const normalized = normalizeProjectRoot(root)
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 10)
  return `${projectSlug(normalized)}-${digest}`
}
