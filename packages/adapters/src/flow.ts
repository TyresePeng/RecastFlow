/**
 * @file 部署编排（plan → execute 两段式）：把 cli `deploy` 动作里的内联流程
 * 提取为可复用的纯编排层。
 *
 * 编译调度（spec §2）落在 adapters 层而非 core 的原因：编译按 target 分派到
 * ADAPTERS 注册表，而 core 不能依赖 adapters（依赖方向 core ← adapters），
 * 且 cli / server 两个下游都要走同一条编排链路，放任何一边都会让另一边
 * 重复实现或反向依赖——adapters 是唯一同时认识"编译"与"部署原语"的位置。
 *
 * 两段式契约：
 * - {@link planDeploy}：只读规划（compile + diff），零落盘——返回的计划
 *   即用户确认时看到的内容，确认与写入之间不重编译；
 * - {@link executePlans}：按计划的 write 子集写盘（含备份），是唯一的
 *   写盘入口。
 *
 * Plan 6 追加两条编排：settings.json **合并写**（claude-code 的用户配置
 * 绝不整体覆盖——planDeploy 在 diff 前统一应用 mergeClaudeSettings，预览与
 * 实写共用同一份合并结果）；本地技能 standalone 部署（{@link planSkillsDeploy}
 * / {@link deploySkills}，供 web 技能库"部署到 targets"调用，复用同一套
 * plan/execute 原语）。
 *
 * 错误传播：compile / diff 可能抛错（模板片段断言 assertSafeSegment、路径
 * 安全闸门 assertSafePath 等）——本层不吞异常，原样向调用方传播；调用方
 * （cli / server）必须自行 try/catch 包住 planDeploy / makeDeployFlow，
 * 收敛为一行错误展示，不向用户吐原始堆栈。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CompiledFile, FileDiff, Pipeline, Target, ValidationIssue } from '@tyrese_guo_peng/recastflow-core'
import { deployFiles, diffCompiled, loadPipeline, TARGETS } from '@tyrese_guo_peng/recastflow-core'
import { CLAUDE_SETTINGS_PATH, mergeClaudeSettings, observerArtifacts as claudeObserverArtifacts } from './claude-code.js'
import { observerArtifacts as opencodeObserverArtifacts } from './opencode.js'
import { ADAPTERS } from './registry.js'
import { checkTemplates, listLocalSkills, resolveSkillContent, skillArtifactPath } from './templates.js'
import type { TemplateIssue } from './templates.js'
import { renderFrontmatter } from './shared.js'

/** 全部合法 target id（deploySkills 无 pipeline.targets 可校验，以联合取值域为准）。 */
const ADAPTER_KEYS: readonly string[] = TARGETS
const TARGET_SET = new Set<string>(ADAPTER_KEYS)

/** 单个 target 的部署计划：预览（files/diffs/counts）与写入子集（write）。 */
export type DeployPlan = {
  /** 编译目标（pipeline.targets 的成员，已过子集校验） */
  target: Target
  /** 该 target 的全部编译产物（预览展示用，含 unchanged） */
  files: CompiledFile[]
  /** 与磁盘现状的逐文件 diff，与 files 同序同长（diffCompiled 保持输入顺序） */
  diffs: FileDiff[]
  /** 非 unchanged 子集——executePlans 的唯一写盘输入；全 unchanged 时为空 */
  write: CompiledFile[]
  /** diff 状态计数，create + modify + unchanged === files.length */
  counts: { create: number; modify: number; unchanged: number }
}

/**
 * 部署规划结果（判别联合，以 status 收窄）：
 *
 * - `planned` / `unchanged`：plans 均可用（unchanged 也要展示逐 target 预览）；
 *   warnings 为 loader 的 warning 级问题（ORPHAN_NODE 等），planDeploy 直调时
 *   恒为空数组——warnings 只能来自 yaml 文本解析，由 makeDeployFlow 透传
 * - `invalid-dsl`：yaml 解析/schema/图校验失败（仅 makeDeployFlow 产生）
 * - `invalid-targets`：请求的 target 不在 pipeline.targets 里
 * - `missing-templates`：存在解析不到的模板引用，整单阻塞、零落盘
 */
