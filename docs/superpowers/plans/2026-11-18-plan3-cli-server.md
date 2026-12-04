# Plan 3 — CLI + Server 实施计划（REST/SSE + init/ui + 编排提取 + 真机验证）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 @tyrese_guo_peng/recastflow-server（fastify REST + SSE，chokidar 盯会话文件，聚合 SessionRun）与 cli 补齐（`init` 向导、`ui` 命令），Plan 2 终审遗留的编排提取（step 0）与真机 hook 验证在本计划落地。

**Architecture:** 编排提取（load→targets→checkTemplates→compile→diff→deploy）下沉到 **adapters 包新模块 `flow.ts`**（spec §2 的"编译调度"职责；不能放 core——那会引入 core→adapters 反向依赖，adapters 已依赖 core）。cli 与 server 共同消费 flow 与 ADAPTERS。server 是纯本地服务（127.0.0.1），chokidar watch `.caesarflow/sessions/*.jsonl`，增量行解析进内存 SessionRun（复用 core 的 parseSessionFile/applyEvent），SSE 手写（`reply.raw`）不引插件。hooks 事件仍由 Plan 2 生成的 .mjs/插件直写 JSONL——`recastflow hook` 命令**不做**（chokidar 方案已覆盖，YAGNI；spike 决策块无此要求）。

**Tech Stack:** fastify ^5 + @fastify/static ^8（Plan 4 静态托管）/ chokidar ^4（ESM）/ yaml ^2（pipeline 生成 stringify，core 已有依赖）/ @clack/prompts ^1（已装）/ vitest（server 用 inject() 做轻量集成测试，另加真实 listen 冒烟）

**前置事实（实施者必须知道）：**
- HEAD = Plan 2 合并后的 main；117 测试绿（51 core + 56 adapters + 10 cli）；`pnpm test` = `pnpm -r build && vitest run`
- adapters barrel（curated）：ADAPTERS、checkTemplates、BUILTIN_AGENT_TEMPLATES/BUILTIN_SKILLS/BUILTIN_PIPELINES、resolve*、ARTIFACT_ROOT、artifactPath、renderFrontmatter、flowSection、entryCommand、which、detectDetails
- core barrel：loadPipeline（内部已跑 validateGraph，返回 LoadResult {ok:true,pipeline,warnings}|{ok:false,error}）、validateGraph、diffCompiled、deployFiles、rollbackLast、CLI_IDS、sessionEventSchema、parseSessionFile、applyEvent、emptyRun、NodeState、SessionRun 类型
- cli/src/index.ts:74-191 是待提取的 deploy 编排（终审 Important，本计划 Task 1）；abort exit 1 / TTY-cancel exit 0 / 空targets exit 1 / warnings stderr 语义已定，提取时**不得改变**
- Plan 2 备份目录名 `deploy-<ISO>-<rand4>`，rollbackLast 按字典序取最新
- 已知例外：rollback 不删 create 文件；settings.json 全量替换；真机 hook 验证未做（Task 8 做）

---

### Task 1: adapters —— flow.ts 编排提取（Plan 2 终审 step 0）

**Files:**
- Create: `packages/adapters/src/flow.ts`
- Modify: `packages/adapters/src/index.ts`（barrel 增补导出）
- Modify: `packages/cli/src/index.ts`（deploy 改为消费 flow）
- Test: `packages/adapters/test/flow.test.ts`

