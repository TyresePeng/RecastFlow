#!/usr/bin/env node
/**
 * @file recastflow CLI 入口（package.json bin 指向本文件的编译产物）。
 *
 * 当前实现 `validate`（Plan 1）、`deploy` / `rollback`（Plan 2）与
 * `init` / `ui`（Plan 3）与 `observe`（Plan 6）。本文件刻意保持薄：
 * 校验在 @recastflow/core（loader.ts），编译与模板校验与部署编排
 * （flow.ts 的 makeDeployFlow / executePlans）在 @recastflow/adapters，
 * diff/写盘/备份/回滚在 @recastflow/core（deploy.ts）——这里只做参数解析、
 * 状态分派与结果呈现。
 */
import { Command } from 'commander'
import { openBrowser } from './open-browser.js'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cancel, confirm, intro, isCancel, multiselect, outro, select } from '@clack/prompts'
import { CLI_IDS, loadPipeline, rollbackLast } from '@recastflow/core'
import type { CliId } from '@recastflow/core'
import { BUILTIN_PIPELINES, executePlans, makeDeployFlow } from '@recastflow/adapters'
import { buildServer, findWebDist } from '@recastflow/server/server'
import { ensureGlobalService } from '@recastflow/server/global'
import type { PlanDeployResult } from '@recastflow/adapters'
import { bindGlobal, diagnoseGlobal, refreshGlobalBinding, unbindGlobal } from './global-install.js'
import { buildPipelineYaml, nextAvailablePath } from './init.js'
import { formatObserveOutcome, parseObserveTargets, runObserve } from './observe.js'
import { scanProjectRoots } from './projects.js'
import { CLI_VERSION } from './version.js'
import { buildRunPlan, formatRunPlan } from './run.js'
import { runCompileCommand } from './compile.js'
import { installContextToSkill } from './context-to-skill.js'
import { manageRun, runManagedFile } from './managed-run.js'

const program = new Command()

program
  .name('recastflow')
  .description('Visual pipeline orchestrator for Claude Code & opencode')
  .version(CLI_VERSION)

program
  .command('context-to-skill')
  .description('Set up conversation-to-skill instructions for a project')
  .command('install')
  .description('Install the project-local Claude Code command and OpenCode skill')
  .option('--targets <targets>', 'comma-separated CLIs (default: claude-code,opencode)')
  .option('--cwd <dir>', 'project root', process.cwd())
  .action((options: { cwd: string; targets?: string }) => {
    try {
      for (const line of installContextToSkill(options.cwd, options.targets)) console.log(line)
      console.log('In the original conversation, use /context-to-skill [topic] in Claude Code or mention @context-to-skill in a normal OpenCode message.')
    } catch (error) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  })

program
  .command('compile')
  .description('Compile project pipeline sources into committed manifests')
  .argument('[source]', 'path to one .pipeline.ts or .cf.yaml source')
  .option('--cwd <dir>', 'project root')
  .option('--check', 'report manifest drift without writing')
  .action(async (source: string | undefined, options: { cwd?: string; check?: boolean }) => {
    if (!await runCompileCommand(source, options)) process.exitCode = 1
  })

// validate 的分支语义（退出码契约，CI 可据此判断）：
// - 读文件失败       → stderr "cannot read file" + exit 1
// - loadPipeline 失败（涵盖 YAML 语法错、schema 错、图错三类，
//   统一收敛为 ok:false）→ stderr "INVALID" + 明细 + exit 1
// - 校验通过但有 warnings → 逐条 console.warn，不阻断、照常成功
// - 完全干净         → stdout "OK ..." + exit 0
// 流纪律：结果走 stdout（可被管道/脚本消费），问题与警告走 stderr。
// 各 console 输出的文本保持英文，便于跨终端复制与检索。
program
  .command('validate')
  .description('Validate a pipeline DSL file')
  .argument('<file>', 'path to *.cf.yaml')
  .action((file: string) => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      console.error(`cannot read file: ${file}`)
      process.exit(1)
    }
    const result = loadPipeline(text)
    if (!result.ok) {
      console.error(`INVALID ${file}\n${result.error}`)
      process.exit(1)
    }
    for (const w of result.warnings) {
      console.warn(`warning [${w.code}] ${w.message}`)
    }
    console.log(`OK ${file} (${result.pipeline.nodes.length} nodes, ${result.pipeline.edges.length} edges)`)
  })