export type PlanDeployResult =
  | { status: 'planned'; plans: DeployPlan[]; warnings: ValidationIssue[] }
  | { status: 'unchanged'; plans: DeployPlan[]; warnings: ValidationIssue[] }
  | { status: 'invalid-dsl'; error: string }
  | { status: 'invalid-targets'; error: string }
  | { status: 'missing-templates'; issues: TemplateIssue[] }

/**
 * settings.json 合并写（Plan 6）：compile 产出的 settings.json 只是"recastflow
 * hooks 段"，直接写会整体覆盖用户的 `.claude/settings.json`。本层在 diff 之前
 * 统一应用 {@link mergeClaudeSettings}（读磁盘现状 → 保留用户键与 hooks →
 * 替换 recastflow 条目）——放在编排层而非 compile 的原因：compile 是纯函数
 * （无 IO），而合并必须读磁盘；且 diff 预览与实写必须看到同一份合并结果，
 * 一次应用（plan 阶段）即可同时满足两者（plan.write 携带合并后的内容）。
 */
function withSettingsMerged(files: CompiledFile[], projectRoot: string): CompiledFile[] {
  return files.map(f => {
    if (f.path !== CLAUDE_SETTINGS_PATH) return f
    const abs = join(projectRoot, f.path)
    const existing = existsSync(abs) ? readFileSync(abs, 'utf8') : null
    return { ...f, content: mergeClaudeSettings(existing, f.content) }
  })
}

/**
 * 用户级部署的产物路径映射（全局库模式，web 工作台 deploy 用）：编译产物
 * 仍是"项目相对路径"形态，用户级部署把它们改写到 HOME 相对路径——
 *
 * - opencode：`.opencode/X` → `.config/opencode/X`（全局目录由宿主文档与
 *   二进制常量核实：`~/.config/opencode/{agent,command,skills}`；其中
 *   commands 是单数 `command`，与项目级复数 `commands` 不同名）；
 * - claude-code：`.claude/X` 形态在用户级同名（`~/.claude/agents` 等），
 *   路径不变；
 * - **托管文件剔除**（返回 null = 落盘前丢弃）：opencode 的观察插件
 *   `.opencode/plugins/caesarflow.ts` 与 claude 的观察注册
 *   `.claude/settings.json` / `.claude/hooks/**` 在用户级由 `bind --global`
 *   独家管理（指纹保护的托管写入）——部署若写到同一路径会覆盖全局观察
 *   配置，且部署产物里的观察器是项目级形态（相对 hook 脚本路径），在
 *   用户级根本无法工作，因此用户级部署只分发纯产物（agent/command/skill）。
 */
export function userScopePath(target: Target, path: string): string | null {
  if (target === 'opencode') {
    if (path.startsWith('.opencode/plugins/')) return null
    if (path.startsWith('.opencode/')) return '.config/opencode/' + path.slice('.opencode/'.length)
    return path
  }
  if (path.startsWith('.claude/settings.json') || path.startsWith('.claude/hooks/')) return null
  return path
}

/** 用户级部署选项：deployRoot 给定（通常为 HOME）即启用 user-scope 映射；
 * only = 白名单（单技能部署，缺省 undefined = 全部本地技能）；disabled =
 * 黑名单（库级禁用名单，恒过滤）。白名单与黑名单可叠加（先 only 再
 * disabled——单技能部署禁用技能时由 server 显式拒绝，编译层不做二次裁决）。 */
export type DeployScopeOptions = {
  deployRoot?: string
  disabled?: readonly string[]
  only?: readonly string[]
}

