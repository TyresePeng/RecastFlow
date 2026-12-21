/**
 * @file @recastflow/adapters 公共 barrel：下游包（cli/server）的唯一导入面。
 *
 * 刻意白名单（非 export *）：只放行"下游要消费"的稳定 API——
 * - 适配器实例与注册表：编译调度按 target 取 adapter（registry.ADAPTERS）
 * - 内置模板表与解析/校验入口：cli 侧 check/resolve 流程使用
 * - detect 助手（which / detectDetails）与产物路径约定、正文拼装：
 *   上游文本层面的公共约定
 * - 部署编排（flow）：plan/execute 两段式——cli 与 server 共用的
 *   "编译调度 + diff 预览 + 写盘" 编排层（cli deploy 动作即其消费者）
 *
 * compile 内部管道件（assertSafeSegment、delegateBody、flowSection 的
 * 上游/下游拼装细节等）保留为包内私有——adapter 内部经深路径 './shared.js'
 * 导入属包内使用，不受此白名单约束；避免下游依赖实现细节，重组内部文件时
 * 公共 API 保持稳定。
 */
export { claudeCodeAdapter, mergeClaudeSettings, CLAUDE_SETTINGS_PATH } from './claude-code.js'
export { opencodeAdapter } from './opencode.js'
export { ADAPTERS } from './registry.js'
export {
  BUILTIN_AGENT_TEMPLATES, BUILTIN_SKILLS, BUILTIN_PIPELINES,
  resolveAgentTemplate, resolveSkillTemplate, resolveSkillContent, checkTemplates,
  listLocalSkills, parseSkillMarkdown, skillArtifactPath, LOCAL_SKILLS_DIR,
} from './templates.js'
export type { AgentTemplate, TemplateIssue, TemplateSource, ParsedSkill, ResolvedSkill } from './templates.js'
export { ARTIFACT_ROOT, artifactPath, renderFrontmatter, flowSection, entryCommand, which, detectDetails } from './shared.js'
export { planDeploy, executePlans, makeDeployFlow, planSkillsDeploy, deploySkills, planObservers, installObservers, toUserScope } from './flow.js'
export type { DeployPlan, PlanDeployResult, SkillsPlanResult, SkillsDeployResult, SkillsExecuteResult, ObserverPlanResult, ObserverInstallResult, DeployScopeOptions } from './flow.js'
export { hasProjectMarker, scanProjectRoots } from './projects.js'
export {
  BOOTSTRAP_MJS_SOURCE, BOOTSTRAP_AGENTS_START, BOOTSTRAP_AGENTS_END, BOOTSTRAP_STATE_FILE,
  MAX_BOOTSTRAP_SKILLS, readBootstrapState, writeBootstrapState, resolveBootstrapSkills,
  renderBootstrapContext, renderOpencodeAgentsBlock, upsertManagedBlock, stripManagedBlock,
  syncOpencodeBootstrap, removeOpencodeBootstrap, inspectBootstrap, syncClaudeBootstrap,
} from './bootstrap.js'
export type { BootstrapIntensity, BootstrapDefaultIntensity, BootstrapState, ResolvedBootstrapSkill } from './bootstrap.js'
export { parseGitHubSource } from './github.js'
export type { GitHubSource, ParsedGitHubSource } from './github.js'