program
  .command('run')
  .description('Run a managed manifest or inspect a legacy execution plan')
  .argument('<file>', 'path to *.manifest.json (or *.cf.yaml for --plan)')
  .option('--plan', 'print the execution plan without running tasks')
  .option('--target <target>', 'target CLI')
  .option('--json', 'print the plan as JSON')
  .option('--cwd <dir>', 'working directory')
  .option('--inputs <json>', 'declared inputs as a JSON object')
  .option('--state-dir <dir>', 'directory containing runs.sqlite (defaults to project .caesarflow)')
  .action(async (file: string, opts: { plan?: boolean; target?: string; json?: boolean; cwd?: string; inputs?: string; stateDir?: string }) => {
    if (!opts.plan) {
      await runManagedFile(file, opts)
      return
    }
    const cwd = resolve(opts.cwd ?? process.cwd())
    const filePath = resolve(cwd, file)
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      console.error(`cannot read file: ${filePath}`)
      process.exit(2)
    }
    const result = loadPipeline(text)
    if (!result.ok) {
      console.error(`INVALID ${filePath}\n${result.error}`)
      process.exit(2)
    }
    try {
      const plan = buildRunPlan(result.pipeline, opts.target as CliId | undefined)
      for (const warning of [...result.warnings.map(item => `[${item.code}] ${item.message}`), ...plan.warnings]) {
        console.warn(`warning ${warning}`)
      }
      console.log(formatRunPlan(plan, opts.json === true))
    } catch (error: unknown) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(2)
    }
  })

program.command('runs')
  .description('Inspect, cancel, approve or retry managed runs')
  .argument('<action>', 'list | show | events | cancel | approve | reject | retry')
  .argument('[id]', 'run id')
  .option('--cwd <dir>', 'project root', process.cwd())
  .option('--state-dir <dir>', 'directory containing runs.sqlite (defaults to project .caesarflow)')
  .option('--confirm', 'confirm an interrupted task can be rerun')
  .action(async (action: string, id: string | undefined, opts: { cwd: string; stateDir?: string; confirm?: boolean }) => manageRun(action, id, opts))

// deploy 的分支语义（退出码契约）：
// - 读文件失败 → stderr "cannot read file" + exit 1
// - loadPipeline 失败 → 与 validate 相同的 stderr "INVALID" + exit 1
//   （由 makeDeployFlow 收敛为 invalid-dsl 状态，这里只负责展示）
// - loader warnings → stderr "warning [code] message"，不阻断（镜像 validate）
// - 显式 --targets 不在 pipeline.targets 里 → stderr 报错 + exit 1
// - checkTemplates 有缺失模板 → stderr "missing template(s):" + exit 1（零落盘）
// - compile / diff 抛错 → stderr "error: ..." + exit 1（不吐原始堆栈）
// - 全部 unchanged → stdout "nothing to deploy" + exit 0（不写盘、不产生备份）
// - 有变更：打印 plan（逐文件 +/~/= 与修改行数，预览含 unchanged）→ 无 --yes
//   时分两路：交互终端（stdin TTY）走 @clack/prompts confirm——选 no、
//   Ctrl-C、esc 一律中止 exit 0（用户的显式选择，不算失败；返回值是
//   boolean | CANCEL_SYMBOL，须叠加 isCancel 判定）；非交互 stdin（CI/管道）
//   confirm 永不落定 → 打印放弃原因 exit 1（要求的工作没有发生，CI 必须
//   能看到失败）。写盘阶段只写 create/modify 文件——unchanged 不重写、
//   不进备份（预览与写入的文件集刻意不同）。
// 覆盖已存在文件前 core 会先备份到 .caesarflow/backup/<ts>-<rand>/，
// 供 `recastflow rollback` 原样恢复（备份即部署前现场，restore 原样取回）。
// 已知局限：rollback 只还原被覆盖文件的旧版本，不删除部署新建的文件——
// 新文件当初不存在，无"上一个版本"可回退，需手工清理。
// 编排本体（targets 校验/模板闸门/编译/diff/写盘）在 @recastflow/adapters
// flow.ts（makeDeployFlow + executePlans），这里只做参数解析、状态分派与
// 结果呈现——server 复用同一编排，保证两条入口行为一致。
program
  .command('deploy')
  .description('Compile a pipeline and write native config files into the current project')
  .argument('<file>', 'path to *.cf.yaml')
  .option('--targets <targets>', 'comma-separated subset of pipeline targets')
  .option('--yes', 'skip confirmation prompt')
  .action(async (file: string, opts: { targets?: string; yes?: boolean }) => {
    await runDeploy(file, opts)
  })