/** plan/execute 共用的 user-scope 改写：映射路径并丢弃被托管的产物。 */
/** 编译产物整体过一遍用户级路径映射（deployRoot 模式专用）。导出给 server
 * 复用——禁用技能的产物回收必须与编译层走同一条路径映射，防两套逻辑漂移。 */
export function toUserScope(target: Target, files: CompiledFile[]): CompiledFile[] {
  const mapped: CompiledFile[] = []
  for (const f of files) {
    const path = userScopePath(target, f.path)
    if (path !== null) mapped.push({ path, content: f.content })
  }
  return mapped
}

/**
 * 对 pipeline 的（子集）targets 做只读部署规划：校验 targets → 模板闸门 →
 * 逐 target 编译 + diff。零落盘、不产生备份。
 *
 * targets 为空数组时规划全部 pipeline.targets（镜像 cli `--targets` 缺省
 * 语义）；显式传入的 target 必须是 pipeline.targets 的子集，否则整单返回
 * invalid-targets（首个非法项即短路）。
 *
 * 编译顺序（先校验、再模板、后编译）保证错误路径零副作用：invalid-targets
 * 与 missing-templates 阶段尚未触碰任何 compile/diff。compile / diff 可能
 * 抛错——调用方必须 try/catch（见文件头错误传播说明）。
 */
export function planDeploy(
  projectRoot: string,
  pipeline: Pipeline,
  targets: string[],
  opts: DeployScopeOptions = {},
): PlanDeployResult {
  // 空数组 = 全部 targets；显式列表必须 ⊆ pipeline.targets，拼错立即报错
  const wanted = targets.length === 0 ? [...pipeline.targets] : targets
  for (const t of wanted) {
    if (!pipeline.targets.some((x) => x === t)) {
      return {
        status: 'invalid-targets',
        error: `target "${t}" is not in pipeline targets [${pipeline.targets.join(', ')}]`,
      }
    }
  }
  // 子集校验已保证每个 t ∈ pipeline.targets（Target 的取值域），收窄安全
  const selected = wanted as Target[]
  // 模板闸门：任何节点引用的模板不存在则整单阻塞，此时零落盘、零编译
  // （模板解析恒以 projectRoot——全局库模式下即库根——为技能来源）
  const issues = checkTemplates(projectRoot, pipeline)
  if (issues.length > 0) return { status: 'missing-templates', issues }
  // 用户级部署：deployRoot 给定 → 产物路径改写到用户目录并剔除托管文件；
  // diff/写盘都以 deployRoot 为根（备份随 deployFiles 落 deployRoot/.recastflow）
  const deployRoot = opts.deployRoot ?? projectRoot
  const plans: DeployPlan[] = []
  for (const t of selected) {
    let files = withSettingsMerged(ADAPTERS[t].compile(pipeline, projectRoot), projectRoot)
    if (opts.deployRoot !== undefined) files = toUserScope(t, files)
    const diffs = diffCompiled(deployRoot, files)
    // 写入子集 = 非 unchanged 文件：unchanged 不重写（不碰 mtime）、不进备份；
    // 预览仍列出全部文件，两个文件集刻意不同
    const write = files.filter((_, i) => diffs[i].status !== 'unchanged')
    const counts = {
      create: diffs.filter((d) => d.status === 'create').length,
      modify: diffs.filter((d) => d.status === 'modify').length,
      unchanged: diffs.filter((d) => d.status === 'unchanged').length,
    }
    plans.push({ target: t, files, diffs, write, counts })
  }
  const allUnchanged = plans.every((p) => p.counts.create + p.counts.modify === 0)
  return {
    status: allUnchanged ? 'unchanged' : 'planned',
    plans,
    warnings: [],
  }
}

/**
 * 执行部署计划：逐 target 只写 plan.write 子集（create/modify 文件），覆盖
 * 已存在文件前由 core deployFiles 备份到 `.caesarflow/backup/<ts>-<rand>/`。
 * write 为空的 target 完全跳过写盘（不触碰 deployFiles，不产生空备份目录），
 * 返回 written: 0 / backupDir: null——调用方据此展示 "nothing written" 行。
 * 返回顺序与输入 plans 一致。
 */
