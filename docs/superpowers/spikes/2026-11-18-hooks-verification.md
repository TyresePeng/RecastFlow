# Hooks 真机验证

> 本文档记录 hooks 通道的真机验证结论。自动编排入口：`pnpm verify:hooks`
> （scripts/verify-hooks.mjs，会覆盖写入 PASS/FAIL 结论）。本文件当前
> 内容为 **2026-11-20 手工实测记录**（脚本化运行见下方「待办」）。

## 实测结论（2026-11-20，opencode 通道）

**PASS（opencode 1.19.0，macOS arm64，真实交互会话）**

- 项目：recastflow-demo（真实用户项目，deploy 自 feature-dev pipeline，
  插件产物 `.opencode/plugins/caesarflow.ts`）
- 过程：用户在 opencode 里要求「用 task 工具派一个 subagent」→ opencode
  调用 task 工具（subagent_type: implement）→ 插件 `tool.execute.before`
  触发 → 事件落盘。
- 实证（会话文件路径示例：`.caesarflow/sessions/<session-id>.jsonl`）：
  ```json
  {"ts":1795162427003,"event":"node_start","node":"implement"}
  {"ts":1795162835827,"event":"node_done","node":"implement"}
  ```
  start→done 全周期观测（16:13:47 → 16:20:35），页面节点状态
  running（蓝脉冲）→ done（绿）随 SSE 实时翻转。
- 下游链路同步验证：server chokidar 增量摄取 → `GET /api/sessions` 返回
  `nodeStates: {implement: "running"}` → 浏览器 /sessions 页**无刷新**
  经 SSE 收到事件、时间线实时出现 `16:13:47 node_start implement`。
- 插件加载方式：`.opencode/plugins/*.ts` 自动发现（官方文档确认），
  无需 opencode.json 配置。
- 插件参数解析（源码注释曾标注「INFERRED」）：已在 opencode 1.19.0
  二进制中确认 task 工具参数名确为 `subagent_type`，`resolveNode`
  的多 key 查找成立——推断转为实测确认。

## 实测发现的 v1 结构缺口（已记入偏差与改进）

- **hook 事件不带 pipeline 归属**：插件只写 `{ts,event,node}`（设计如此，
  归因本体是 v2 的 recastflow hook 命令），因此 session.pipeline 为空、
  cli 为 null，运行详情页的画布映射无从建立，按降级策略显示纯时间线。
- **已实现的缓解**（2026-11-20，Sessions.vue）：pipeline 为空时用「节点
  名 ⊆ 某 pipeline 节点集」做唯一命中反推（0/多候选保守降级），命中后
  画布照常渲染并提示 `canvas inferred from node names → <name>`。
- 已知边界：启动于子目录的 opencode 会把事件写到 `<subdir>/.caesarflow/`
  （插件按 `process.cwd()` 解析根目录）——v1 记录在案，归因/根解析是
  v2 hook 命令的职责。

## 待办

- **claude-code 通道**：同样的真机步骤待跑（`claude` 交互会话派 Task
  subagent）。脚本化：`pnpm verify:hooks`（会覆盖本文件——届时先归档
  本记录）。
- claude-code 路径验证通过后，Plan 3 验收项「真机 hook 验证有结论
  文档（GO/fallback 明确）」全部关闭。