// deploy 编排本体（Plan 3 提为独立函数）：init 向导落盘后的 "Deploy now?"
// 也调用 runDeploy——两条入口共享同一套语义（targets 子集校验、模板闸门、
// diff 预览、确认、写盘、备份），避免复制粘贴产生行为漂移。action 只剩
// 参数透传。
async function runDeploy(file: string, opts: { targets?: string; yes?: boolean }): Promise<void> {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    console.error(`cannot read file: ${file}`)
    process.exit(1)
  }
  // 显式 --targets 必须是 pipeline.targets 的子集：逗号分隔容忍空格与空段
  // （trim + 去空），清洗后为空视为用户输入错误；缺省传空数组 =
  // 编排层按"全部 pipeline.targets"规划
  const requested: string[] = opts.targets
    ? opts.targets
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t !== '')
    : []
  if (opts.targets !== undefined && requested.length === 0) {
    console.error('error: no valid targets in --targets')
    process.exit(1)
  }
  // 编排可能抛错（模板片段断言、路径安全闸门等）——收敛为一行 error，
  // 不吐堆栈；规划成功前零落盘
  let flow: PlanDeployResult
  try {
    flow = makeDeployFlow(process.cwd(), text, requested)
  } catch (e: unknown) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
  switch (flow.status) {
    case 'invalid-dsl':
      console.error(`INVALID ${file}\n${flow.error}`)
      process.exit(1)
    case 'invalid-targets':
      console.error(flow.error)
      process.exit(1)
    case 'missing-templates':
      console.error('missing template(s):')
      for (const i of flow.issues) console.error(`  - ${i.template} (node ${i.node})`)
      process.exit(1)
  }
  // loader warnings 非阻断：与 validate 相同的格式与流向（stderr），
  // 让 deploy 也能看到 schema/graph 之外的可疑信号
  for (const w of flow.warnings) {
    console.warn(`warning [${w.code}] ${w.message}`)
  }
  // plan 预览：unchanged 也要展示（plans 均可用），与 planned 同一渲染
  for (const p of flow.plans) {
    // 计数为 0 的段省略：全 unchanged 时输出 "4 unchanged" 而非 "0 create, ..."
    const parts: string[] = []
    if (p.counts.create > 0) parts.push(`${p.counts.create} create`)
    if (p.counts.modify > 0) parts.push(`${p.counts.modify} modify`)
    if (p.counts.unchanged > 0) parts.push(`${p.counts.unchanged} unchanged`)
    console.log(`plan: ${p.target} — ${parts.join(', ')}`)
    for (const d of p.diffs) {
      const mark = d.status === 'create' ? '+' : d.status === 'modify' ? '~' : '='
      const extra = d.status === 'modify' ? ` (${diffLines(d.before ?? '', d.after)} lines changed)` : ''
      console.log(`  ${mark} ${d.path}${extra}`)
    }
  }
  if (flow.status === 'unchanged') {
    console.log('nothing to deploy (all unchanged)')
    return
  }
  const changedTotal = flow.plans.reduce((n, p) => n + p.counts.create + p.counts.modify, 0)
  if (!opts.yes && process.stdin.isTTY) {
    const active = flow.plans.filter((p) => p.counts.create + p.counts.modify > 0)
    const ok = await confirm({ message: `Write ${changedTotal} file(s) for ${active.length} target(s)?` })
    // confirm 返回 boolean | typeof CANCEL_SYMBOL（@clack/prompts
    // dist/index.d.mts:337）——CANCEL_SYMBOL 是 truthy symbol，只判 !ok
    // 会漏掉取消（选 no 之外还有 Ctrl-C / esc）继续写盘，故叠加 isCancel
    if (!ok || isCancel(ok)) {
      console.log('aborted')
      return
    }
  } else if (!opts.yes) {
    // 非交互环境（CI/管道）confirm 读不到输入、promise 永不落定 →
    // 进程静默退出，用户得不到任何反馈。要求的工作没有发生，
    // 以 exit 1 让 CI 看到失败——绝不猜测执行，需要无人值守请用 --yes
    console.error('aborted (non-interactive stdin; use --yes)')
    process.exit(1)
  }
  // 只写 create/modify 文件：unchanged 不重写（不碰 mtime）、不进备份；
  // 预览仍列出全部文件，此处文件集刻意收窄。计数取自实际写入
  const results = executePlans(process.cwd(), flow.plans)
  for (const r of results) {
    if (r.written === 0) {
      console.log(`unchanged: ${r.target} — nothing written`)
      continue
    }
    console.log(`deployed: ${r.target} — ${r.written} file(s)`)
    if (r.backupDir) console.log(`  backup: ${r.backupDir}`)
  }
  // 安装即监控（Plan 6 锁定决策）：deploy 的编译产物自带同一套 v2 钩子，写盘
  // 成功即监控已开启——明示这一语义，用户不必以为还要另跑 observe。只在
  // 写盘成功路径出现（unchanged 早退 / aborted / 出错分支都不加）。
  console.log('Monitoring enabled. Watch live sessions: recastflow ui')
}

