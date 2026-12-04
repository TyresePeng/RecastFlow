# RecastFlow 本地工作台升级

## 产品边界

- Web 负责流程设计、部署、观察和固化；实际执行与用户沟通仍在 Claude Code / opencode 中完成，不新增 Web 聊天器或运行时执行引擎。
- 不支持运行中热修改、手动重试、跳过或终止节点；分支与失败路径在编排阶段定义，运行视图只展示 CLI 实际上报的路径和状态。
- 本期不接钉钉等外部审批、不做多租户、SSO、RBAC 和集中数据库；保留本地 `127.0.0.1`、YAML 与 JSONL 存储，监控数据改由用户级目录集中管理。

## 一次安装与全局 CLI 绑定（最高优先级）

- 目标体验：`npm i -g @tyrese_guo_peng/recastflow` 完成后，直接打开 Claude Code / opencode 即自动监控任意项目，不再逐项目执行 `recastflow observe`，也不要求预先创建 `pipelines/` 或 `.caesarflow/`。
- 在 [packages/cli/package.json](packages/cli/package.json) 增加受控的全局 `postinstall`：仅在交互式用户全局安装且非 CI 时执行；`CAESARFLOW_AUTO_BIND=0` 或 `--ignore-scripts` 可跳过。局部依赖安装不得修改用户 CLI 配置。
- Claude Code 绑定到用户级 `~/.claude/settings.json`，opencode 绑定到 `~/.config/opencode/plugins/caesarflow.ts`。沿用现有 observer artifacts 作为协议来源，但拆出全局安装产物，不再复用依赖项目 cwd 的脚本路径。
- 在 `~/.caesarflow/` 安装版本无关的稳定 hook shim 与运行清单，CLI 配置只引用稳定 shim，不引用 npm 的版本化包目录；升级时原子替换 shim，避免升级或重装后 hook 失效。
- 全局配置合并采用“读取 → 校验 → 备份 → 原子写入”：保留用户全部既有配置和其他 hooks/plugins，只替换带 recastflow 指纹的条目。与当前项目级坏 JSON 自动重建不同，用户全局配置损坏时必须停止修改并给出诊断，禁止覆盖。
- 提供 `recastflow doctor` 检查绑定、Node、目录权限和服务健康；提供 `recastflow unbind --global` 精确移除自有配置。npm 卸载钩子只做 best-effort 清理，文档以显式 unbind 为可靠卸载路径。
- 不包装或替换 `claude` / `opencode` 可执行文件，因此终端、IDE、桌面应用等启动方式都能触发同一全局扩展。

## 项目自动识别与集中事件存储

- 新增共享 recorder，统一 Claude stdin 与 opencode 插件的事件归一、项目识别、落盘和服务唤醒；每次 hook 必须快速完成，任何异常都吞掉并保持宿主 CLI 退出语义不变。
- Claude 优先读取载荷 `cwd`，opencode 使用插件上下文的项目目录；从实际启动目录向上识别最近的 Git 根，找不到 Git 时以启动目录为项目根。对路径做 realpath 归一，保证从子目录启动不会生成重复项目。
- 项目 id 采用“目录名 slug + 规范化绝对路径短哈希”，事件集中写入 `~/.caesarflow/projects/<projectId>/sessions/<sessionId>.jsonl`，项目元数据写入同目录 `project.json`。默认不向用户仓库写任何监控文件。
- 保留现有 SessionEvent 格式和隐私边界，项目关联由存储路径与元数据承担；首条事件若缺少原生 session_start，由 recorder 补齐可观测开始时间和 CLI 来源，不虚构 pipeline 归属。
- 全局配置支持 enabled targets 与排除项目；命中排除规则时不启动服务、不写事件。全局 UI 可暂停某项目监控，但默认所有新项目自动接入。
- server 增加全局观察模式，监听整个集中数据根并自动发现新项目；会话列表聚合全部项目并增加 `projectId/projectName`。pipeline 读写显式携带 projectId，不再依赖“切换 server 全局激活根”来决定监控数据源；旧单项目 API 保留兼容。

## 首次事件懒启动与故障隔离

