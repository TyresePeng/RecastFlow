# RecastFlow 设计文档（v1）

日期：2026-11-16（2026-11-18 修订：改名 RecastFlow、移除 codex、移除 MCP、增补运行进度可视化）
状态：已定稿，进入实施

## 1. 目标

一个 npm 安装的开发流程编排工具：为 **Claude Code / opencode** 两个终端 AI CLI 提供**可视化 pipeline 编排**能力。用户在画布上把 agents、skills、人工审批卡点串成开发流程，一键"编译"为两家 CLI 的原生配置（agents、skills、slash commands、hooks），执行仍由各家 CLI 自身完成，人保留在环；运行过程中通过 hooks 事件流把进度实时可视化的呈现到画布上。

### 核心决策记录

| 决策点 | 结论 |
|---|---|
| 支持平台 | **Claude Code + opencode 两家**（codex v1 移除——无 subagent/hooks 机制，降级路径成本高；adapter 接口预留，v2 可加回） |
| 可视化形态 | Web（Vue 3 + Vue Flow）为主 + TUI 问答向导（`init`）为辅 |
| v1 核心价值 | Pipeline 可视化编排 + **运行进度可视化**；配置/skill 管理器与模板市场为后续版本 |
| 路线 | A：配置生成器（设计时 pipeline），DSL 结构上兼容未来运行时引擎 |
| 运行进度方案 | hooks 事件流为主（自家格式、实时、节点级），会话转录解析为兜底（零侵入但格式漂移风险） |
| Java MCP 集成 | 已移除（2026-11-18 用户决定，不在 v1 也不在 v1.5 路线图） |
| 前端栈 | Vue 3 + Vue Flow（画布），pnpm monorepo |
| 项目名 | **RecastFlow**（bin：`recastflow`，DSL：`caesarflow/v1`） |

### 定位类比

本质是 terraform（声明式管理配置）+ 只读的执行观察者，不是 GitHub Actions（执行工作流）。v2 若升级为运行时引擎，本 DSL 即为 DAG 输入格式，前端不改。

## 2. 架构

pnpm monorepo，目录名 `recastflow/`：

```
recastflow/
├── packages/cli        # commander 薄入口：recastflow ui | init | deploy | validate | rollback
├── packages/core       # DSL schema(zod) + 校验 + 编译调度 + deploy/rollback + session 状态模型
├── packages/adapters   # claude-code / opencode 两个适配器
│                        统一契约：detect() / compile(dsl) / diff() / deploy() / observe(session)
├── packages/server     # fastify 本地 server：静态托管 web 构建产物 + REST/SSE API
└── packages/web        # Vue 3 + Vue Flow 编辑器 + 运行进度视图
```

TUI 不单独建包：`recastflow init` 在 cli 包内用 `@clack/prompts` 实现问答向导，产出的 DSL 文件与 Web 模式完全一致。

### 数据流

`pipelines/` 目录固定位于**用户当前项目根目录**（不是本工具的安装目录）。

```
pipelines/*.cf.yaml（唯一真实来源）
  → core: zod 校验
  → adapter.compile(dsl) 生成目标文件集合
  → diff 预览（将要写入/修改的文件与内容）
  → 用户确认 → deploy 写盘（覆盖前备份到 .caesarflow/backup/，支持 rollback）
```

原则：目标 CLI 的配置始终可以脱离本工具被手工修改；工具只负责"从 DSL 再生成"，不做常驻守护，不锁定配置。

### REST/SSE API（server 包，本地 only）

- `GET /api/pipelines`：列出当前项目 pipelines
- `GET/PUT /api/pipelines/:name`：读取/保存 DSL
- `POST /api/pipelines/:name/validate`：校验
- `POST /api/pipelines/:name/diff`：编译并返回 diff
- `POST /api/pipelines/:name/deploy`：写盘（body 携带确认后的 targets）
- `GET /api/sessions`：列出会话（运行中/最近完成，按 pipeline 过滤）
- `GET /api/sessions/:id`：单个会话的节点状态 + 事件时间线
- `GET /api/sessions/:id/stream`：SSE 实时推送节点状态变化

## 3. DSL（apiVersion: caesarflow/v1）