export function executePlans(
  projectRoot: string,
  plans: DeployPlan[],
): { target: Target; written: number; backupDir: string | null }[] {
  return plans.map((p) => {
    if (p.write.length === 0) return { target: p.target, written: 0, backupDir: null }
    const r = deployFiles(projectRoot, p.write)
    return { target: p.target, written: r.written.length, backupDir: r.backupDir }
  })
}

/**
 * yaml 文本入口：解析 → {@link planDeploy}，供 cli / server 直接消费一段
 * pipeline 文本。解析失败（yaml 语法/schema/图三类，loadPipeline 统一收敛）
 * 返回 invalid-dsl；成功则把 loader 的 warnings（warning 级图问题，如
 * ORPHAN_NODE）透传进 planned/unchanged 结果——planDeploy 本身不解析文本，
 * 直调它拿不到 warnings，只有经由本函数才有值。
 *
 * compile 抛错原样传播，调用方必须 try/catch（见文件头错误传播说明）。
 */
export function makeDeployFlow(projectRoot: string, yamlText: string, targets: string[]): PlanDeployResult {
  const loaded = loadPipeline(yamlText)
  if (!loaded.ok) return { status: 'invalid-dsl', error: loaded.error }
  const r = planDeploy(projectRoot, loaded.pipeline, targets)
  if (r.status === 'planned' || r.status === 'unchanged') {
    return { ...r, warnings: loaded.warnings }
  }
  return r
}

// ———— Plan 6：本地技能的 standalone 部署（deploySkills，web 技能库用）———

/** 技能部署的每 target 写盘结果，形状与 executePlans 的返回项一致（供将来 UI 用）。 */
export type SkillsExecuteResult = { target: Target; written: number; backupDir: string | null }

/** planSkillsDeploy 的只读结果：plans 与 planDeploy 同形，无 executed（零写盘）。 */
export type SkillsPlanResult =
  | { status: 'planned' | 'unchanged'; plans: DeployPlan[] }
  | { status: 'invalid-targets'; error: string }

/** deploySkills 的结果 = SkillsPlanResult + 每 target 写盘结果。 */
export type SkillsDeployResult =
  | { status: 'planned' | 'unchanged'; plans: DeployPlan[]; executed: SkillsExecuteResult[] }
  | { status: 'invalid-targets'; error: string }

/**
 * 只读规划：把本地技能（`<root>/skills/` 下的每个技能，opts.disabled 名单
 * 中的除外）编译到指定 targets。targets 为空数组 = 全部已知 target（镜像
 * planDeploy 缺省语义）；
 * 请求了未知 target 则整单 invalid-targets（deploySkills 没有可校验的
 * pipeline.targets，直接以 Target 联合取值域为准）。
 * 本地与内置同名 → 本地内容覆盖内置（resolveSkillContent 统一解析，与
 * compile/checkTemplates 判定一致）。
 * 技能正文是 standalone 版本（frontmatter name/description + 正文，无 Flow 段
 * ——deploySkills 没有 pipeline 上下文，Flow 段是 pipeline 编译专属）。
 */
