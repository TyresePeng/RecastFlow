/**
 * @file DSL 中目标 CLI 的常量定义。
 *
 * RecastFlow v1 只对接两家终端 AI CLI，pipeline 的 `targets`（schema.ts）、
 * 会话事件的 `cli`（session.ts）与 adapter 注册（adapter.ts）都引用这里的
 * 同一份取值集合，保证"支持哪些 CLI"全仓单一来源。
 */

/**
 * 受支持的目标 CLI id 列表（`as const` 使每个元素成为字面量类型）。
 *
 * - `claude-code`：Claude Code，编译产物落在 `.claude/`
 *   （agents/skills/settings.json hooks，见设计文档 §4 编译映射）
 * - `opencode`：opencode，编译产物落在 `.opencode/`（agent/skills/plugins）
 *
 * 为何只有两个：设计文档核心决策记录（§1）——codex 无 subagent/hooks 机制，
 * v1 移除，adapter 接口已预留、v2 可加回。
 *
 * v2 扩展方式：在数组末尾追加新 id 即可——TARGETS、schema 的 `z.enum`、
 * session 事件的 `cli` 校验都会自动跟随；再为该 id 实现一个 CliAdapter
 * 即完成接入。
 */
export const CLI_IDS = ['claude-code', 'opencode'] as const

/** 合法 CLI id 的字面量联合类型，等价于 `CLI_IDS` 的元素类型。 */
export type CliId = (typeof CLI_IDS)[number]