```yaml
apiVersion: caesarflow/v1
name: feature-dev            # 全局唯一，用作生成的 slash command 名
description: 标准特性开发流程
targets: [claude-code, opencode]   # 子集多选
nodes:
  - id: spec-writer
    type: agent              # agent | skill | gate | command
    template: spec-writer    # 内置模板名，或引用项目中已有 agent
    model: sonnet            # 可选
    tools: [Read, Glob, Grep]  # 工具白名单，可选
  - id: implementer
    type: agent
    template: implementer
  - id: human-review
    type: gate               # 人工审批卡点
    mode: human              # human | auto
edges:                       # [from, to]
  - [spec-writer, implementer]
  - [implementer, human-review]
```

### 节点四类型

- `agent`：编译为两家原生 agent 定义（claude：`.claude/agents/<id>.md`；opencode：`.opencode/agent/<id>.md`）
- `skill`：复用已有 skill 工作流（编译为 skill 引用/安装）
- `gate`：人工审批卡点（编译进入口 command 的审批提示）
- `command`：注入原生命令调用（如 `git commit` 类固定命令）

两家目标对四类节点**全部原生支持，无降级路径**。

### 校验规则（core）

- 环检测（DAG 必须无环，DFS 染色）
- id 唯一性、name 合法性（作为 slash command 名的字符约束）
- edge 引用存在性（from/to 必须是已定义节点 id）
- 孤儿节点（既无入边也无出边）告警
- 模板引用存在性（内置模板表 + 项目已有 agents 目录）
- targets 必须是 `[claude-code, opencode]` 的非空子集

## 4. 编译映射

| DSL 元素 | claude code | opencode |
|---|---|---|
| `agent` 节点 | `.claude/agents/<id>.md`（原生 subagent，含 model/tools frontmatter） | `.opencode/agent/<id>.md` |
| `skill` 节点 | `.claude/skills/` 安装/引用 | `.opencode/skills/` |
| `gate` 节点 | 生成的 slash command 中插入审批提示（AskUserQuestion 风格） | 生成的入口 command 中插入确认提示（复用 opencode 交互提问能力） |
| pipeline 入口 | 每条 pipeline 生成 `/pipeline-<name>` command，内容含执行顺序、产物路径约定、上下游职责 | 同左 |
| hooks | `.claude/settings.json`（PreToolUse 捕获 Task 调用、Stop 产物校验 + 事件上报） | `.opencode/plugins/caesarflow.ts`（工具事件钩子 + 事件上报） |

关键约束（路线 A 的已知边界）：**edge 编译产物是指令文本**——每个 agent prompt 中写明"上游产物在哪、你产出什么、完成后进入哪个 gate"。运行时是软约束，靠 gate 节点、hooks 硬化与产物路径约定缓解偏离。界面与文档必须明示这一点。

## 5. 运行进度可视化（v1 核心特性）

**定位：只观察、不执行。** RecastFlow 不是执行器，进度数据完全来自被动捕获。

### 5.1 事件通道（主通道：hooks 事件流）

编译器生成的 hooks 在节点边界往 `.caesarflow/sessions/<sessionId>.jsonl` 追加事件：

```jsonl
{"ts":1731730000000,"event":"session_start","pipeline":"feature-dev"}
{"ts":1731730001000,"event":"node_start","node":"spec-writer"}
{"ts":1731730050000,"event":"node_done","node":"spec-writer"}
{"ts":1731730051000,"event":"gate_wait","node":"human-review"}
```

- **claude code**：`PreToolUse` hook 捕获 Task 工具调用（stdin JSON 自带 `session_id` 与 subagent 名，匹配到本 pipeline 的节点即上报）；`Stop`/`PostToolUse` hook 上报结束与产物校验结果
- **opencode**：`.opencode/plugins/caesarflow.ts` 本地插件（TS），利用其工具执行事件钩子（`tool.execute.before/after`）上报同类事件

### 5.2 兜底通道（转录解析）

adapter 提供 `observe(session)` 读取两家 CLI 的本地 session 文件（`~/.claude/projects/*/*.jsonl`、opencode storage），补充"每个节点做了什么"的时间线详情。三家格式未文档化会漂移——只做补充不做依赖，快照测试防漂移。若 hooks 被用户覆盖/删除导致事件断流，UI 提示"进度不可用"，可切换到纯转录解析的近似模式。