- [ ] **Step 1: 失败测试** — flow.test.ts（tmpdir 项目根 + example.cf.yaml 内容字符串）：
```ts
1. planDeploy 全链路 happy path → status 'planned'，plans 数组含两 target 的 {target, files, diffs, create/modify/unchanged 计数}
2. 未知 target → status 'invalid-targets'，error 信息含 "not in pipeline targets"
3. ghost template → status 'missing-templates'，issues 数组
4. loadPipeline 失败（非法 yaml）→ status 'invalid-dsl'
5. 全 unchanged → status 'unchanged'
6. executePlans 真写盘：改一个文件后 executePlans → 写盘 + 返回 backupDir；全 unchanged target 不调 deployFiles
7. warnings 透传（orphan 节点 pipeline）→ result.warnings 非空
```
- [ ] **Step 2: 实现 flow.ts** — 纯编排、无 console/exit：
```ts
export type DeployPlan = { target: Target; files: CompiledFile[]; diffs: FileDiff[]; write: CompiledFile[]; counts: { create: number; modify: number; unchanged: number } }
export type PlanDeployResult =
  | { status: 'planned'; plans: DeployPlan[]; warnings: ValidationIssue[] }
  | { status: 'invalid-dsl'; error: string }
  | { status: 'invalid-targets'; error: string }
  | { status: 'missing-templates'; issues: TemplateIssue[] }
  | { status: 'unchanged'; plans: DeployPlan[]; warnings: ValidationIssue[] }

export function planDeploy(projectRoot: string, pipeline: Pipeline, targets: string[]): PlanDeployResult
// 内部：targets 校验（不在 pipeline.targets → invalid-targets）→ checkTemplates → 逐 target compile（try/catch → 直接 throw，由调用方兜底）→ diffCompiled → write=非unchanged 子集
export async function executePlans(projectRoot: string, plans: DeployPlan[]): Promise<{ target: Target; written: number; backupDir: string | null }[]>
// 逐 plan：write.length>0 → deployFiles(projectRoot, plan.write)；否则 skip
export function makeDeployFlow(projectRoot: string, yamlText: string, targets: string[]):
  Promise<PlanDeployResult | { status: 'invalid-dsl'; error: string }>
// loadPipeline → planDeploy 一步到位（cli/server 共用入口）
```
语义铁律：planDeploy **不做 IO 写**（diffCompiled 只读）；executePlans 是唯一写盘点；compile throw 包装为 `error:` 前缀 Error 由调用方 catch。
- [ ] **Step 3: cli 重构** — packages/cli/src/index.ts deploy action 改为调 makeDeployFlow/planDeploy/executePlans；**保持全部既有语义不变**（diff 预览输出格式、abort exit 1、TTY-cancel exit 0、空 targets exit 1、warnings stderr、backup 打印）。validate/rollback 不动。所有既有 cli 测试必须原样绿。
- [ ] **Step 4: barrel** — index.ts 增补 `export { planDeploy, executePlans, makeDeployFlow } from './flow.js'` + 类型 `export type { DeployPlan, PlanDeployResult }`。
- [ ] **Step 5: 全绿 + Commit** — `pnpm test` 117+（flow 新增 ~7）；`git add -A && git commit -m "feat(adapters): reusable deploy orchestration (flow) + cli refactor"`

---

### Task 2: server —— fastify 骨架 + pipelines REST

**Files:**
- Modify: `packages/server/package.json`（deps: fastify ^5.0.0、@fastify/static ^8.0.0、chokidar ^4.0.0、@tyrese_guo_peng/recastflow-core、@tyrese_guo_peng/recastflow-adapters workspace:*；删 passWithNoTests 的 vitest.config 占位或保留）
- Create: `packages/server/src/server.ts`（buildServer 工厂）+ `src/index.ts`（listen 入口，替换 export {} 占位）
- Test: `packages/server/test/pipelines.api.test.ts`

- [ ] **Step 1: 失败测试** — buildServer({ projectRoot: tmpRoot }) + fastify.inject()：
```ts
1. GET /api/pipelines → tmpRoot/pipelines/{example,other}.cf.yaml → 200 [{name:'example'},{name:'other'}]（name 取自解析后的 pipeline.name 而非文件名？——**决策：列表项 { file, name }，name 为解析失败时的文件名兜底**）
2. GET /api/pipelines/example → 200 { yaml: <原文>, name: 'feature-dev' }；不存在 → 404
3. PUT /api/pipelines/example body {yaml} → 200；盘上内容已更新；非法 yaml → 400 { error }
4. POST /api/pipelines/example/validate → 200 { ok: true, warnings: [] }；ghost 模板 → 200 { ok: false, error/... }（validate 端点**不含** checkTemplates——那是 deploy 门的职责，spec §2 POST validate 只做 DSL 校验）
5. POST /api/pipelines/example/diff → 200 { plans: [{target, files: [{path, status, ...}]}] }（复用 flow.planDeploy，不写盘）
6. POST /api/pipelines/example/deploy body { targets?, confirm: true } → 200 { results: [...] }；confirm 非 true → 400（confirm 语义：REST 无交互，前端先 diff 后带 confirm=true 调 deploy）
```
- [ ] **Step 2: 实现 server.ts** — `buildServer(opts: { projectRoot: string; webDist?: string })`：
- GET /api/pipelines: readdirSync `<root>/pipelines/*.cf.yaml` → 逐个 loadPipeline → `{ file, name, valid }[]`
- GET/PUT /api/pipelines/:name: name → 查 pipelines 下 `<name>.cf.yaml`（name 需过 ID_PATTERN 校验，防路径注入）
- validate/diff/deploy: 全走 flow 模块；deploy 用 planDeploy+executePlans；**checkTemplates 在 deploy 内（planDeploy 已含）**
- PUT 前先 pipelineSchema 校验（loadPipeline），拒绝非法写入
- @fastify/static 仅当 opts.webDist 提供且目录存在时注册（Plan 4 才有产物；root fallback 返回提示 JSON）
- 全部 handler try/catch → 500 { error }；日志关闭（logger: false）
- [ ] **Step 3: index.ts 入口** — `recastflow` 之外的独立启动（server 包 main）：readEnv CAESARFLOW_PROJECT_ROOT（默认 cwd）+ PORT（默认 4317），listen 127.0.0.1。
- [ ] **Step 4: 全绿 + Commit** — `pnpm --filter @tyrese_guo_peng/recastflow-server test`（~6）+ `pnpm test` 全绿；`git add -A && git commit -m "feat(server): fastify skeleton + pipelines REST (list/get/put/validate/diff/deploy)"`