- hook 先完成事件持久化，再以 detached/unref 方式尝试启动本地服务；等待、健康检查和服务异常均不得阻塞 CLI 或回滚已保存事件。
- 通过原子锁文件保证多 CLI、多项目、并发事件只启动一个服务；`~/.caesarflow/runtime.json` 记录 pid、实际随机/可用端口、版本和启动时间。固定端口被占用时选择空闲端口，不占用或终止其他进程。
- 服务监听 `127.0.0.1`，处理 stale pid/lock、重复启动、异常退出和版本升级；postinstall 后输出一次固定的本地入口发现方式，Web 端可从运行清单读取实际地址。
- 首个事件后服务即可读取集中事件并推送 SSE；服务未启动或崩溃时监控仍持续落盘，下次事件尝试自愈，重启后完整恢复历史。
- 首次实现后必须分别跑 Claude Code 与 opencode 真机验收：全新项目零预处理、子目录启动、并发 CLI、服务未启动、端口占用、升级与解绑；只有真机通过后才将对应 target 标为自动监控可用。

## 工作台与视觉系统

- 重构 [App.vue](packages/web/src/App.vue) 为桌面工作站壳：左侧主导航、当前项目与实时连接状态、右侧内容区；补充窄屏折叠、键盘焦点、空态、加载态和统一错误反馈。
- 扩充 [tokens.css](packages/web/src/styles/tokens.css) 的表面层级、字号、阴影、控件高度与状态 token，支持系统主题和手动明暗切换；不引入重型 UI 框架。
- 新增可复用的 `AppButton`、`AppModal`、`AppTabs`、`AppToast`、`StatusBadge`、`EmptyState` 等基础组件，收敛各页面重复样式和原生确认框。
- 调整 [router/index.ts](packages/web/src/router/index.ts)：`/` 为概览，`/pipelines` 为流程列表，`/pipelines/:name` 为编排器，`/sessions/:id` 支持会话详情深链，保留技能库。

## 概览与流程管理

- 新增概览页，复用全局 projects/pipelines/sessions API 展示已自动发现项目、运行中、阻塞、失败、今日会话、流程数量、CLI 分布、最近会话和快捷入口；无数据时给出“直接打开 CLI 开始工作”的零配置引导，而非要求执行 observe。
- 升级 [PipelineList.vue](packages/web/src/views/PipelineList.vue)：支持名称/描述搜索、target 与有效状态过滤、排序、卡片/紧凑表格切换、模板化新建、YAML 导入导出、复制和统一删除确认。
- 为 pipeline 详情增加内容 `revision` 哈希，保存时携带基准版本；服务端发现文件已被其他标签页或外部编辑器修改时返回冲突，前端提供“比较 / 加载最新 / 另存副本”，避免静默覆盖。
- 草稿自动保存到按项目隔离的 localStorage，记录 `baseRevision`；异常退出后可恢复，但不把浏览器草稿误当成已落盘版本。

## 专业流程编排器

- 拆分当前千行级 [Canvas.vue](packages/web/src/views/Canvas.vue) 为 `PipelineStudio`、`GraphEditor`、`YamlEditor`、`NodeInspector`、`EdgeInspector`、`ValidationPanel`，并用 composable 统一管理草稿、校验、保存、历史和冲突状态。
- 提供“画布 / YAML / 分栏”三种模式；YAML 使用 CodeMirror 6，带语法高亮、行号、搜索和错误定位。画布修改生成 YAML；YAML 合法时更新图，非法时保留最后可用图并显示错误，避免逐键输入导致画布跳动或光标重置。
- 保留 Vue Flow，增加模板搜索、节点复制、撤销/重做、DAG 自动布局、适应画布、框选与快捷键说明；节点和边共用统一属性面板，所有修改继续经过 `loadPipeline` 与服务端校验。
- 改造 [graph.ts](packages/web/src/lib/graph.ts)，保证新旧 DSL、节点可选字段、边条件和 YAML 的双向转换不丢字段；自动布局坐标仍与业务 DSL 分离。
- 增强现有“固化为流程”：从 Superpowers 等观察会话生成草稿后，先进入带 YAML 预览的编排器，再修改名称、targets、节点、连线和条件；保留节点名清洗/去重警告，并明确“观察首现顺序只是草稿，不冒充原始真实依赖”。

## 分支条件与 CLI 编译

