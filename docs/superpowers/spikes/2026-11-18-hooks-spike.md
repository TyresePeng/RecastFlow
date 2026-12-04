# hooks spike — 事件通道验证（2026-11-18）

> 目的：为 Plan 2 的 Task 5（claude-code hooks 生成器）与 Task 6（opencode 插件生成器）确认两个 CLI 目标的运行时事件通道，明确可捕获的字段与 session id 命名差异。
> 本 spike 为纯研究，未修改任何 `packages/` 代码。

## 环境探测结果

| 目标 | 是否安装 | 版本 | 探测结果 |
| :-- | :-- | :-- | :-- |
| claude-code | 是 | 2.1.59 | `~/.claude/` 存在，CLI 已登录 |
| opencode | 是（`~/.nvm/versions/node/v22.16.0/bin/opencode`） | 1.19.0 | `~/.config/opencode/` 存在，且 node_modules 内含 `@opencode-ai/plugin`、`@opencode-ai/sdk`（本次验证的黄金来源） |

## claude-code 通道

### 验证方式：文档级（实测未完成）

实测尝试：在临时项目目录创建了 `.claude/settings.json`（PreToolUse matcher=Task + Stop 两个 command hook）与 spike 脚本，运行 `claude -p "..." --max-turns 4`：

- 第一次（默认权限）与第二次（`--dangerously-skip-permissions`）均在 60–90s 内无任何输出、hook 文件未生成（疑似非交互模式在该环境挂起，auth 状态本身正常）。
- 按约束终止实测，回退为官方文档验证：https://code.claude.com/docs/en/hooks（Hooks reference，2026-11 抓取）。
- 生成器落地后必须在 Task 5 的集成测试中补做一次真实 hook 触发验证。

### stdin JSON 结构（官方文档确认）

所有 hook 事件（经 stdin 收到 JSON）的公共字段：

| 字段 | 说明 |
| :-- | :-- |
| `session_id` | 当前会话 ID ✅（snake_case） |
| `prompt_id` | 当前用户 prompt 的 UUID（首个输入后才存在） |
| `transcript_path` | 会话转录 JSONL 路径（异步写入，可能滞后） |
| `cwd` | hook 触发时的工作目录 |
| `permission_mode` | `default` / `plan` / `acceptEdits` / `auto` / `dontAsk` / `bypassPermissions` |
| `hook_event_name` | 事件名（`PreToolUse` / `Stop` / ...） |
| `agent_id` / `agent_type` | 当 hook 在 subagent 内触发时携带，标识 subagent（tools 事件在 subagent 内同样触发） |

**PreToolUse** 额外字段：`tool_name`、`tool_input`、`tool_use_id`。
spawn subagent 的工具（现文档命名为 **Agent**，旧版为 **Task**）的 `tool_input`：

| 字段 | 类型 | 示例 |
| :-- | :-- | :-- |
| `prompt` | string | 子任务内容 |
| `description` | string | 简短描述 |
| `subagent_type` | string | `"general-purpose"`、`"Explore"` 等 ✅ |
| `model` | string | 可选模型别名 |

**Stop** 额外字段：`stop_hook_active`、`last_assistant_message`、`background_tasks`、`session_crons`（无 tool 字段）。

**对 subagent 生命周期更有用的专用事件**（比 PreToolUse 匹配 Task|Agent 更直接）：

- `SubagentStart`：input 含 `agent_id`、`agent_type`（matcher 可按 agent 类型过滤，如 `general-purpose`）
- `SubagentStop`：input 含 `agent_id`、`agent_type`、`agent_transcript_path`（subagent 自己的转录文件，位于主转录的 `subagents/` 子目录）、`last_assistant_message`、`stop_hook_active`

### 结论

- claude-code hooks 通道可用：`session_id` 必有，`hook_event_name` 必有；捕获 subagent 行为建议用 `SubagentStart`/`SubagentStop`（拿到 `agent_id` + `agent_transcript_path`），或 `PreToolUse` matcher=`Task|Agent` 拿 `tool_input.subagent_type`。
- 转录解析兜底路径也成立：`transcript_path` 指向主转录 JSONL，subagent 转录在其 `subagents/` 子目录。

## opencode 通道

### 验证方式：源码级（本机 1.19.0 的 `@opencode-ai/plugin` d.ts）+ 官方文档（插件安装/发现机制）

- 插件发现：`.opencode/plugins/*.ts|*.js` 自动加载（项目级），全局为 `~/.config/opencode/plugins/`；也可在 `opencode.json(c)` 的 `plugins` 数组里配置 npm 包或本地目录。来源：https://opencode.ai/docs/plugins（官方文档）。
- API 签名（来源：`~/.config/opencode/node_modules/@opencode-ai/plugin/dist/index.d.ts`，置信度：**源码级，最高**）：