export function planSkillsDeploy(projectRoot: string, targets: string[], opts: DeployScopeOptions = {}): SkillsPlanResult {
  const wanted = targets.length === 0 ? [...ADAPTER_KEYS] : targets
  for (const t of wanted) {
    if (!TARGET_SET.has(t)) {
      return { status: 'invalid-targets', error: `unknown target "${t}" (expected one of [${ADAPTER_KEYS.join(', ')}])` }
    }
  }
  const selected = wanted as Target[]
  // disabled：库级禁用名单（web 技能库的启用/禁用开关）——禁用的本地技能
  // 不参与编译（部署即跳过；已部署产物的回收由调用方负责，编译层零副作用）
  // only：白名单（单技能部署）——先白名单再黑名单
  const only = opts.only !== undefined ? new Set(opts.only) : null
  const disabled = new Set(opts.disabled ?? [])
  let names = listLocalSkills(projectRoot)
  if (only !== null) names = names.filter((name) => only.has(name))
  names = names.filter((name) => !disabled.has(name))
  const deployRoot = opts.deployRoot ?? projectRoot
  const plans: DeployPlan[] = selected.map((t) => {
    const compiled = names.map((name) => {
      const resolved = resolveSkillContent(name, projectRoot)
      // resolveSkillContent 与 listLocalSkills 同源（本地命中必有内容），防御兜底绝不触发
      if (!resolved) throw new Error(`local skill "${name}" vanished between listing and resolution`)
      const fm = renderFrontmatter({ name, description: resolved.description })
      return { path: skillArtifactPath(t, name), content: `${fm}\n${resolved.body}\n` }
    })
    // 项目级部署保持原路径；仅用户级（deployRoot 显式给定）才改写
    const files = opts.deployRoot !== undefined ? toUserScope(t, compiled) : compiled
    const diffs = diffCompiled(deployRoot, files)
    const write = files.filter((_, i) => diffs[i].status !== 'unchanged')
    const counts = {
      create: diffs.filter((d) => d.status === 'create').length,
      modify: diffs.filter((d) => d.status === 'modify').length,
      unchanged: diffs.filter((d) => d.status === 'unchanged').length,
    }
    return { target: t, files, diffs, write, counts }
  })
  const allUnchanged = plans.every((p) => p.counts.create + p.counts.modify === 0)
  return { status: allUnchanged ? 'unchanged' : 'planned', plans }
}

/**
 * standalone 技能部署（web 技能库"部署到 targets"按钮的直接入口）：
 * {@link planSkillsDeploy} → {@link executePlans} 一站式执行。invalid-targets
 * 短路返回；否则按计划写盘并回传每 target 的写盘结果。覆盖已有文件时由
 * deployFiles 产生备份，rollbackLast（core）原样可回滚——技能产物与 pipeline
 * 产物共用同一条备份/回滚通道，无新增语义。
 */
export async function deploySkills(projectRoot: string, targets: string[]): Promise<SkillsDeployResult> {
  const planned = planSkillsDeploy(projectRoot, targets)
  if (planned.status === 'invalid-targets') return planned
  return { ...planned, executed: executePlans(projectRoot, planned.plans) }
}

// ———— Plan 6：observe 安装编排（「安装即监控」，与 deploy 共用同一安装段）———

/**
 * target → observe 安装产物工厂。deploy 的 compile 安装段（hook 脚本 +
 * settings.json / opencode 插件）与 observe 安装取同一份产物函数——单一来源
 * 防漂移，两侧行为逐字节一致由 observers.test.ts 钉死。
 */
const OBSERVER_ARTIFACTS: Record<Target, () => CompiledFile[]> = {
  'claude-code': claudeObserverArtifacts,
  opencode: opencodeObserverArtifacts,
}

/**
 * observe 安装的只读规划结果（无 pipeline 上下文，target 取值域即联合全集，
 * 形状与 SkillsPlanResult 同构）。
 */
export type ObserverPlanResult =
  | { status: 'planned' | 'unchanged'; plans: DeployPlan[] }
  | { status: 'invalid-targets'; error: string }

/** installObservers 的结果 = ObserverPlanResult + 每 target 写盘结果（复用 SkillsExecuteResult——同一 executePlans 通道的产物）。 */
export type ObserverInstallResult =
  | { status: 'planned' | 'unchanged'; plans: DeployPlan[]; executed: SkillsExecuteResult[] }
  | { status: 'invalid-targets'; error: string }