---

### Task 3: server —— 会话聚合 + chokidar + SSE

**Files:**
- Create: `packages/server/src/sessions.ts`（SessionStore 类）
- Modify: `packages/server/src/server.ts`（挂 sessions 路由 + store 生命周期）
- Test: `packages/server/test/sessions.test.ts` + `packages/server/test/sse.test.ts`

- [ ] **Step 1: SessionStore 失败测试**（不用真 chokidar，直接喂行）：
```ts
1. appendLines(id, lines) → store.get(id) 返回 SessionRun：nodeStates 按 applyEvent 正确推进（node_start→running 等）
2. 未知 session 查询 → undefined；list() 返回按 startedAt 倒序
3. 坏行跳过（宽容，parseSessionFile 语义）；事件幂等（同一行重复 append 不崩）
4. restart 恢复：store.reloadFromDisk(root) 读已有 .jsonl 文件全量载入（parseSessionFile+applyEvent），供 server 启动时恢复
```
- [ ] **Step 2: 实现 sessions.ts**：
```ts
export class SessionStore {
  private runs = new Map<string, SessionRun>()
  appendLines(sessionId: string, rawLines: string[]): void   // 逐行 safeParse → applyEvent(runs.get(id) ?? emptyRun(id)) → 写回
  reloadFromDisk(projectRoot: string): void                  // 读 .caesarflow/sessions/*.jsonl
  get(id: string): SessionRun | undefined
  list(): SessionRun[]
}
```
- [ ] **Step 3: chokidar 接线 + REST** — server.ts：buildServer 里 `chokidar.watch(join(root, '.caesarflow/sessions/*.jsonl'), { ignoreInitial: true })`，change/add 事件 → 读增量（记录每文件已读 offset，从 offset 追读）→ store.appendLines；启动时 store.reloadFromDisk。路由：
```ts
GET /api/sessions → list() 精简视图（id/pipeline/cli/startedAt/nodeStates 摘要）
GET /api/sessions/:id → 完整 SessionRun（404 兜底）
GET /api/sessions/:id/stream → SSE：立即推当前状态；store 变更时推（store 加 onAppend 回调或 EventEmitter）；心跳 :15s `: ping\n\n`；客户端断开清理（request.raw.on('close')）
```
- [ ] **Step 4: SSE 测试** — 真实 listen（127.0.0.1 随机端口）+ http.get stream，appendLines 后断言收到 data 块包含更新后 nodeStates（超时 2s fail）。
- [ ] **Step 5: 全绿 + Commit** — `git add -A && git commit -m "feat(server): session store (chokidar incremental) + REST + SSE stream"`

---

### Task 4: cli —— init 向导

**Files:**
- Modify: `packages/cli/src/index.ts`（init 命令）
- Create: `packages/cli/src/init.ts`（可测的生成逻辑，与交互解耦）
- Test: `packages/cli/test/init.test.ts`（单测生成逻辑）+ `packages/cli/test/init.e2e.test.ts`（非 TTY abort 路径）

- [ ] **Step 1: 生成逻辑单测先行** — init.ts：
```ts
export function buildPipelineYaml(selectedName: keyof typeof BUILTIN_PIPELINES, targets: Target[]): string
// YAML.stringify(BUILTIN_PIPELINES[name]) → 'apiVersion: caesarflow/v1\n...'；断言 loadPipeline(text).ok === true（生成物必须过自家校验——最强断言）
// 文件名 = `${name}.cf.yaml`；已存在时 buildPipelineYaml 不负责冲突处理（调用方处理）
export function nextAvailablePath(projectRoot: string, base: string): string
// feature-dev.cf.yaml 已存在 → feature-dev-2.cf.yaml（init 连续生成同名模板时用）
```
- [ ] **Step 2: init 命令** — @clack/prompts：`intro('recastflow init')` → multiselect targets（CLI_IDS）→ select 模板（BUILTIN_PIPELINES 四项 + description）→ 生成到 `<cwd>/pipelines/<name>.cf.yaml`（冲突用 nextAvailablePath）→ outro 列出文件 → spuntd 问是否立即 deploy（confirm → `recastflow deploy <file> --targets ...` 复用 flow，无 --yes 交互照旧）。全程 isCancel 守卫；非 TTY → 直接报错 exit 1（init 是交互命令）。
- [ ] **Step 3: e2e** — 非 TTY 跑 `init` → exit 1 stderr 提示 interactive-only；TTY 交互路径不 e2e（注释声明）。
- [ ] **Step 4: 全绿 + Commit** — `git add -A && git commit -m "feat(cli): init wizard with builtin pipeline templates"`