// rollback 的分支语义：有备份 → stdout "restored N file(s)" + 逐文件清单 + exit 0；
// 无备份 → stdout 提示 + exit 0（回滚是幂等的无事操作，不算错误）。
// 语义局限同 deploy 处注释：只还原被覆盖文件，不删除部署新建的文件。
program
  .command('rollback')
  .description('Restore the previous versions of overwritten files from the last backup (does not remove newly created files)')
  .action(() => {
    const restored = rollbackLast(process.cwd())
    if (restored.length === 0) {
      console.log('nothing to roll back (no backup found)')
      return
    }
    console.log(`restored ${restored.length} file(s):\n${restored.map((p) => `  - ${p}`).join('\n')}`)
  })

// observe 的分支语义（Plan 6，退出码契约）：
// - --targets 含未知值 / 清洗后为空 → stderr 一行 + exit 1（与 deploy 的
//   --targets 同样的立即报错纪律：拼错的 target 装了错钩子更难排查）
// - 成功 → 安装双 CLI 钩子（与 deploy 共享 adapters 的 installObservers，
//   「安装即监控」同一套 v2 钩子）+ stdout 逐 target 结果 + 「监控已开启」
//   与 `recastflow ui` 入口提示，exit 0
// - 幂等：重跑全 unchanged（同一 executePlans 的 diff 语义，零写盘零备份），
//   仍 exit 0 并重复入口提示
// - 与 deploy 的唯一安装差异：不建 pipelines/、不落任何 pipeline 产物
//   （观察模式：图从实际行为生长）——边界由 installObservers 保证
// 命令逻辑（targets 解析/安装执行/输出格式化）在 ./observe.ts（可单测），
// 这里只做参数接线与流分派
program
  .command('observe')
  .description('Install session-monitoring hooks without deploying a pipeline')
  .option('--targets <targets>', 'comma-separated CLIs to instrument (default: claude-code,opencode)')
  .action((opts: { targets?: string }) => {
    const parsed = parseObserveTargets(opts.targets)
    if (!parsed.ok) {
      console.error(`error: ${parsed.error}`)
      process.exit(1)
    }
    // flow.ts 错误契约：调用方自行 try/catch 收敛——mkdir/写盘失败（只读
    // 项目根、EACCES/ENOSPC）不能向用户吐原始堆栈（与 deploy 侧同风格）
    try {
      const r = runObserve(process.cwd(), parsed.targets)
      if (r.status === 'invalid-targets') {
        console.error(`error: ${r.error}`)
        process.exit(1)
      }
      for (const line of formatObserveOutcome(r)) console.log(line)
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(1)
    }
  })