- 在 [schema.ts](packages/core/src/schema.ts) 中让 edge 同时兼容旧二元组和新对象形式：`{ from, to, when?: 'always' | 'on-success' | 'on-failure', label?: string }`；旧 `[from, to]` 等价于 `always`，无需迁移已有文件。
- 校验边条件、重复边和非法分支关系；画布显示分支文字，YAML 可直接编写。第一版不支持任意表达式、变量求值或外部审批结果。
- 更新 [shared.ts](packages/adapters/src/shared.ts) 及两家 adapter 的入口命令生成，把条件编译为明确的 CLI 指令，例如仅在上游成功/失败后进入某路径。
- UI 和文档持续标记这是“CLI 指令级软约束”，不是 RecastFlow 服务端调度；运行图只高亮实际收到事件的节点，未触发的条件路径保持未执行，不伪造 skipped 状态。

## 运行观测与排障

- 升级 [Sessions.vue](packages/web/src/views/Sessions.vue) 并拆出列表、详情、运行画布和时间线组件；列表支持按 pipeline、CLI、运行状态、时间和关键字组合过滤，显示开始时间、最近事件、持续时间和整体状态。
- 详情页提供会话摘要、失败/阻塞优先定位、节点与事件联动过滤、事件类型/工具/节点搜索、自动跟随最新事件、原始 JSON 展开、复制会话 ID、导出 JSONL，以及跳转对应流程或固化草稿。
- 扩展 SessionSummary 的派生 `status` 与 `lastEventAt`，不引入数据库；整体状态只由已有事件和节点状态计算，缺少结束事件时明确显示“未知/可能中断”，不猜测成功。
- 保留 SSE 断线提示与自动重连；为长会话增加事件游标分页和虚拟列表，避免“显示全部”造成 DOM 卡顿。现有全量详情接口保留兼容，新分页接口服务于时间线。
- 可观测性仍遵守现有隐私边界：只展示工具名、路径和截断命令，不采集对话与文件正文。

## 扩展点与后续企业版路线

- 在 [adapter.ts](packages/core/src/adapter.ts) 增加只读 `capabilities` 元数据（显示名、支持节点、条件模式、观察能力），由 adapters 注册表经 server 提供给前端，减少新增 CLI 时对页面值域的硬编码；本期不实现不受控的外部插件动态加载。
- 保持 core 纯函数、adapter 编译、server IO、web 展示的依赖方向；新增 API 都带显式 DTO 和契约测试，事件解析继续前向兼容。
- 后续企业版按独立阶段评估：集中控制面与 PostgreSQL、OIDC/SSO、项目级 RBAC、不可变审计日志、数据保留策略、通知/Webhook、模板仓库和远程只读 agent。若未来需要严格条件执行、自动重试或调度，再单独设计运行时引擎，不能把这些能力伪装成 prompt 编译即可保证。

## 测试与验收

- core：旧二元组兼容、新边条件 schema、图校验、序列化往返、非法条件与损坏事件测试。
- adapters：两家 CLI 的 golden 快照覆盖顺序、分支、成功/失败路径及既有模板零回归。
- server：revision 冲突、草稿校验、会话派生状态、事件分页、SSE 重连和 API 契约测试。
- 全局安装：postinstall 作用域与 opt-out、两家配置幂等合并、坏配置零写入、项目根识别、集中存储、排除规则、锁竞争、stale runtime、懒启动失败不影响落盘，以及 unbind 不删除用户配置。
- 端到端：不执行 observe，在全新临时项目中直接模拟/运行两家 CLI，断言事件自动出现、项目自动注册、服务只启动一次、UI 跨项目可见。
- web：画布/YAML 同步、非法 YAML 恢复、撤销重做、草稿恢复、条件边编辑、会话组合过滤、深链和长时间线测试。
- Playwright 增加主闭环：写入模拟 Superpowers 观察事件 → 固化 → 修改节点与条件 → YAML 保存 → diff/deploy → 会话实时观测；另覆盖保存冲突和详情深链。
- 完成后执行 `pnpm build`、`pnpm lint`、`pnpm test`、`pnpm e2e`，并更新 README 的全局安装、自动监控、doctor/unbind、集中数据位置、页面、DSL、软约束和隐私边界说明。
