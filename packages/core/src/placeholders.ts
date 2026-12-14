/**
 * @file 输入占位符扫描，对应运行时设计文档 §4「占位符」。
 *
 * 占位符的语法固定为 `${input.<name>}`，name 与节点 id 同受 ID_PATTERN
 * 约束。其余 `${...}` 写法（例如 shell 自身的 `${HOME}`）不是占位符，
 * 原样保留，不在这里处理。
 *
 * 本文件只做文本扫描：全部是纯函数，不依赖 node 内建模块，所以主入口
 * （index.ts）和浏览器入口（browser.ts）都导出。值的替换属于运行时，
 * 不在这里实现。
 */

/** 写法完整的占位符，捕获组是输入名。 */
const PLACEHOLDER_PATTERN = /\$\{input\.([a-z][a-z0-9-]*)\}/g

/** 带右花括号的占位符，不约束名字；用来区分"没有闭合"和"名字不合法"。 */
const CLOSED_PLACEHOLDER_PATTERN = /\$\{input\.([^}]*)\}/g

const PLACEHOLDER_PREFIX_PATTERN = /\$\{input\./g

/**
 * 返回文本中写法完整的 `${input.<name>}` 的输入名，按出现顺序排列，
 * 重复保留。写坏的占位符不算在内，由 hasMalformedInputPlaceholder 识别。
 */
export function findInputPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(PLACEHOLDER_PATTERN), match => match[1])
}

/**
 * 文本里存在写法不完整（没有右花括号）或名字不合法（空名字、含 `.`、
 * 含大写字母等）的 `${input.` 时返回 true。
 *
 * 比较三个次数：`${input.` 的出现次数、带右花括号的占位符个数、写法
 * 完整的占位符个数。三者相等，说明每一处 `${input.` 都是一个写法完整
 * 的占位符；只要不全相等，就至少有一处写坏了。
 */
export function hasMalformedInputPlaceholder(text: string): boolean {
  const prefixes = countMatches(text, PLACEHOLDER_PREFIX_PATTERN)
  const closed = countMatches(text, CLOSED_PLACEHOLDER_PATTERN)
  const wellFormed = countMatches(text, PLACEHOLDER_PATTERN)
  return prefixes !== closed || closed !== wellFormed
}

function countMatches(text: string, pattern: RegExp): number {
  return Array.from(text.matchAll(pattern)).length
}