// init 的分支语义（Plan 3，退出码契约）：
// - 非 TTY（CI/管道）→ stderr "init is interactive; run it in a terminal" +
//   exit 1——向导读不到输入，绝不猜测执行
// - 任一提问 Ctrl-C / esc → cancel('cancelled') + 正常返回（用户显式取消，
//   不算失败，与 deploy 里 confirm 取消同构）
// - targets 提问（multiselect，required）→ template 提问（select，内置表
//   四选一）→ 纯逻辑件落盘：buildPipelineYaml / nextAvailablePath 在
//   ./init.ts（可单测），这里只做交互编排与结果呈现
// - 落盘路径 <cwd>/pipelines/<template>.cf.yaml：父目录不存在则递归创建，
//   同名文件已存在时 -2/-3 递增找空位，绝不覆盖已有文件
// - 落盘后 "Deploy now?" → 确认则复用 runDeploy（与 deploy 命令同一编排；
//   无 --yes → TTY 内交互 confirm 照旧）
program
  .command('init')
  .description('Generate a pipeline YAML from a builtin template (interactive)')
  .action(async () => {
    if (!process.stdin.isTTY) {
      console.error('init is interactive; run it in a terminal')
      process.exit(1)
    }
    intro('recastflow init')
    const targets = await multiselect({
      message: 'Target CLIs',
      options: CLI_IDS.map((id) => ({ value: id, label: id })),
      required: true,
    })
    if (isCancel(targets)) {
      cancel('cancelled')
      return
    }
    const template = await select({
      message: 'Pipeline template',
      // label 只放模板键；描述走 hint（sel右侧灰字）——未来出现无描述的
      // 模板时不会残留 " — " 尾巴
      options: Object.entries(BUILTIN_PIPELINES).map(([k, v]) => ({
        value: k,
        label: k,
        hint: v.description ?? '',
      })),
    })
    if (isCancel(template)) {
      cancel('cancelled')
      return
    }
    const text = buildPipelineYaml(template, targets)
    const path = nextAvailablePath(process.cwd(), `${template}.cf.yaml`)
    // 落盘护栏：EACCES/ENOSPC 等写盘失败收敛为一行 cancel 提示，不吐原始
    // 堆栈（与 validate/deploy 的 error 收敛同构）。mkdir 一并纳入同一
    // 护栏——目录建不出来（如项目根只读）用户看到的也是同一个"cannot write"
    try {
      mkdirSync(join(process.cwd(), 'pipelines'), { recursive: true })
      writeFileSync(path, text)
    } catch {
      cancel(`cannot write ${path}`)
      return
    }
    outro(`created ${path}`)
    const deployNow = await confirm({ message: 'Deploy now?' })
    if (!isCancel(deployNow) && deployNow) {
      await runDeploy(path, { yes: false })
    }
    // observe 用法提示（Plan 6）：向导只覆盖编排模式（先定义后部署）；不部署
    // pipeline 也能监控（安装即监控），结尾一行指路——不改向导问题集
    console.log('tip: run "recastflow observe" to monitor sessions without deploying a pipeline')
  })

