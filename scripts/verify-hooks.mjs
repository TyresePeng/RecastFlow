#!/usr/bin/env node
/**
 * verify-hooks — 真机 hook 验证编排脚本（人工触发，不进测试套件）。
 *
 * 目的：验证 hooks 真的会把会话事件写进 <project>/.caesarflow/sessions/*.jsonl
 * （node_start / node_done 字样），即 server 的 chokidar 增量通道在真实 CLI
 * 会话里拿得到数据。这无法自动化——需要人开一个 claude/opencode 交互会话并
 * 让 agent 干活——所以脚本只编排到"打印人工指令"为止，轮询与结论文档由
 * 本脚本在等待期完成（或 --dry-run 提前退出）。
 *
 * 步骤：
 *   ① mkdtemp 建临时项目
 *   ② 从仓库根复制 pipelines/example.cf.yaml
 *   ③ tsx 跑 cli deploy（--yes），在临时项目里真实写盘
 *   ④ 打印醒目的人工指令框（cd tmp && claude / opencode，让 subagent 干活）
 *   ⑤ 每 2s 轮询 <tmp>/.caesarflow/sessions/*.jsonl，等 node_start/node_done
 *      ——总时长 env CAESARFLOW_VERIFY_WAIT 秒（默认 90）
 *   ⑥ 结果写入本次临时项目的 hooks-verification.md
 *      （PASS / FAIL；FAIL 记录 deploy stderr 尾部 + fallback 建议）
 *
 * --dry-run：只跑 ①-④（真实建项目、真实 deploy、打印指令），跳过 ⑤⑥，
 * 用于冒烟（deploy 自身必须 exit 0、产物落盘）。
 *
 * env：
 *   CAESARFLOW_VERIFY_WAIT   轮询总时长秒数（默认 90）
 *   CAESARFLOW_VERIFY_CLI    结论文档里记录的目标 CLI（默认 "claude (manual run)"）
 *
 * 注意：临时项目不会删除——人工验证要用它；deploy 失败时同样保留现场。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const cliPath = join(repoRoot, 'packages/cli/src/index.ts')
const exampleYaml = join(repoRoot, 'pipelines/example.cf.yaml')
const dryRun = process.argv.includes('--dry-run')
const waitSeconds = Number(process.env.CAESARFLOW_VERIFY_WAIT ?? 90)
const targetCli = process.env.CAESARFLOW_VERIFY_CLI ?? 'claude (manual run)'

function die(msg) {
  console.error(msg)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// tsx 解析：pnpm 未在仓库根提升 tsx（根只有 vitest），故先试根、再回退到
// packages/cli（cli 的 devDependency）
function resolveTsx() {
  const candidates = [join(repoRoot, 'node_modules/.bin/tsx'), join(repoRoot, 'packages/cli/node_modules/.bin/tsx')]
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

// —— 前置检查：编译产物与 tsx 必须就位（deploy 走 src/index.ts，而 cli 的
// ui/deploy 链路 import @caesarflow/server/server → 各包 dist 都要存在，
// server/dist 缺了 tsx 直接解析失败），缺失时提示先构建，绝不带病起跑
for (const dir of ['packages/core/dist', 'packages/adapters/dist', 'packages/server/dist', 'packages/cli/dist']) {
  if (!existsSync(join(repoRoot, dir))) {
    die(`missing build artifacts: ${dir}\nrun \`pnpm build\` first, then retry`)
  }
}
const tsxBin = resolveTsx()
if (tsxBin === null) die('cannot resolve tsx binary\nrun `pnpm install` first, then retry')

// ① 临时项目（保留现场，不自动删除）
const tmp = mkdtempSync(join(tmpdir(), 'caesarflow-verify-'))
console.log(`[1/4] tmp project: ${tmp}`)

// ② example pipeline 拷入（与真实用户项目一致的相对路径）
mkdirSync(join(tmp, 'pipelines'), { recursive: true })
copyFileSync(exampleYaml, join(tmp, 'pipelines/example.cf.yaml'))
console.log('[2/4] pipeline copied: pipelines/example.cf.yaml')

// ③ 真实 deploy（--yes）：失败 → 打 stderr 尾部并退出 1（人工验证的前提
// 是部署成功，带病验证只会产生噪音结论）
console.log('[3/4] deploying example pipeline into tmp project...')
const deploy = await new Promise((resolveDeploy) => {
  const child = spawn(tsxBin, [cliPath, 'deploy', join(tmp, 'pipelines/example.cf.yaml'), '--yes'], {
    cwd: tmp,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    out += c
  })
  child.stderr.on('data', (c) => {
    err += c
  })
  child.on('error', (e) => die(`cannot spawn cli deploy: ${e.message}`))
  child.on('exit', (code) => resolveDeploy({ code, out, err }))
})
if (deploy.code !== 0) {
  console.error(`deploy failed (exit ${deploy.code}); stderr tail:\n${deploy.err.split('\n').slice(-20).join('\n')}`)
  console.error(`tmp project kept for inspection: ${tmp}`)
  process.exit(1)
}
console.log(`deploy ok (exit 0)\n${deploy.out.trim()}`)

// ④ 人工指令（醒目框，英文便于跨终端复制）
console.log(
  [
    '',
    '='.repeat(64),
    '  HOOKS VERIFICATION — MANUAL STEP',
    `  tmp project: ${tmp}`,
    '',
    '  1. cd ' + tmp,
    '  2. run `claude`   (or `opencode`)',
    '  3. ask the agent to do a task, e.g.:',
    '       use the Task tool to write a haiku to /tmp/haiku.txt',
    '  4. keep this script running — it polls',
    `       ${join(tmp, '.caesarflow/sessions')}/*.jsonl`,
    '     for node_start / node_done events (Ctrl-C to abort)',
    '='.repeat(64),
    '',
  ].join('\n'),
)
if (dryRun) {
  console.log('[4/4] --dry-run: skipping session polling and report write (steps 4/4 done)')
  process.exit(0)
}

// ⑤ 轮询 sessions/*.jsonl：同一会话中配对节点起止事件。
const sessionsDir = join(tmp, '.caesarflow/sessions')
function findSessionSignal() {
  if (!existsSync(sessionsDir)) return null
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.jsonl')) continue
    const path = join(sessionsDir, f)
    // 轮询与写盘赛跑：目标 CLI 可能正在重写/截断 session 文件，ENOENT 等
    // 读取抖动只跳过该文件，绝不能让轮询在本该写结论文档之前崩掉
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const started = new Set()
    for (const line of text.split('\n')) {
      try {
        const event = JSON.parse(line)
        if (typeof event?.node !== 'string') continue
        if (event.event === 'node_start') started.add(event.node)
        if (event.event === 'node_done' && started.has(event.node)) return path
      } catch { /* tolerate incomplete or malformed log lines */ }
    }
  }
  return null
}

