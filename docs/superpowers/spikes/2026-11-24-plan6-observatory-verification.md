# Plan 6 观测台全链路实测记录

> 记录 Plan 6（开发过程观测台）的端到端实测：一次 superpowers 风格的
> 子代理流程（brainstorming → implement）被系统**自动观测**、固化为流程、
> 加 gate、部署、并被归属反推的完整闭环。日期：2026-11-24。
>
> 环境限制：沙箱连不上 LLM API（`opencode run` 报 UnknownError），真实
> LLM 驱动的会话无法在工程侧发起。本记录采用**机械实测**：直接驱动真实
> 钩子脚本（`.claude/hooks/caesarflow-report.mjs`）以真实 stdin 载荷复现
> 一次完整会话的事件流——除「真实 LLM 触发工具」一环（单元测试已覆盖，
> 且 opencode v1 通道已于 2026-11-20 真机 PASS，见
> 2026-11-18-hooks-verification.md）外，全链路均为真实代码路径。

## 实测环境

- 项目：`recastflow-demo`（演示项目）
- 产物：Plan 6 构建（完成 T8 后）
- ui 服务：`recastflow ui --port 4317`，激活项目 recastflow-demo
- 观察安装：`recastflow observe` → claude-code 2 文件（hooks 脚本 +
  settings.json 合并写）、opencode 插件 v2 覆盖 v1（重跑幂等验证过）

## 被观测的流程（superpowers 风格）

模拟一次典型的 superpowers 工作流：主对话探查仓库 → 派 brainstorming
子代理（内部用 Grep 检索）→ 派 implement 子代理（写实现文件）→ 收尾
验证命令。会话 id `manual-e2e-observe-check`，共 13 次真实钩子调用，
事件落盘 `.caesarflow/sessions/manual-e2e-observe-check.jsonl`：

```
tool_start Bash   {command: "git status"}
tool_done  Bash
tool_start Read   {path: "docs/README.md"}
tool_done  Read
node_start brainstorming          ← SubagentStart agent_type
tool_start Grep   （无元数据键 → 仅工具名）
tool_done  Grep
node_done  brainstorming          ← SubagentStop
node_start implement
tool_start Write  {path: "src/todo-cli.ts"}
tool_done  Write
node_done  implement
tool_start Bash   {command: <560 字符长命令 → 截断为 200>}
```

## 系统自动观测到的内容（全部无需预部署 pipeline）

| 观测点 | 实测结果 |
|---|---|
| 钩子 → JSONL | 13 条事件全对：v2 tool 事件（含元数据）+ node 事件（SubagentStart/Stop 映射） |
| 元数据粒度 | file 类只带 path、Bash 只带 command；**长命令恰为 200 字符**（slice(0, 200) 生效）；对话/文件内容零进入系统 |
| server 摄入 | chokidar watcher 增量摄取；`GET /api/sessions` 出现该会话，`pipeline: ''` 哨兵（claude-code 无 session_start，emptyRun 哨兵兜底）、`nodeStates: {brainstorming: done, implement: done}` |
| web 观察流 | 时间线 13 行实时可见（tool 徽标 file/shell 配色、摘要行显示 path/command、tool 行节点显示 `-`）；「正在做什么」按最后事件是否 tool_start 判进行中；文件面板 Read/Write 路径去重保首现序（docs/README.md、src/todo-cli.ts） |
| 观察流画布 | main + brainstorming + implement 首现链（节点状态来自 nodeStates，main 无状态灰） |

注：末条命令内容里 `print(x*500)` 引号缺失是实测脚本 shell 单引号嵌套
失误（payload 构造问题），非系统行为——钩子只原样记录、只截断不改写。

## 固化闭环（观察 → 草稿 → gate → 部署）

1. **固化为流程**：真实 core `captureToPipeline(events, {name:
   'todo-cli-flow'})` → 生成 yaml（main command 链头 + 两个 agent 节点
   首现序 + 首现链 edges，warnings 空）→ `POST /api/pipelines` → 201。
2. **画布加 gate**：PUT 编辑 yaml，在 brainstorming 与 implement 之间
   插入 `review-gate`（type: gate, mode: human）→ 200。
3. **部署**：`POST /api/pipelines/todo-cli-flow/deploy {confirm: true}` →
   写 3 文件（backupDir 空 = 纯增量无覆盖）：
   - `.claude/agents/{brainstorming,implement}.md`（agent 存根）
   - `.claude/commands/pipeline-todo-cli-flow.md`（入口命令）
   - `pipelines/todo-cli-flow.cf.yaml`（DSL）
4. **gate 编译验证**：入口命令第 3 步为
   `review-gate: GATE (wait for human approval before continuing)`，
   带 AskUserQuestion 式人工卡点指令。

## 部署后归属反推（UI 实测）

部署创建 todo-cli-flow 后，观察会话的节点集 {brainstorming, implement}
唯一命中该管线的节点集 → v1 节点名反推归属生效：详情页改渲染 DSL 画布
（含 gate 节点）并提示「画布按节点名反推 → todo-cli-flow」。

- 这是设计行为（推断命中 DSL 画布 > 观察流画布），也正是**部署后重跑
  会话**将呈现的形态——等于提前预览了重跑视图。
- 副作用：该会话的观察流画布与「固化为流程」按钮被取代（T7 钉死的
  可见性条件：仅纯观察流画布在场时出现）。删掉
  `pipelines/todo-cli-flow.cf.yaml` 后刷新即可回到观察画布。
- 五态摘要 `2 完成 / 0 待跑` 符合预期：摘要按会话自身 nodeStates 计，
  main/review-gate 该会话未执行、不计入。

## 验证矩阵

| 环节 | 方式 | 结果 |
|---|---|---|
| observe 安装（合并写、幂等） | 真实 CLI 命令 | PASS |
| 钩子 → JSONL（元数据/截断/node 映射） | 驱动真实钩子脚本 ×13 | PASS |
| server watcher 摄入 → API | 运行中 ui 服务 curl | PASS |
| 观察流 UI（徽标/文件面板/正在做什么/画布） | 真实浏览器（用户提供界面实拍）+ 197 单测 + 3 e2e | PASS |
| captureToPipeline → 建管线 | 真实 core 产物 POST | PASS |
| 画布加 gate → 部署落盘 | PUT + confirm 部署 | PASS |
| gate 编译进入口命令 | 产物检查 | PASS |
| 部署后归属反推 | 真实浏览器 | PASS |
| 测试基线 | core 73 / adapters 123 / cli 36 / server 96 / web 197 + lint/build/e2e | 全绿 |

## 待真机项（需用户交互终端，沙箱无法执行）

1. **opencode v2 插件 tool 遥测**：v1 的 node 事件已真机 PASS
   （2026-11-20），v2 新增的 tool_start/tool_done 元数据链路待真机
   复验一次（步骤同 hooks-verification.md，观察时间线是否出现工具徽标行）。
   注：claude-code 通道真机（真实 `claude` 会话）同样待跑。
2. **gate 运行时卡点**：在 demo 目录用真实 CLI 跑
   `/pipeline-todo-cli-flow`，确认第 3 步停下等待人工批准、批准后才进
   implement。

## 测试产物与清理

留在 demo 项目中正好作为演示数据（ui 4317 可直接查看）。不需要时：

- 会话：删 `.caesarflow/sessions/manual-e2e-observe-check.jsonl`
- 管线：`DELETE /api/pipelines/todo-cli-flow`（或删
  `pipelines/todo-cli-flow.cf.yaml`）
- 部署产物：删 `.claude/agents/*.md`、`.claude/commands/pipeline-*.md`