// ui 的分支语义（Plan 3，退出码契约）：
// - --port 非整数/越界（<0 或 >65535）→ stderr 一行 + exit 1
// - listen 失败（EADDRINUSE 等）→ stderr 一行 error（消息含系统原因，如
//   "listen EADDRINUSE ..."）+ exit 1，不吐堆栈——静默退出会让用户误以为
//   服务已在后台运行
// - 成功 → 打印实际监听 URL（--port 0 时取 server.server.address().port
//   的真实端口）与 API 一览；浏览器打不开不影响服务本身。
// - SIGINT / SIGTERM → 优雅关闭：server.close() 先触发 preClose（终结
//   SSE 连接）再 onClose（关 chokidar watcher），close 回调里 exit 0；
//   3s 兜底强退（close 意外挂起时不留僵尸进程）；双信号幂等（shuttingDown
//   守卫，重复 Ctrl-C 不会二次 close）
// - webDist 条件接口：npm 包内或工作区中存在 Web 构建产物才托管
// - --projects <dir>（Plan 5 多项目 → Plan 6 免摩擦）：扫描 dir 下一层含
//   pipelines/ 或 .caesarflow/ 标记的子目录注册为可切换根；扫描失败/零命中
//   也照常启动（单项目兜底），一行日志让用户看见注册数。目录本身传给
//   server（projectsDir）——GET /api/projects 每次重扫：observe 装完浏览器
//   刷新即见新项目，免 ui 重启。缺省时不传 projectsDir 键，行为与既往版本
//   完全一致
program
  .command('bind')
  .description('Bind recastflow monitoring to user-level CLI configuration')
  .option('--global', 'modify user-level Claude Code / opencode configuration')
  .option('--targets <targets>', 'comma-separated CLIs to instrument (default: claude-code,opencode)')
  .option('--no-token-usage', 'do not configure Claude Code token usage collection')
  .option('--port <port>', 'port of the local workbench that receives token usage', '4317')
  .action((opts: { global?: boolean; targets?: string; tokenUsage?: boolean; port: string }) => {
    if (opts.global !== true) {
      console.error('error: bind requires --global (project-level binding remains available via observe)')
      process.exit(1)
    }
    const parsed = parseObserveTargets(opts.targets)
    if (!parsed.ok) {
      console.error(`error: ${parsed.error}`)
      process.exit(1)
    }
    try {
      const result = bindGlobal({ targets: parsed.targets as CliId[], tokenUsage: opts.tokenUsage, port: Number(opts.port) })
      console.log(`global monitoring bound: ${result.targets.join(', ')}`)
      console.log(`data: ${result.paths.dataRoot}`)
      const tokenUsage = result.tokenUsage
      if (tokenUsage?.status === 'managed') {
        console.log(`token usage: Claude Code reports to ${tokenUsage.endpoint} (restart Claude Code to apply)`)
      } else if (tokenUsage?.status === 'conflict') {
        console.log(`token usage: not configured, Claude settings already define ${tokenUsage.keys.join(', ')}`)
      } else if (tokenUsage?.status === 'disabled') {
        console.log('token usage: disabled')
      }
      console.log('open either CLI in any project; run "recastflow ui --global" to open the workbench')
    } catch (error: unknown) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  })

