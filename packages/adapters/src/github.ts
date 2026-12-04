/**
 * @file GitHub 技能导入的纯解析层：把用户输入的仓库地址归一为
 * {@link GitHubSource}。只做语法解析与白名单校验（无网络）——ref 存在性
 * 由 server 侧 GitHub API 调用验证。
 *
 * 支持形态：
 * - `owner/repo`（短格式；缺省 ref → discover 时取仓库 default_branch）
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo/tree/<ref>/<path>`（限定分支与子目录）
 *
 * 已知简化：tree 形态的 ref 只取单段（`/tree/main/skills/foo` → ref=main,
 * path=skills/foo）——分支名含斜杠（feature/x）无法静态区分 ref/path 斜杠
 * （GitHub 自身也需 API 探测），此类仓库请用短格式 + 显式 ref 参数。
 *
 * 常见粘贴噪音自动剥离：首尾空白、尾部 `.git`、`#anchor`、`?query`。
 * 全段白名单校验（拒绝 `..`、空白、控制字符、shell 元字符）——结果会被
 * 拼进 API/raw URL，注入面在解析层封死。
 */
export type GitHubSource = { owner: string; repo: string; ref?: string; path?: string }

export type ParsedGitHubSource = { ok: true; source: GitHubSource } | { ok: false; error: string }

/** owner/repo 段：字母或数字开头，只允许字母/数字/点/下划线/连字符。 */
const OWNER_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** ref 单段（显式参数允许多段 feature/x，tree 形态只取单段）。 */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
/** path 每段：与 ref 同字符域（不含斜杠），整树再拒 `..`。 */
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function validOwnerRepo(segment: string): boolean {
  return OWNER_REPO_RE.test(segment) && !segment.endsWith('.lock')
}

function validSegments(value: string): boolean {
  if (value === '') return true
  for (const part of value.split('/')) {
    if (part === '' || part === '.' || part === '..' || part.endsWith('.lock')) return false
    if (!SEGMENT_RE.test(part)) return false
  }
  return true
}

/** 显式 ref/path 覆盖参数（body 传入）与 URL 解析共用同一校验纪律。 */
function checkOverride(ref: string | undefined, path: string | undefined): string | null {
  if (ref !== undefined && (ref === '' || !REF_RE.test(ref) || ref.split('/').some((p) => p === '.' || p === '..' || p === ''))) {
    return 'invalid ref'
  }
  if (path !== undefined && (path === '' || path.startsWith('/') || path.endsWith('/') || !validSegments(path))) {
    return 'invalid path'
  }
  return null
}

/**
 * 解析 GitHub 仓库来源。`overrides.ref/path` 显式覆盖 URL 中解析出的同名
 * 字段（短格式 + 显式 ref 是含斜杠分支的唯一通道）。失败返回
 * `{ ok: false, error }`（error 为稳定英文短语，调用方原样透传）。
 */
export function parseGitHubSource(
  input: string,
  overrides: { ref?: string; path?: string } = {},
): ParsedGitHubSource {
  const overrideError = checkOverride(overrides.ref, overrides.path)
  if (overrideError !== null) return { ok: false, error: overrideError }

  let text = input.trim()
  // 粘贴噪音剥离（顺序无关紧要：query/anchor 在 .git 前不存在，.git 只在末尾）
  text = text.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/, '')
  // https://github.com/ 前缀可选（http 明文拒绝——API/raw 通道全 https）
  if (/^http:\/\//i.test(text)) return { ok: false, error: 'only https URLs are supported' }
  text = text.replace(/^https:\/\/github\.com\//i, '')
  // 子路径锚点 /blob/（单文件页）不接受——导入粒度是目录，blob 无法定位技能根
  if (/\/blob\//i.test(text)) return { ok: false, error: 'blob URLs are not supported; use the repo root or a /tree/ path' }

  // 不滤空段：owner//repo 这类双斜杠一律拒绝（尾斜杠已在上方剥离）
  const parts = text.split('/')
  if (parts.some((part) => part === '')) {
    return { ok: false, error: 'expected owner/repo, a github.com URL, or owner/repo/tree/<ref>/<path>' }
  }
  if (parts.length < 2 || !validOwnerRepo(parts[0] ?? '') || !validOwnerRepo(parts[1] ?? '')) {
    return { ok: false, error: 'expected owner/repo, a github.com URL, or owner/repo/tree/<ref>/<path>' }
  }

  if (parts.length === 2) {
    return { ok: true, source: { owner: parts[0] ?? '', repo: parts[1] ?? '', ...(overrides.ref !== undefined ? { ref: overrides.ref } : {}), ...(overrides.path !== undefined ? { path: overrides.path } : {}) } }
  }

  // /tree/<ref>[/<path>] 形态：ref 取单段，其余为 path（见文件头已知简化）
  if ((parts[2] ?? '').toLowerCase() !== 'tree') {
    return { ok: false, error: 'unexpected path after owner/repo; only /tree/<ref>/<path> is supported' }
  }
  if (parts.length < 4) return { ok: false, error: '/tree/ requires a ref (branch or tag)' }
  const urlRef = parts[3] ?? ''
  if (!REF_RE.test(urlRef) || urlRef.includes('/')) return { ok: false, error: 'invalid ref in /tree/ URL (branch names with slashes: use short format + explicit ref)' }
  const urlPath = parts.slice(4).join('/')
  if (!validSegments(urlPath)) return { ok: false, error: 'invalid path in /tree/ URL' }
  const ref = overrides.ref ?? urlRef
  const path = overrides.path ?? (urlPath === '' ? undefined : urlPath)
  return {
    ok: true,
    source: {
      owner: parts[0] ?? '',
      repo: parts[1] ?? '',
      ...(ref !== '' ? { ref } : {}),
      ...(path !== undefined && path !== '' ? { path } : {}),
    },
  }
}
