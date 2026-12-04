# Plan 6 — 开发过程观测台（Observatory & Authoring，v2）

> 执行方式：子代理驱动——每 Task 独立实现子代理（TDD）+ spec/质量双审 + 修复循环；
> 全部完成后整计划终审，合回 main。base：main @ 60bf48e（Plan 5 已合入）。

## 背景与方向转变

用户对 Plan 5 的反馈：流程硬化类功能（checks/artifacts/重跑/npm）"没有实际产生什么作用"。
真正的诉求是**开发过程观测台**：

1. **全自动监控**：不部署 pipeline 也能观察任何 CLI 会话（superpowers 等技能驱动的
   工作流同样可见）——从「节点级」细到「工具调用级」
2. **web 编写 skill**：技能在 web 上创建/编辑/删除，部署到双 CLI
3. **观察固化闭环**：观察到的实际流程一键固化为 pipeline 草稿 → 画布上加节点
   （人工 gate / 配技能）→ 部署 → 后续按规范编排运行

产品模型（用户确认）：**安装即监控**——observe 与 deploy 共用同一套 v2 钩子，不是两套
系统；观察模式（图从实际行为生长）与编排模式（先定义后对照）是同一份数据的两种视图。

## 锁定决策

- **元数据粒度（用户确认"标准元数据"）**：工具事件只含 工具名 + 文件路径（file 类工具）
  + Bash 命令前 200 字符截断；**对话内容与文件内容永不进系统**（隐私边界，README 明示）。
- **事件模型**：`tool_start {ts, tool, path?, command?}` / `tool_done {ts, tool}`；
  reducer 不改变节点状态（仅入时间线）；observer 会话的 session_start 允许 `pipeline:''`。
- **hooks v2 一条代码路径**：claude-code HOOK_SCRIPT 与 opencode PLUGIN_SOURCE 升级为
  拦截全量工具（task/subagent 仍走 node 事件）；deploy 与 observe 安装同一套脚本；
  claude-code settings.json **合并写**（保留用户已有 hooks，绝不整体覆盖）。
- **opencode gate spike**：探测 opencode 是否有可挂钩的提问类工具（ask/question）→
  能则 emit gate_wait/gate_pass；不能则记录边界（README 已知限制）。
- **skill 本地化**：`skills/<name>/SKILL.md` 项目本地技能；解析顺序 **本地 > 内置**；
  checkTemplates/deploy/rollback 同步学习本地技能；standalone 技能部署函数
  （deploySkills，供 web 技能库"部署到 targets"按钮调用）。
- **web 编辑范围（用户确认）**：只 skill（agent 提示词编辑留下一轮）。
- **capture 固化**：core 纯函数从观察事件生成 pipeline 草稿 yaml（nodes = subagent
  首现顺序 + main 主对话 command 起点节点；edges = 首现链；agent 节点 template 留空
  ——schema.ts:75 已确认 optional）；POST /api/pipelines（端点已有）落草稿 → 跳画布。
- **observe 命令**：不建 pipelines/，只写 `.caesarflow/` + 双 CLI 钩子；幂等可重跑；
  与 deploy 共享安装函数。
- **真机验证（用户确认）**：收尾由用户在装了观察钩子的项目里跑一次 superpowers 驱动
  任务，验证全链路（观察 → 固化 → 加 gate → 部署 → 再跑）。

## Task 1: core 事件模型扩展

- `core/session.ts`：新增 `tool_start`/`tool_done` 事件 schema（`tool: string` 必填，
  `path`/`command` 可选 string；`command` 由写入方截断，reader 不再截断）；
  reducer：工具事件不进 nodeStates、只追加 events；SessionRun 结构不变。
- `session_start` 的 pipeline 允许空串（observer 会话）——校验放宽 + 注释说明。
- 测试：schema 解析、reducer 无状态影响、坏行宽容（既有约定）。

## Task 2: hooks v2 + skill 本地化（adapters）