### 5.3 服务端

fastify 用 chokidar 盯 `.caesarflow/sessions/` 目录，解析增量事件行，聚合为会话状态，通过 **SSE**（`/api/sessions/:id/stream`）推给浏览器。

### 5.4 会话状态模型（core）

```typescript
type NodeState = 'pending' | 'running' | 'done' | 'blocked' | 'failed'
type SessionRun = {
  id: string
  pipeline: string          // pipeline name
  cli: 'claude-code' | 'opencode'
  startedAt: number
  nodeStates: Record<string, NodeState>
  events: SessionEvent[]    // 原始事件时间线
}
```

### 5.5 界面呈现（画布运行视图）

- 会话列表：哪些 pipeline 正在跑/最近跑过（按 pipeline 过滤）
- 点开 session → 画布节点状态色：⚪ pending → 🔵 running（脉冲动画）→ ✅ done → 🟠 blocked（gate 等审批）→ 🔴 failed
- 侧栏事件时间线：时间、节点、事件类型（转录摘要可展开）

## 6. Web UI 范围（v1，五屏）

1. **Pipeline 列表**：读取当前项目 `pipelines/*.cf.yaml`，新建/复制/删除
2. **画布**：Vue Flow 拖拽编排；左侧节点模板面板；右侧属性表单（type/model/tools/template）；连线即 edge；校验错误实时标红
3. **Deploy 面板**：勾选 targets → diff 预览（逐文件、逐行）→ 确认写入 → 落盘文件清单
4. **运行视图**：会话列表 + 节点状态实时变色 + 事件时间线（5.5）
5. **内置模板库**：四套——`feature-dev`（spec-kit 式五阶段门禁：specify→plan→tasks→implement→review-gate）、`bugfix`（reproduce→fix→test→review-gate）、`refactor`（analyze→plan→refactor→verify）、`role-pack`（BMAD 式角色流，可选安装）

v2 再做：模板市场（社区分发）、运行时引擎、codex 适配、团队共享。

## 7. TUI 范围

仅 `recastflow init` 问答向导：选 targets → 选内置模板 → 生成 `pipelines/*.cf.yaml` → 询问是否立即 deploy。不做画布类交互。

## 8. 测试策略

- **core**：zod schema 单测；校验器单测（环/孤儿/引用/命名）；编译器**快照测试**（同一 DSL 对两家的产物为 golden files，配置格式漂移时第一时间失败）
- **adapters**：对临时目录跑 detect/compile/diff/deploy 契约测试（统一套件，两家共用）；hooks 事件生成 spike（先验证 claude code hooks stdin 含 session_id、opencode plugin 事件可用）
- **cli**：e2e 覆盖 `init` 向导全流程（模拟 stdin）
- **web**：Playwright 冒烟——打开画布 → 拖入节点 → 连线 → deploy 查看 diff → 运行视图模拟事件变状态色

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 两家 CLI 配置格式迭代快 | 编译器快照测试 + adapter 契约测试双保险；adapter 版本声明所支持的 CLI 版本范围 |
| hooks 被用户项目覆盖/删除导致事件断流 | validate 检查 hooks 存在性，deploy 幂等重写；UI 断流提示 + 转录解析兜底 |
| opencode plugin 事件能力与预期不符（未最终验证） | Plan 2 首个任务做 spike 验证；失败则 opencode 侧退化为转录解析 |
| 软约束偏离（模型不按流程走） | gate 节点卡点 + hooks 产物校验 + 产物路径约定写进每个 prompt；文档明示边界 |
| 用户手改配置与 DSL 漂移 | deploy 前强制 diff 预览，冲突处标红由用户决定覆盖与否 |

## 10. 非目标（v1 明确不做）

- 运行时执行引擎（v2，DSL 已兼容）
- codex 适配（v2 视 adapter 接口接入）
- Java MCP 集成（已移除）
- 模板市场与社区分发
- 除 pipeline 编排外的配置管理器
- Windows 特殊路径处理之外的多平台深度适配（先保证 macOS/Linux，Windows CI 通过即可）