/**
 * 只读规划：把「安装即监控」钩子段（claude-code hook 脚本 + settings 合并段、
 * opencode 插件）编译到指定 targets。targets 为空数组 = 全部已知 target
 * （镜像 planSkillsDeploy 缺省语义）；未知 target 整单 invalid-targets。
 *
 * claude-code settings.json 与 deploy 同径走 {@link withSettingsMerged}（diff
 * 前合并磁盘现状，保留用户既有键与 hooks）——两条入口对同一份 settings.json
 * 必须得出一致的合并结果，否则 deploy 与 observe 互相"看不见"对方的安装。
 */
export function planObservers(projectRoot: string, targets: string[]): ObserverPlanResult {
  const wanted = targets.length === 0 ? [...ADAPTER_KEYS] : targets
  for (const t of wanted) {
    if (!TARGET_SET.has(t)) {
      return { status: 'invalid-targets', error: `unknown target "${t}" (expected one of [${ADAPTER_KEYS.join(', ')}])` }
    }
  }
  const selected = wanted as Target[]
  const plans: DeployPlan[] = selected.map((t) => {
    const files = withSettingsMerged(OBSERVER_ARTIFACTS[t](), projectRoot)
    const diffs = diffCompiled(projectRoot, files)
    const write = files.filter((_, i) => diffs[i].status !== 'unchanged')
    const counts = {
      create: diffs.filter((d) => d.status === 'create').length,
      modify: diffs.filter((d) => d.status === 'modify').length,
      unchanged: diffs.filter((d) => d.status === 'unchanged').length,
    }
    return { target: t, files, diffs, write, counts }
  })
  const allUnchanged = plans.every((p) => p.counts.create + p.counts.modify === 0)
  return { status: allUnchanged ? 'unchanged' : 'planned', plans }
}

/**
 * observe 安装一站式入口（cli observe 命令的直接后端）：{@link planObservers}
 * → {@link executePlans} 一站式执行。安装成功后 best-effort 落 `.caesarflow/`
 * 监控标记（为何 best-effort 见函数内注释）——标记为 ui 注册可见性服务
 * （scanProjectRoots / server GET 重扫据此发现「监控已开启」的根），不是
 * 功能前提。invalid-targets 短路返回、零副作用；写盘行为（diff/备份/幂等）
 * 与 deploy 完全同径（同一 executePlans）。observe 不建 pipelines/、不落任何
 * pipeline 产物——观察模式与编排模式的唯一安装差异，注释与测试共同钉死此边界。
 */
export function installObservers(projectRoot: string, targets: string[]): ObserverInstallResult {
  const planned = planObservers(projectRoot, targets)
  if (planned.status === 'invalid-targets') return planned
  const executed = executePlans(projectRoot, planned.plans)
  // 安装成功后再落监控标记（mkdir 递归幂等，目录已存在是 no-op）：mkdir
  // 失败吞掉不报错——安装本身成功就算成功。预期失败模式全部是环境权限
  // 类：EROFS（只读挂载）/ EACCES·EPERM（受限 CI、沙箱、父目录属主不
  // 对）。标记只为 scanProjectRoots 的注册可见性存在，缺了它代价仅是
  // ui 项目列表不自动出现该根，hook 的会话落点由 server watchSessions
  // 按需 mkdir——因此这里不能让标记问题拖垮一次本已成功的安装；副作用
  // 为零也意味着 unchanged 重跑不要求项目根可写（T3 语义，且比"跳过
  // mkdir"更强）。
  //
  // 唯一被本吞错静默掩盖的真实误配置形态：.caesarflow 被同名**文件**占位
  // （mkdir 抛 EEXIST/ENOTDIR，同样被吞）。后果是「钩子已装但项目永不
  // 自动注册（scanProjectRoots 不认文件形态标记），hook 写会话也会失败」
  // ——但不拖垮安装：注册/标记语义在 projects.ts hasProjectMarker 处以
  // 目录形状判定收敛，此处保持 best-effort 不做二次体检。
  try {
    mkdirSync(join(projectRoot, '.caesarflow'), { recursive: true })
  } catch {
    // best-effort：见上方注释
  }
  return { ...planned, executed }
}