- **claude-code HOOK_SCRIPT v2**：现有事件基础上，PreToolUse/PostToolUse 拦截全量工具
  → tool_start/tool_done；元数据提取：Write/Edit/Read → file_path；Bash → command
  截断 200 字符；其余仅工具名。task/subagent → node 事件逻辑原样保留。
- **opencode PLUGIN_SOURCE v2**：tool.execute.before/after 不再过滤 task/subagent——
  全量工具写 tool 事件；task 特殊路径不变。**spike**：在 1.19.0 二进制/d.ts 里探测
  提问类工具名，可行则 gate_wait/gate_pass，不可行则代码注释 + README 记录。
- **settings.json 合并写**：读现有 settings.json → 保留全部既有键 → 只合并/更新
  recastflow hooks 段（幂等，重跑无副作用）；现 deploy 的整体覆盖逻辑必须替换。
- **skill 本地化**：`skills/<name>/SKILL.md`（frontmatter name/description + markdown
  正文）；compile 解析顺序本地 > 内置；checkTemplates 认本地；deploySkills(root,
  targets) standalone 部署；rollback 清理兼容。
- 测试：脚本快照更新、合并写幂等（含用户既有 hooks 保留断言）、本地 skill 优先、
  deploySkills 落盘形状。

## Task 3: observe 命令（cli）

- `recastflow observe`：建 `.caesarflow/` → 安装双 CLI 钩子（复用 T2 安装函数）→
  输出「监控已开启」与 web 入口提示；幂等。
- deploy 的安装路径同样输出提示（安装即监控语义统一）；init 向导提及 observe。
- 测试：observe 幂等、与 deploy 安装产物一致（同一钩子脚本）。

## Task 4: server skills CRUD

- `GET /api/skills`（本地 + 内置，标 `source: 'local'|'builtin'`，含 description）；
  `GET /api/skills/:name`（返回 body 原文）；`PUT`（本地）/`POST`（新建本地）/
  `DELETE`（仅本地，内置 400）。
- name 守卫沿用 ID_PATTERN；frontmatter 解析容错（无 frontmatter 视为纯正文）。
- 测试：CRUD 全路径、内置保护、非法名 400、frontmatter 缺省。

## Task 5: capture 生成器（core）

- `core/capture.ts`：`captureToPipeline(events: SessionEvent[]): string`（draft yaml
  纯函数）——node_start 首现顺序 → agent 节点（id = 节点名，template 留空）；
  `main` command 起点节点；edges = 首现链（main → n1 → n2 …）；targets 默认
  `[claude-code]`；零 subagent 的会话（纯工具流）→ 单 main 节点骨架。
- 生成结果必须过 loadPipeline（合法 DSL）；节点名不合规（大写/符号）→ sanitize +
  warning 列表返回。
- 测试：典型序列、零节点、sanitize、roundtrip 合法性。

## Task 6: web 可观测增强

- 时间线：tool 事件徽标（按工具名分类配色）+ 路径/命令摘要行；点击节点/事件联动。
- 「本次会话动了哪些文件」面板：从 tool_start 收集去重（Write/Edit/Read 路径）。
- 「正在做什么」摘要行：最新 tool_start 无配对 tool_done → 实时展示当前工具。
- **观察流画布**：无 pipeline 归属会话（pipeline=='' 或推断失败且无降级）自动生成
  节点链（main + subagent 首现序），复用 VueFlow + positions.ts 线性布局；节点状态
  复用 nodeStates；点击节点 → 时间线过滤该节点动作。
- 测试：组件 + composable（MockEventSource 模式沿用）。

## Task 7: web 技能库 + 固化为流程

- 路由 `/skills`：卡片列表（来源标记 builtin/local + description）+ 新建（name +
  markdown 编辑器）+ 编辑保存 + 删除（内置禁删）+ 「部署到 targets」按钮
  （DeployDrawer 复用或简化版目标多选 → POST 部署）。
- Sessions 详情页：观察会话头部「固化为流程」按钮 → `captureToPipeline`（经 server
  或前端直调 core——**决定：前端调 lib 层导入 @tyrese_guo_peng/recastflow-core**）→ POST
  /api/pipelines → router 跳画布编辑草稿。