const startedAt = new Date()
const deadline = Date.now() + waitSeconds * 1000
let hit = null
while (Date.now() < deadline) {
  hit = findSessionSignal()
  if (hit !== null) break
  await sleep(2000)
}
const finishedAt = new Date()

// ⑥ 保存本次结果，保留仓库中的历史验证记录。
const deployStderrTail = deploy.err.split('\n').slice(-20).join('\n')
const report = hit
  ? `# Hooks 真机验证 — ${startedAt.toISOString()}

- 目标 CLI：${targetCli}
- 临时项目：${tmp}
- 实测时间：${startedAt.toISOString()} → ${finishedAt.toISOString()}
- deploy：exit 0（example.cf.yaml 全 targets 落盘）
- 结论：**PASS** —— 同一会话中找到配对的 node_start / node_done
- 证据：会话文件 \`${hit}\`
`
  : `# Hooks 真机验证 — ${startedAt.toISOString()}

- 目标 CLI：${targetCli}
- 临时项目：${tmp}
- 实测时间：${startedAt.toISOString()} → ${finishedAt.toISOString()}（等待 ${waitSeconds}s 超时）
- deploy：exit 0（example.cf.yaml 全 targets 落盘）
- 结论：**FAIL** —— ${waitSeconds}s 内未找到配对的 node_start / node_done
- deploy stderr 尾部：

\`\`\`
${deployStderrTail}
\`\`\`

- fallback 建议：若 hooks 通道持续不可用，改走 opencode 转录解析通道
  （从 CLI 自身的 session/transcript 文件解析事件，绕开 hooks 依赖）。
  决策前先人工确认：目标 CLI 是否被 allowlist 拦截、hooks 配置是否落盘、
  交互会话是否发生在临时项目目录内。
`

const reportPath = join(tmp, 'hooks-verification.md')
writeFileSync(reportPath, report)
console.log(hit ? `PASS — session events found in ${hit}` : `FAIL — no node_start/node_done within ${waitSeconds}s`)
console.log(`report written: ${reportPath}`)
process.exit(hit !== null ? 0 : 1)