---

### Task 5: cli —— ui 命令 + 真机 hook 验证脚本

**Files:**
- Modify: `packages/cli/src/index.ts`（ui 命令）
- Create: `scripts/verify-hooks.mjs`（真机验证编排脚本）+ `docs/superpowers/spikes/2026-11-18-hooks-verification.md`
- Test: `packages/cli/test/ui.e2e.test.ts`

- [ ] **Step 1: ui 命令** — `recastflow ui [--port 4317] [--no-open]`：起 server（buildServer({ projectRoot: cwd })）→ listen 成功后（无 --no-open）`open`（子进程 `open`/`xdg-open`，失败静默）→ SIGINT 优雅关闭（server.close + chokidar.close）。e2e：随机端口起服务 → http GET /api/pipelines 200 → SIGTERM → 进程退出码 0。
- [ ] **Step 2: verify-hooks 脚本** — `node scripts/verify-hooks.mjs`：① 建 tmp 项目 ② 从仓库根复制 example.cf.yaml ③ 用 tsx 跑 cli deploy --yes ④ 打印下一步人工指令（`cd <tmp> && claude`，让用户让一个 subagent 干活）⑤ 轮询 90s 等 `.caesarflow/sessions/*.jsonl` 出现 node_start/node_done ⑥ 结果写 `docs/superpowers/spikes/2026-11-18-hooks-verification.md`（实测结论 + 若失败：记录 stderr 并给 fallback 建议）。脚本本身不进测试套件（人工触发，package.json script: `"verify:hooks": "node scripts/verify-hooks.mjs"`）。
- [ ] **Step 3: 全绿 + Commit** — `git add -A && git commit -m "feat(cli): ui command + hooks real-machine verification script"`

---

### Task 6: README + 收尾

- [ ] README：Plan 3 状态 ✅；新增 `## Server & UI` 小节（ui 命令、REST/SSE 一览表照 spec §2、init 用法）；Monorepo 表 server 行改实内容；测试计数更新。
- [ ] 全仓门禁 `pnpm test` / `pnpm build`；`pnpm verify:hooks` 结果记录（若真机验证失败，把 fallback 决策写进 README 已知限制）。
- [ ] Commit: `git commit -am "docs: plan 3 README updates"`

---

## Plan 3 验收清单（终审用）

- [ ] flow 编排：cli 与 server 同一语义（测试各自绿，planDeploy 不写盘）
- [ ] REST 六端点 + SSE 流可用（inject + 真实 listen 双层测试）
- [ ] chokidar 增量追读有 offset 测试（追加行只解析新增部分）
- [ ] init 生成物过 loadPipeline（自洽校验）
- [ ] 真机 hook 验证有结论文档（GO/fallback 明确）
- [ ] 全仓 `pnpm test` / `pnpm build` 绿

---

## 实现偏差记录（Plan 3 完成后补记）

- `executePlans`/`makeDeployFlow` 实现为同步函数（计划草图为 async）——编排全程内存操作 + 现有异步 IO 已在上游 await，无需 async；cli/server 两个消费方接口一致。
- server 包新增 exports map（"." 急切监听入口保留，"./server" 导出 buildServer）——dist/index.js 在模块顶层 listen，cli 直接 import 会抢注端口；cli 改从 `@tyrese_guo_peng/recastflow-server/server` 引入。
- chokidar v4 移除 glob 支持——watch sessions **目录** + ingestFile 内按 `.jsonl` 后缀过滤（v4 正确惯用法）。
- SSE 客户端清理放 fastify `preClose` 钩子（计划只写 raw.on('close')）——hijacked 连接会让 server.close() 排空永远等待，onClose 钩子在排空后才运行会死锁（对照 fastify 源码 5.12.8 验证；1s 竞速测试钉住）。
- `reloadFromDisk` 经由 `ingestFile` 路由（计划：直接 parse+apply）——复用 offset 种子逻辑，保证首个 watcher change 不全量重放。
- REST 错误语义：invalid-dsl / invalid-targets / missing-templates 返回 422 判别联合载荷（计划未细化错误体结构）。
- init "Deploy now?" 进程内复用提取出的 `runDeploy`（计划草图允许 spawn）——共享确认/退出码语义，零复制漂移。
- **真机 hook 验证未跑**（验收项「真机 hook 验证有结论文档」暂未满足）——scripts/verify-hooks.mjs 已交付且 --dry-run 全自动步骤验证通过（tmp 部署 exit 0），但轮询需要真人开 claude/opencode 交互会话；README 已知限制已披露，结论文档 docs/superpowers/spikes/2026-11-18-hooks-verification.md 待真机运行时写入。非合并阻塞项。