- 测试：视图 CRUD 联动、capture 按钮 → 请求载荷 → 跳转。

## Task 8: 收尾 + superpowers 实测

- README：v2 特性（观察台/skills 编辑/固化）、已知限制更新（gate spike 结论、
  元数据粒度声明）、`observe` 用法。
- 偏差记录章节；全门禁（预计 352 → ~450+）；rebuild + 重启 demo。
- **用户配合实测**：demo 项目跑 `recastflow observe` → opencode 里跑 superpowers
  驱动任务 → web 验证：工具流实时滚动、subagent 节点点亮、文件面板累积 →
  「固化为流程」→ 画布加 gate → 部署 → 重跑验证编排生效。

## 验收清单

- [ ] observe 装完即监控：未部署 pipeline 的项目里 CLI 工具调用实时出现在 web
- [ ] 工具元数据粒度符合锁定决策（无对话/文件内容）
- [ ] claude-code settings.json 合并写不破坏用户既有 hooks
- [ ] web 技能库：新建/编辑/删除/部署全链路，内置技能不可删
- [ ] 固化为流程：观察会话 → 草稿 yaml → 画布加节点 → 部署 → 重跑对照点亮
- [ ] gate spike 有结论（可行或边界记录）
- [ ] 全门禁绿 + README/偏差齐全 + superpowers 实测通过

## 执行偏差（收尾补记）

- **T1**: tool 元数据防御上限 `.min(1).max(4096)`（超界事件坏行宽容丢弃）；session_start 的 pipeline 空串合法（observer 会话）以测试钉住。
- **T2**: opencode gate spike 结论不可行（1.19.0 无提问类工具，permission.ask 是裁决钩子）写入 PLUGIN_SOURCE 注释；compile 契约变更 `compile(pipeline)` → `compile(pipeline, projectRoot)`（本地技能解析需项目根）；session_id 消毒 + node string 守卫 + hook 指纹三处加固修补。
- **T3**: installObservers/observerArtifacts 共享安装路径（deploy 与 observe 同一套产物）；observe 部署不完整复用 installObservers（保留 diff/备份语义）；mkdir 幂等友好（unchanged 重跑不要求目录可写）；一致性断言补反向（deploy → observe 产物一致）。
- **T4**: 目录守卫（skills 路径下杂散文件 → 400 not-a-directory）；内置技能正文取 prompt 字段；同名 local+builtin 的 PUT/DELETE 按 local 处理；list DTO description 恒有；`Object.hasOwn(BUILTIN_SKILLS)` 防原型链误判。
- **T5**: captureToPipeline 返回 `{ yaml, warnings }`（计划未定返回形状）；sanitize 数字开头回退 `agent-N` 序号；warning 触发条件改为任何 base !== raw（折叠连字符也要有痕）；seen 去重 Map→Set（无 raw→id 映射保证，不暗示）。
- **T6**: 推断失败不再降级 banner 而是观察流画布兜底（时间线-only 升级）；tool 事件全归 main 节点（hooks v2 已知边界——工具事件不携带节点归属）；degraded 与观察流的优先级定为观察流优先（命中即清 banner）。
- **T7**: server 新增 `POST /api/skills/deploy`（计划只写了「部署按钮」未定 HTTP 形状；无 confirm 门槛，理由注释于 server.ts）；unchanged 响应无 warnings 键；全不选 targets 时禁用部署按钮（空数组=全部的脚枪防御）；编辑器/固化面板迟到响应令牌守卫（仓库既有纪律）。
- **T7 修复提交**：7869ea4 + c620504（skills 视图初版 + 迟到响应守卫修补）。

## 实测记录

- **2026-11-24 全链路机械实测**：superpowers 风格流程被系统自动观测 →
  固化为流程 → 加 gate → 部署 → 归属反推，闭环全绿。详见
  `docs/superpowers/spikes/2026-11-24-plan6-observatory-verification.md`。
  待真机项：opencode v2 tool 遥测复验、claude-code 通道、gate 运行时卡点。