program
  .command('unbind')
  .description('Remove recastflow entries from user-level CLI configuration')
  .option('--global', 'modify user-level Claude Code / opencode configuration')
  .option('--targets <targets>', 'comma-separated CLIs to unbind (default: claude-code,opencode)')
  .action((opts: { global?: boolean; targets?: string }) => {
    if (opts.global !== true) {
      console.error('error: unbind requires --global')
      process.exit(1)
    }
    const parsed = parseObserveTargets(opts.targets)
    if (!parsed.ok) {
      console.error(`error: ${parsed.error}`)
      process.exit(1)
    }
    try {
      const result = unbindGlobal({ targets: parsed.targets as CliId[] })
      console.log(`global monitoring unbound: ${result.targets.join(', ')}`)
      console.log('session history and all unrelated user configuration were preserved')
    } catch (error: unknown) {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    }
  })

program
  .command('doctor')
  .description('Check global bindings, Node, directories and local service health')
  .action(async () => {
    const result = await diagnoseGlobal()
    for (const check of result.checks) console.log(`${check.ok ? 'OK' : 'FAIL'} ${check.name}: ${check.detail}`)
    if (result.url !== undefined) console.log(`url: ${result.url}`)
    if (result.checks.some((check) => !check.ok)) process.exitCode = 1
  })

program
  .command('ui')
  .description('Start the local server and open the web UI in a browser')
  .option('--port <port>', 'port to listen on', '4317')
  .option('--no-open', 'do not open the browser')
  .option('--projects <dir>', 'register subdirectories of <dir> containing pipelines/ or .caesarflow/ as switchable projects')
  .option('--global', 'open the lazily started global multi-project workbench')
  .action(async (opts: { port: string; open: boolean; projects?: string; global?: boolean }) => {
    if (opts.global === true) {
      try {
        refreshGlobalBinding()
        const runtime = await ensureGlobalService({ refreshWorkbench: true })
        const url = `http://127.0.0.1:${runtime.port}`
        console.log(`recastflow global ui listening on ${url}`)
        if (opts.open) openBrowser(url)
      } catch (error: unknown) {
        console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
      return
    }
    const port = Number(opts.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`error: invalid port: ${opts.port}`)
      process.exit(1)
    }
    const webDist = findWebDist()
    const projectsDir = opts.projects
    // 启动扫描一次只为日志里的注册数（用户可见反馈）；目录本身交给 server
    // ——之后的新根（observe 装出）由 server 在 GET /api/projects 重扫发现，
    // 本进程不再参与
    const initialProjects = projectsDir !== undefined ? scanProjectRoots(projectsDir) : []
    if (projectsDir !== undefined) {
      console.log(`registered ${initialProjects.length} project(s) from ${projectsDir}`)
    }
    const server = buildServer({
      projectRoot: process.cwd(),
      ...(projectsDir !== undefined ? { projectsDir } : {}),
      ...(webDist !== undefined ? { webDist } : {}),
    })
    try {
      await server.listen({ port, host: '127.0.0.1' })
    } catch (e: unknown) {
      console.error(`error: ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
    const addr = server.server.address()
    const actualPort = addr !== null && typeof addr === 'object' ? addr.port : port
    const url = `http://127.0.0.1:${actualPort}`
    console.log(`recastflow ui listening on ${url}`)
    console.log('API: GET /api/pipelines · GET /api/sessions · SSE /api/sessions/:id/stream')
    if (opts.open) openBrowser(url)
    let shuttingDown = false
    const shutdown = (): void => {
      if (shuttingDown) return
      shuttingDown = true
      const force = setTimeout(() => process.exit(0), 3_000)
      server.close(() => {
        clearTimeout(force)
        process.exit(0)
      })
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })

// 统计 before/after 按行号对齐后内容不同的行数（含长度差），供 modify
// 预览展示 "(N lines changed)"——粗粒度提示改动规模，非精确 diff
function diffLines(before: string, after: string): number {
  const b = before.split('\n')
  const a = after.split('\n')
  let n = 0
  for (let i = 0; i < Math.max(b.length, a.length); i++) {
    if (b[i] !== a[i]) n++
  }
  return n
}

program.parseAsync()