```ts
type PluginInput = { client; project; directory; worktree; serverUrl; $; ... }
type Plugin = (input: PluginInput, options?: PluginOptions) => Promise<Hooks>

interface Hooks {
  // 通用事件总线（SDK Event，见下）
  event?: (input: { event: Event }) => Promise<void>

  // 工具调用前后
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: any },          // 可变更 args
  ) => Promise<void>
  "tool.execute.after"?: (
    input: { tool: string; sessionID: string; callID: string; args: any },
    output: { title: string; output: string; metadata: any },
  ) => Promise<void>

  // 其他可用 hook（均携带 sessionID）
  "chat.message"?: (input: { sessionID; agent?; model?; messageID?; variant? }, output: { message; parts }) => Promise<void>
  "chat.params" / "chat.headers" / "permission.ask" / "command.execute.before" / "shell.env" / ...
}
```

- SDK 事件总线中与会话/子代理相关的 `Event` 类型（`@opencode-ai/sdk/dist/gen/types.gen.d.ts`）：

| 事件 | properties |
| :-- | :-- |
| `session.created` / `session.updated` | `info: Session`，其中 `Session.parentID?: string` —— **非空即为 subagent 子会话** ✅ |
| `session.idle` / `session.status` / `session.compacted` | `sessionID: string` |
| `message.updated` / `message.removed` 等消息事件 | 均带 `sessionID` |

### 结论

- opencode 插件事件通道可用：`tool.execute.before/after` 的 input 直接携带 `sessionID`（camelCase）与 `tool` 名；subagent 判定可用 `event` hook 监听 `session.created` 检查 `parentID`，或监听 task 工具的调用。
- 插件可以直写文件（Node/Bun 运行时，可 `fs.appendFileSync`），无需额外进程。

## 决策块（供 Task 5/6 消费）

### claude-code hooks：GO

依据：
1. 官方 hooks 文档明确 `session_id`、`hook_event_name`、`transcript_path` 为公共输入字段；`SubagentStart`/`SubagentStop` 提供完整的 subagent 生命周期与 `agent_transcript_path`。
2. hook 配置写入项目级 `.claude/settings.json` 即生效（可提交进仓库），无需用户手动安装。
3. 风险项：实测因 CLI 非交互挂起未完成，生成器集成测试必须真机验证一次（Task 5 验收标准）。
4. 版本兼容注意：spawn subagent 的工具名在旧版为 `Task`、当前文档为 `Agent`，matcher 必须写成 `Task|Agent`。

### opencode 插件事件：GO（插件直写 `.caesarflow/sessions/<sessionId>.jsonl`）

依据：
1. 源码级确认（本机 1.19.0 d.ts）：`tool.execute.before/after` input 携带 `sessionID` + `tool` + `callID`，插件函数可直接用 Node `fs` 写 `.caesarflow/sessions/<sessionID>.jsonl`。
2. 插件放置于 `.opencode/plugins/` 自动发现，分发简单；事件兜底可加 `session.created`（含 `parentID`）区分主/子会话。
3. FALLBACK（转录解析 only）不需要：opencode 会话转录本身也存于 `~/.local/share/opencode/...`，但插件直写更实时、结构可控，无需解析私有存储格式。

### 生成代码需注意的字段名差异表

| 语义 | claude-code（hooks stdin JSON） | opencode（插件 hook input） |
| :-- | :-- | :-- |
| 会话 ID | `session_id`（snake_case） | `sessionID`（camelCase） |
| 工具名 | `tool_name` | `tool` |
| 工具调用 ID | `tool_use_id` | `callID` |
| 工具入参 | `tool_input` | before/after 的 `args` |
| 事件名 | `hook_event_name` | hook 函数名本身（或 `event.type` 总线事件） |
| subagent 类型/名字 | `tool_input.subagent_type`（PreToolUse on Task\|Agent）；`agent_type`（SubagentStart/Stop） | 主会话为 `session.parentID === undefined`；子会话 `parentID` 指向父会话 ID |
| subagent ID | `agent_id` | 子会话自身的 `sessionID` |
| 转录路径 | `transcript_path`（主）、`agent_transcript_path`（SubagentStop） | 无直接字段；用插件直写代替 |
| subagent 生命周期事件 | `SubagentStart` / `SubagentStop` | `session.created`（`parentID` 非空）+ task 工具调用前后 |

### 验证等级汇总

| 通道 | 验证等级 | 依据来源 |
| :-- | :-- | :-- |
| claude-code hooks | 文档级 | code.claude.com/docs/en/hooks（本机实测因 CLI 挂起未完成，auth 正常） |
| opencode 插件 | 源码级 + 文档级 | 本机 `@opencode-ai/plugin` 1.19.0 类型定义；opencode.ai/docs/plugins |
