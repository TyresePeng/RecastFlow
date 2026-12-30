# RecastFlow 使用与开发参考

从 [项目首页](../README.md) 开始，或查看 [文档索引](README.md)。本页保留完整的使用、接口与开发参考。

## 快速开始

### 从 npm 安装

要求：Node.js ≥ 22.16.0。无需克隆仓库或构建前端。

```bash
npm install -g @recastflow/cli --ignore-scripts
recastflow ui
```

`--ignore-scripts` 跳过安装时的全局绑定。要观察当前项目，先运行 `recastflow observe --targets claude-code`（OpenCode 改用 `--targets opencode`），再启动新会话。完整上手指南见 [CLI 包说明](../packages/cli/README.md) 和 [npm 包页面](https://www.npmjs.com/package/@recastflow/cli)。

#### 从旧包迁移后页面返回 404

从 `@tyrese_guo_peng/recastflow` 迁移时，请先卸载旧 npm 包，再安装 `@recastflow/cli`。两者提供同名命令，卸载会保留 `.caesarflow` 中的会话记录和流水线。

安装 `1.0.0` 后运行 `recastflow ui --global`。它会刷新已有的全局绑定，并在确认进程归属后切换仍在运行的旧后台。打开终端打印的地址，`/api/health` 应显示 `version: "1.0.0"` 和 `scope: "global"`。

若仍使用 `0.2.0`，已运行的全局后台可能还在从旧包目录读取网页文件。先执行 `recastflow bind --global` 更新后台入口。如果只绑定过 OpenCode 或 Claude Code，请加原有的 `--targets`。

- macOS 全局自启用户可运行 `launchctl kickstart -k "gui/$(id -u)/com.caesarflow.service"`。如果服务是手动启动的，可以重启电脑来结束旧进程。
- Windows 可以重启电脑，让更新后的后台入口重新启动。若已确认旧地址 `/api/health` 返回的 `scope` 为 `global`，也可以在 PowerShell 用 `Stop-Process -Id <pid>` 停止该 RecastFlow 进程，`<pid>` 替换为响应里的当前 PID。

重启后台后运行 `recastflow ui --global`，打开终端打印的地址。

### 从源码运行

要求：Node.js ≥ 22.16.0，使用项目指定的 pnpm 10.12.1。

```bash
git clone https://github.com/TyresePeng/RecastFlow.git
cd RecastFlow
pnpm install --frozen-lockfile
pnpm build          # 构建 CLI、服务端和 Web 工作台

# 直接运行
node packages/cli/dist/index.js validate pipelines/example.cf.yaml
# OK pipelines/example.cf.yaml (4 nodes, 3 edges)

# 编译并写盘到当前项目（.claude/ 与 .opencode/；详见下方 Deploy 小节）
node packages/cli/dist/index.js deploy pipelines/example.cf.yaml --targets claude-code --yes

# 或全局软链，之后任意目录可用 recastflow 命令
cd packages/cli && pnpm link --global
recastflow validate /path/to/your-project/pipelines/xxx.cf.yaml
```

RecastFlow 原名 CaesarFlow。现有流水线的 `apiVersion: caesarflow/v1`、`.caesarflow/` 历史数据和已部署的钩子路径继续沿用。使用过旧版全局监控时，运行 `recastflow bind --global` 刷新绑定。

## 编译流水线 manifest

项目中的 `pipelines/*.pipeline.ts` 是流水线定义的首选权威源。先在项目中安装 authoring 包（`npm install -D @recastflow/core`）；模块应从它导入 `definePipeline` 并默认导出定义。TypeScript 只在显式源命令中执行：

```bash
recastflow compile                         # 编译项目中的全部 TS 和旧 YAML 源
recastflow compile pipelines/examples/example.pipeline.ts
recastflow compile pipelines/example.cf.yaml --cwd /path/to/project
recastflow compile --check                 # 只报告 create/update/unchanged，不写盘
```

输出固定为 `pipelines/generated/<逻辑名称>.manifest.json`，与源文件名无关。生成的 manifest 是确定、可审查并应提交的项目资产；重复编译不会重写字节未变的文件。`--check` 在需要 create/update 时退出 1，适合 CI 漂移检查。项目编译会跨全部源检查重复逻辑名称；显式单源编译不会执行这项全项目重复检查，因此合并前仍应运行一次无 source 参数的项目编译。

`pipelines/*.cf.yaml` 与等价 TypeScript 生成相同的 manifest。项目级编译只扫描 `pipelines/` 的直接子文件。仓库将等价的 [TypeScript 示例](../pipelines/examples/example.pipeline.ts) 放在子目录，可用上面的单文件命令编译。[YAML 示例](../pipelines/example.cf.yaml) 可继续用于 `deploy` 和 `run --plan`；Web 目录和托管运行读取生成的 manifest。在自己的项目中迁移时，为每个逻辑名称保留一个参与项目级编译的源文件。`compile` 会执行显式选中的 TypeScript 源模块，请使用可信项目。

## Deploy

`deploy` 将 pipeline 编译为目标 CLI 的原生配置并写入当前项目：

```bash
recastflow deploy pipelines/example.cf.yaml [--targets claude-code] [--yes]
```

- **diff 预览**：写盘前逐文件打印 plan——`+` 新建、`~` 修改（附 `(N lines changed)` 行数提示）、`=` 不变；全部不变时输出 `nothing to deploy`，不写盘、不产生备份。
- **确认交互**：交互终端（TTY）下写盘前需确认，选 no、Ctrl-C、esc 一律中止（exit 0）；非交互 stdin（CI / 管道）必须加 `--yes`，否则 abort 并 exit 1——绝不猜测执行。
- **备份**：覆盖已存在文件前，旧版本先备份到 `.caesarflow/backup/<timestamp-id>/`；unchanged 文件不重写、不进备份。
- **回滚**：`recastflow rollback` 从最近一次备份原样恢复被覆盖文件的旧版本；不删除部署新建的文件（新文件没有可回退的旧版本，需手工清理）。无备份时幂等返回、不算错误。
- **模板门禁**：写盘前执行 `checkTemplates`，agent / skill 节点引用的模板缺失时整单拒绝（exit 1）、零落盘。

## 安装即监控（observe）

`observe` 与 `deploy` 共用同一套 v2 钩子（不是两套系统）：装完即监控，无需部署任何 pipeline——superpowers 等技能驱动的工作流同样可见，观察粒度从「节点级」细到「工具调用级」。

```bash
recastflow observe [--targets claude-code,opencode]
```

- **targets 缺省 = 全部**：不挑目标，双 CLI 都装；显式值逗号分隔（去重、未知值报错）。
- **不建 `pipelines/`**：只建 `.caesarflow/`（会话数据目录）+ 双 CLI 钩子——图从实际行为生长，这是观察模式与编排模式的唯一安装差异。
- **安装产物**：claude-code 侧 `.claude/hooks/caesarflow-report.mjs` + `.claude/settings.json`（**合并写**——保留用户既有 hooks，只合并/更新 recastflow 段，以 `caesarflow-report.mjs` 指纹识别自家条目，幂等）；opencode 侧 `.opencode/plugins/caesarflow.ts`。
- **幂等可重跑**：重跑全 unchanged、零写盘；`deploy` 的安装路径同样输出「监控已开启」提示（安装即监控语义统一）。

## 全局安装与自动监控（一次安装）

当前从源码构建后，运行以下命令绑定并启动全局工作台：

```bash
node packages/cli/dist/index.js bind --global
node packages/cli/dist/index.js ui --global --no-open
```

在浏览器打开第二条命令打印的地址（默认 4317；端口被占用时可能另选端口）。重启已打开的 CLI 进程即可采集任意项目，无需逐项目执行 `observe`。通过 npm 安装后可直接使用 `recastflow bind --global` 和 `recastflow ui --global`。

- **全局绑定**：postinstall（仅交互式用户全局安装、非 CI 时执行）把监控配置写到用户级位置——Claude Code 绑定 `~/.claude/settings.json`（合并写，保留用户全部既有配置，只替换带 recastflow 指纹的条目），opencode 绑定 `~/.config/opencode/plugins/caesarflow.ts`。不包装/替换 `claude` / `opencode` 可执行文件，终端、IDE、桌面应用启动方式均生效。
- **稳定 shim**：绑定指向 `~/.caesarflow/` 下的版本无关 hook shim，npm 升级/重装原子替换 shim，hook 不因包目录变化失效。局部（项目内）依赖安装不触碰用户 CLI 配置。
- **Token 采集随绑定配置**：绑定 Claude Code 时，`bind --global` 把官方遥测所需的 4 个环境变量写入 `~/.claude/settings.json` 的 `env`，重启 Claude Code 后开始上报用量。工作台使用其他端口时加 `--port <端口>`；不需要采集时加 `--no-token-usage`。细节见 [Token 消耗](#token-消耗)。
- **opt-out**：`CAESARFLOW_AUTO_BIND=0` 或 `npm i -g --ignore-scripts` 可跳过绑定；用户全局配置损坏（坏 JSON）时安装器停止修改并给出诊断，绝不覆盖。
- **集中事件存储**：会话事件按项目写入 `~/.caesarflow/projects/<projectId>/sessions/<sessionId>.jsonl`（项目 id = 目录名 slug + 路径短哈希，子目录启动不产生重复项目），项目元数据在同级 `project.json`——用户仓库内零监控文件。
- **懒启动**：hook 先落盘事件，再以 detached 方式尝试拉起本地服务（原子锁保证并发只起一个；`~/.caesarflow/runtime.json` 记录 pid/端口/版本）。服务未启动或崩溃不影响监控落盘，下次事件自愈，重启后完整恢复历史。唤起使用 bind 时固化在 `install.json` 的 node 绝对路径（opencode 宿主是独立二进制、`execPath` 不是 node 也能正确唤起）；服务输出记录在 `~/.caesarflow/logs/service.log`。
- **登录自启（macOS / Windows）**：`bind --global` 同时安装平台自启——macOS 为 LaunchAgent（`~/Library/LaunchAgents/com.caesarflow.service.plist`，`RunAtLoad` 登录即起 + 异常退出自动拉起）；Windows 为启动文件夹 VBS 隐藏守护（服务崩溃 3s / 正常退出 30s 自动重拉，`unbind` 删除文件后守护自尽）。两者均无需管理员权限，重启电脑后 4317 工作台无需任何操作即可访问；`unbind --global` 一并卸载，`doctor` 的 `autostart` 检查项报告其状态。Linux 暂不支持登录自启（懒启动兜底）。
- **诊断**：`recastflow doctor` 检查绑定、Node 版本、全局配置、Token 采集、采集器状态、目录权限、自启与服务健康，任一项失败时退出码为 1。采集器丢弃事件时（例如 `~/.caesarflow/config.json` 损坏或目录不可写），会把原因写到 `~/.caesarflow/logs/recorder-error-<cli>.json`，由 `recorder` 检查项报告；恢复写入后该文件自动清除。
- **卸载**：`recastflow unbind --global` 立即移除 RecastFlow 写入的 hooks、插件、自启项和托管的 Claude Code 环境变量，保留其他配置和历史日志。npm、pnpm 和 yarn 在卸载包时不执行任何脚本，所以直接卸载不会当场清理绑定：包目录消失后，采集器在下一次 CLI 事件时开始计时，约 60 秒后的下一次事件会自动移除这些条目并停止后台服务（历史日志保留）。之后如果不再使用 CLI，残留的绑定会保持原状。升级或重装后重新运行 `recastflow bind --global`。

## Token 消耗

全局工作台的「用量」（`/usage`）显示最近 7 天、30 天或自定义日期范围内的 Token 用量。「已使用模型」汇总已采集的模型请求与 Token。可按项目、CLI 和模型筛选，也可以从会话排行打开会话详情。日期按 UTC 计算，已采集的用量随会话日志保存。启用后继续使用旧会话时，新产生的用量也会计入。

概览的「今日新开主会话」以本地日期为准。全局采集器收到 OpenCode 明确上报的父会话 ID 后，会将子会话归在主会话下；旧日志没有这个字段时仍独立显示。子会话的实际用量仍计入 Token 报表。升级后请用新版 `recastflow bind --global` 刷新采集器，并重启 OpenCode。

- **OpenCode**。使用新版执行 `recastflow bind --global` 更新采集器，重启 OpenCode 后开始记录。
- **Claude Code**。`recastflow bind --global` 把以下 4 个变量写入 `~/.claude/settings.json` 的 `env`，重启 Claude Code 后生效，无需手工配置。工作台使用其他端口时，用 `recastflow bind --global --port <端口>` 写入对应地址；不需要采集时用 `recastflow bind --global --no-token-usage` 关闭。

```dotenv
CLAUDE_CODE_ENABLE_TELEMETRY=1
OTEL_LOGS_EXPORTER=otlp
OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4317/api/token-usage/otlp/v1/logs
```

`settings.json` 中如果已有不是 RecastFlow 写入的同名变量，工具保持它们不变，`bind` 会提示冲突，`doctor` 的 `token-usage` 检查项也会报告。这时用量发送到你配置的接收端，请以实际使用的接收端为准。上述变量已在 Claude Code 2.1.270（Windows）上验证可以把请求日志发送到工作台，其他版本和平台尚未逐一验证；`doctor` 的 `token-usage` 检查只核对配置，数据是否到达以工作台为准。

接收端只保存能匹配到本地 Claude Code 会话的用量字段（模型、输入、输出和缓存 token 数）。总 Token 优先使用 CLI 上报的总数，否则按输入、输出、缓存读写和单独上报的推理用量汇总。看板反映已捕获的请求用量。

## 隐私边界

全局观测的技能使用统计记录 CLI 技能工具显式提供的技能名称、调用 ID 和成功信号，不保存其他技能调用参数或返回内容。概览支持近 7 / 30 个 UTC 日、按项目和 CLI 查看。Claude Code 的成功工具回调和 OpenCode 的 `completed` 状态均可用于确认加载，须与同一会话中的技能调用匹配。已安装用户升级后可运行 `recastflow bind --global` 刷新采集器，并重启 OpenCode 以重载插件。旧日志不补计。

监控日志不直接采集对话正文、文件正文或工具输出，但会记录工具名、调用 ID、文件路径、搜索词和范围、Bash 命令前 200 个字符及简短用途说明、CLI 提供的结果状态和退出码，以及节点和会话状态。路径与命令参数可能含敏感文本，截断不等于脱敏。监控日志保存在本机，工作台只监听 `127.0.0.1`。

启用 Claude Code Token 采集后，Claude Code 的遥测日志会经本机回环地址发送到工作台，其中的事件带有提示词和回复正文。工作台只提取每次请求的模型和 token 数，其余内容不写入磁盘。

## 观察流语义

所有普通 CLI 会话在「运行会话」视图展示实时记录：

- **工具时间线**：事件时间按浏览器本地时区显示年月日和时分秒。同一会话内有调用 ID 的开始和结束事件合为一行，显示操作对象、耗时和可用的结果。展开可查看路径、命令片段和原始事件。旧日志按已有信息显示。「正在做什么」实时显示最近仍在执行的工具。
- **文件面板**：「本次会话动了哪些文件」——从 Write/Edit/Read 的 tool_start 收集去重累积。
- **代理和会话关系**：可按日志记录的代理标签过滤事件；父子关系只来自宿主显式记录。历史 `pipeline` 字段只作为声明展示，不从事件顺序或名称推断依赖关系。
- **会话「已完成」**：OpenCode 的空闲表示本轮结束；Claude Code 的 `SessionEnd` 表示会话结束。这些状态不等于任务成功，显式失败或终态中的失败节点会显示为失败。

## 技能库

`/skills` 视图（web 技能编写）。**全局库模式**（`ui --global` / 全局服务）：技能库是用户级资产，库本体存放在 `<数据根>/skills/`（默认 `~/.caesarflow/skills/`），与具体项目解耦——列表/编辑/删除不依赖项目选择，零项目也完全可用；首次访问会把各项目里历史上创建的本地技能幂等导入全局库（文件名缺位才复制，库里改过的不被项目旧副本回冲）。

- **列表**：内置技能标记「内置」（只读，禁编辑/删除），本地技能标记「本地」，均可 CRUD（name 守卫沿用 id 命名规则；同名本地技能优先于内置）。每个本地技能可**禁用/启用**（状态持久化在 `<数据根>/library.disabled.json`）：禁用的卡片置灰带「已禁用」徽标；部署时跳过编译，且**回收**其已落盘的用户级产物（部署即收敛——禁用后点部署，CLI 里该技能随之消失；重新启用再部署则恢复）。
- **编辑**：markdown 编辑器，frontmatter（name/description）+ 正文；无 frontmatter 视为纯正文。
- **GitHub 导入**：工具栏「从 GitHub 导入」→ 输入 `owner/repo` 或完整 URL（可带 `/tree/分支/子目录`）→ 发现仓库内全部 `SKILL.md`（目录名=技能名，description 进预览）→ 勾选导入。与内置同名/名字不合规的行禁选；本地同名行勾选后出现「覆盖同名」开关（不勾时导入按已存在跳过）。导入复用创建语义（墓碑复活 + 重建即启用）。私有仓库 / API 提额：设 `GITHUB_TOKEN`（或 `CAESARFLOW_GITHUB_TOKEN`）环境变量，UI 不做输入框。发现上限 60 技能/仓库；unauthenticated GitHub API 限流 60 次/h（一次发现固定消耗 2 次调用）。
- **部署到 targets**（全局库模式）：targets chip 多选（缺省全选）→ POST `/api/skills/deploy` **整库部署**到**用户级 CLI 目录**（`~/.claude/skills/`、`~/.config/opencode/skills/`）——一次部署所有项目可用；覆盖已有文件前自动备份到 `~/.caesarflow/backup/`；行级「部署」按钮支持**单技能部署**（只写该技能产物，不触碰其他技能）。

### 从会话生成 Skill

在「技能」页点击「从会话生成 Skill」可打开用法指南。在项目根目录用支持该功能的 RecastFlow CLI 安装：

```sh
recastflow context-to-skill install
```

默认安装 Claude Code 命令和 OpenCode 技能，也可用 `--targets opencode` 或 `--targets claude-code` 只装一个。恢复原来的对话：Claude Code 运行 `/context-to-skill`（可加主题）；OpenCode 发普通消息，例如「用 `@context-to-skill` 整理刚才的评审流程」。如果试用时装过旧的 OpenCode 斜杠命令，先按安装器提示将旧文件移出命令目录。宿主从当前对话整理草稿；确认后保存到项目的 `skills/<名称>/SKILL.md`。返回指南点「刷新技能列表」，就能查看当前项目或全局工作台已识别项目里的新技能。全局库里的同名条目不会被替换；如果碰到重名，请另取名称。

要复用生成的 Skill，从列表中的该技能行点击「部署」，选择需要的宿主并确认。项目模式部署到当前项目，全局模式部署到用户级目录。新开 Claude Code 会话运行 `/<名称>`，或在新的 OpenCode 会话里发普通消息并提及 `@<名称>`。只有宿主实际发出的 Skill 调用事件会计入使用统计；保存文件、查看正文或普通读文件不等于调用。升级后，项目模式可重新执行 `recastflow observe --targets <宿主>` 并重启 CLI，让会话时间线记录后续调用的技能名。

### 本机安装来源

技能库 `/skills` 在同一张表中显示库内技能和本机安装技能。同名技能合为一行，保留库内描述和管理操作，并标注宿主。点击「查看」或技能名可在右侧抽屉阅读正文；有多个版本时可在抽屉内切换，默认显示库内版本。本机版本显示安装路径，仅在本机发现的技能也提供正文摘要。通过来源筛选「本机安装」可查看所有找到安装位置的技能。

本机安装技能也可分类。分类按名称保存，同名版本共用；设为空可清除。全局模式将分类写入工作台的技能元数据，项目模式保存至该项目的 `.caesarflow/skill-categories.json`，安装目录和 `SKILL.md` 内容无需改动。

点击「刷新本机安装」可重新扫描 Claude Code 和 OpenCode 的用户级技能目录，以及当前项目（全局模式下为已注册项目）的 `.claude/skills`、`.opencode/skills` 和 `.agents/skills` 等目录。支持 OpenCode 分组目录或顶层 Markdown 技能。安装来源显示磁盘上的文件，不代表当前 CLI 会话已加载它们；宿主插件或自定义配置注册的额外目录不在扫描范围内。

### 技能自动引导（auto-bootstrap）

部署 ≠ 被使用：CLI agent 只有在主动查用技能目录时技能才生效。recastflow 借鉴 superpowers 验证过的机制，在会话启动时把已部署技能清单**主动注入** CLI 上下文，并提供**强度分级**控制（`/skills` 部署面板内设置）：

| 档位 | 语义 |
| --- | --- |
| `关闭`（off） | 全部不注入；已部署技能仍可用 Skill 工具手动调用 |
| `温和`（normal，默认） | 「任务开始前检查清单，命中再调用」 |
| `严格`（strict） | 「哪怕只有 1% 适用也必须先调用」（措辞对齐 superpowers） |

强度模型：**一个全局档位**。旧文件读 `default`，忽略 `skills` 覆盖表；下次显式设置写入 `<数据根>/library.intensity.json` 的 `{ "version": 2, "intensity": "…" }`。在全局部署面板或用 PATCH `/api/bootstrap`（`{ "default": "strict" }` 等）设置。技能列表分别展示源启用、目标产物是否存在或过期，以及注入通道状态。`configured` 表示配置已就绪；会话是否加载由宿主决定。注入清单按名称排序、上限 20 个，超出的条目标为 `omitted-by-limit`。

两端注入通道（全局模式，bind/部署时自动维护）：

- **claude-code**：`~/.claude/settings.json` 的 SessionStart hook（matcher `startup|clear|compact`，resume 不重复注入）→ 执行 `<数据根>/runtime/bootstrap.mjs`——自包含脚本**每次会话动态读取** `~/.claude/skills/` 与强度状态文件，输出 `hookSpecificOutput.additionalContext`；任何异常静默退出，绝不阻断会话启动。部署/强度变更后无需重跑 bind（脚本读的是实时状态）。
- **opencode**：`~/.config/opencode/AGENTS.md` 的 `<!-- CAESARFLOW_SKILLS_START/END -->` 托管段（标记注释包裹，段外内容——含 CodeGraph 等其他托管段——不受影响）。技能部署/启停回收/强度与默认档变更后由 server 重写段落；`recastflow bind --global` / unbind 负责初始化与移除。opencode 无 additionalContext 等价 hook，指令文件是其官方注入通道。

技能解析优先级全链路一致：**本地 > 内置**（compile/checkTemplates/deploy/rollback 同步学习 `skills/<name>/SKILL.md` 本地技能；单项目模式读项目根，全局库模式读数据根）。

## 托管运行

网页已移除托管运行。已有记录仍可用下面的 CLI 命令访问。兼容的运行时接受由 Agent、Command、人工 Gate 组成的单一线性链：仅无条件边，`maxParallel: 1`。命令通过 `RECASTFLOW_INPUTS_JSON` 读取声明的输入，命令文本不进行输入插值。

```bash
recastflow compile
recastflow run pipelines/generated/my-flow.manifest.json --inputs '{"subject":"docs"}'
recastflow runs list
recastflow runs show <id>
recastflow runs events <id>
recastflow runs approve <id>
recastflow runs reject <id>
recastflow runs cancel <id>
recastflow runs retry <id> --confirm
```

运行、任务、尝试、审批和事件保存在 SQLite。历史拓扑读取创建时的 manifest 快照。CLI 和项目 Web 服务默认共用项目内 `.caesarflow/runs.sqlite`；全局 Web 服务使用 `<数据根>/projects/<项目 ID>/runs.sqlite`。CLI 用 `--cwd <项目路径> --state-dir <数据根>/projects/<项目 ID>` 可访问相同的全局运行历史。

CLI 执行遇审批暂停时退出 `3`，成功退出 `0`，失败或中断退出 `1`。等待中的审批在重启后仍有效。若进程在任务中途退出，运行会标记 `interrupted`，不会自动重放。确认旧进程已结束并检查工作区改动后，可显式重试；已成功的任务不会重跑。托管日志含有限长度的 stdout/stderr，与普通观察会话的日志分开。

在仓库中可运行 `recastflow run pipelines/generated/managed-review.manifest.json`，体验命令和人工审批，无需模型连接。

## Server & UI

### ui 命令

```bash
recastflow ui [--port 4317] [--no-open] [--projects <dir>]
```

- 仅监听 `127.0.0.1`（本地回环，不暴露局域网）；`--port 0` 时随机端口，启动后打印实际监听 URL。
- 无 `--no-open` 时自动调系统浏览器（`open` / `xdg-open`，失败静默）。
- SIGINT / SIGTERM 优雅关闭（server.close + chokidar.close）。
- Web 工作台由服务端托管：npm 安装后使用包内产物，从源码运行时使用 `pnpm build` 生成的前端产物。
- `--projects <dir>`：扫描 `<dir>` 下一层含 `pipelines/` 的子目录，注册为可切换项目根（不传则维持单项目，行为完全不变）。多根时画台顶部出现项目切换器。
- **激活制**：全部路由作用于 server 的「激活根」（默认启动根），切换 = `POST /api/projects/:id/activate` 改写 server 全局激活根——多浏览器标签页共享同一激活状态，切换后列表/画布/会话流均指向新根。

### Web 工作台

repo 内 `recastflow ui` 会自动检测 `packages/web/dist` 并托管画台（构建一次即可）：

```bash
pnpm build
recastflow ui        # 或 node packages/cli/dist/index.js ui --no-open
# 浏览器打开 http://127.0.0.1:4317
```

壳与页面（全局观察模式下跨项目聚合；单项目模式行为不变）：

- **会话**（`/sessions`，首页）：按项目筛选观察记录，桌面在全宽列表下方展开详情。「观察到的流程」显示记录中的节点和状态，虚线表示首次出现顺序；点击节点可筛选时间线。详情支持深链、已采集模型和 Token、复制会话 ID、导出 JSONL、自动跟随和展开原始事件。
- **用量**（`/usage`）：全局模式下查看已使用模型、Token 趋势和会话排行。旧 `/sessions?tab=tokens` 链接会跳转。
- **概览**（`/overview`）：跨项目会话状态、最近会话和技能使用趋势。
- **流水线目录**（`/pipelines`）：按项目读取 `pipelines/generated/*.manifest.json`，展示校验结果、只读拓扑和部署预览。
- **托管运行旧链接**（`/runs`）：显示停用说明和 CLI 历史访问指引。
- **技能库**（`/skills`）：内置/本地技能卡片 + markdown 编辑 + 整库部署到 targets（见「技能库」小节）。
- **全局模式**：流水线来源是所选项目；部署写入用户级 CLI 目录，观察器由 `bind --global` 单独维护。旧的 `<数据根>/pipelines/*.cf.yaml` 可通过只读迁移 API 取出，放进所属项目的 `pipelines/` 再编译。

### Playwright e2e

浏览器用例位于 `packages/web/e2e/`，通过 `pnpm e2e` 单独运行：

- `pipeline-catalog.spec.ts` — 只读目录、部署预览和确认、项目绑定；
- `sessions-live.spec.ts` — 列表实时性（直写 session 文件 → 列表页自动出现，不刷新）；
- `project-switch.spec.ts` — 多项目切换（切换器换根：流水线列表随激活根切换并可还原）；
- `session-observation.spec.ts` — 会话深链、记录事实和实时追加；
- `workbench.spec.ts` — 技能趋势、窄屏操作与技能批量部署。

```bash
pnpm build                                                       # e2e 需要 web dist 与各包构建产物
pnpm --filter @recastflow/web exec playwright install chromium   # 首次运行安装浏览器（缓存在 ~/Library/Caches/ms-playwright）
pnpm --filter @recastflow/web exec playwright test               # 或在 web 包内 pnpm e2e
```

globalSetup 自管生命周期：mkdtemp 临时项目（demo pipeline 夹具）+ 真实 `buildServer`（webDist=dist）listen `127.0.0.1` 随机端口，teardown 关闭并清理。事件模拟为直写 `.caesarflow/sessions/*.jsonl`，走真实 chokidar→SSE 链路。

### REST / SSE 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/pipelines` | 项目 manifest 目录，含校验结果；多项目全局模式使用 `?projectId=` |
| GET | `/api/pipelines/:name` | 读取经校验的 manifest |
| GET | `/api/legacy-pipelines[/:name]` | 只读 YAML 迁移列表和原文 |
| POST | `/api/pipelines/:name/diff` | 编译 diff 预览，不写盘 |
| POST | `/api/pipelines/:name/deploy` | 发送 `confirm: true` 与 `/diff` 返回的 `fingerprint`；计划变更返回 409，需重做预览 |
| POST | `/api/pipelines/:name/runs` | 用 `{ manifestHash, target?, inputs? }` 启动托管运行 |
| GET | `/api/runs`、`/api/runs/:id` | 运行历史和含固定 manifest 的详情 |
| POST | `/api/runs/:id/approval`、`/cancel`、`/retry` | 审批传 `{ taskId, approved }`，重试传 `{ confirm: true }` |
| GET | `/api/runs/:id/events`、`/stream` | 按 `?after=<seq>` 分页的事件，以及实时状态 SSE |
| GET | `/api/templates` | 内置模板目录（pipelines / agents / skills 三表） |
| GET | `/api/pipeline-templates/:name` | 查看内置流水线定义，不需项目 ID |
| POST | `/api/pipeline-templates/:name/apply?projectId=…` | 传 `{ "confirm": true }`，只编译该模板，创建 `pipelines/<name>.cf.yaml` 与 `pipelines/generated/<name>.manifest.json`；同名返回 409，不部署 CLI |
| GET | `/api/capabilities` | 适配器能力元数据（显示名/节点类型/条件模式/观察能力，前端值域收敛用） |
| GET | `/api/health` | 健康探针（pid + 版本，壳侧栏连接状态用） |
| GET | `/api/sessions` | 会话列表（按开始时间倒序；全局模式聚合全部项目并附 projectId/projectName） |
| GET | `/api/sessions/:id` | 完整 SessionRun（404 兜底） |
| GET | `/api/sessions/:id/events` | 事件游标分页（`?cursor=&limit=`，1..200；时间线增量加载用） |
| GET | `/api/sessions/:id/stream` | SSE 实时推送；`delta=1` 时先发快照，再发带 `from` 游标的追加事件（心跳 15s） |
| GET | `/api/skills` | 技能目录（本地 + 内置，标 `source`，含 description） |
| GET | `/api/skills/:name` | 技能 markdown 原文（404 兜底） |
| POST | `/api/skills` | 新建本地技能（与内置同名 → 409） |
| PUT | `/api/skills/:name` | 覆写本地技能（内置 400 只读） |
| DELETE | `/api/skills/:name` | 删除本地技能（内置 400 只读） |
| POST | `/api/skills/deploy` | 整库部署本地技能产物到 targets（`{ targets? }`，缺省全部） |

会话数据来自 chokidar 增量追读 `.caesarflow/sessions/*.jsonl`（hooks 事件由 Plan 2 生成的插件直写），启动时全量恢复、运行中增量解析。

### init 向导

```bash
recastflow init
```

交互式（TTY）向导：multiselect 选 targets → select 选内置 pipeline 模板 → 生成 `pipelines/<template>.cf.yaml`（同名冲突自动 `<name>-2.cf.yaml`）→ 询问是否立即 deploy（复用 deploy 流程与确认语义）。非 TTY 环境直接报错 exit 1。

### 独立 server 入口

不经过 cli 也可单独起服务：

```bash
node packages/server/dist/index.js
# env：CAESARFLOW_PROJECT_ROOT（默认 cwd）、CAESARFLOW_PORT（默认 4317）
```

## Pipeline DSL（caesarflow/v1）

pipeline 是一个 YAML 文件（约定放 `pipelines/*.cf.yaml`），声明一组节点与执行顺序：

```yaml
apiVersion: caesarflow/v1
name: feature-dev            # 编译为入口命令 /pipeline-feature-dev
description: 标准特性开发流程（spec-kit 式阶段门禁）
targets: [claude-code, opencode]   # 为哪些 CLI 生成配置
nodes:
  - id: specify
    type: agent
    template: spec-writer
    tools: [Read, Glob, Grep]      # 工具白名单，收窄 agent 能力面
  - id: plan
    type: agent
    template: planner
  - id: human-review
    type: gate
    mode: human                    # 给目标 CLI 的人工确认指令；auto=自动放行指令
  - id: implement
    type: agent
    template: implementer
  - id: verify
    type: agent
    template: verifier
  - id: inspect-failure
    type: gate
    mode: human
edges:                            # 旧二元组 = 无条件顺序依赖（when: always）
  - [specify, plan]
  - [plan, human-review]
  - [human-review, implement]
  # 新对象形式支持分支条件（编译为 CLI 指令级软约束）：
  - from: implement
    to: verify
    when: on-success              # 仅上游成功后进入
  - from: implement
    to: inspect-failure
    when: on-failure              # 仅上游失败后进入
    label: 检查实施失败原因
```

控制流可以引用一层 `group`：

```yaml
maxParallel: 4
inputs:
  - { name: services, type: list, required: true }
nodes:
  - { id: deploy-each, type: foreach, over: services, as: service, maxParallel: 2, body: deploy-one }
  - { id: upgrade, type: loop, max: 3, until: { node: compile, verify: pass }, body: upgrade-one }
edges: [[deploy-each, upgrade]]
groups:
  - id: deploy-one
    nodes:
      - { id: deploy-service, type: agent, template: implementer }
  - id: upgrade-one
    nodes:
      - { id: compile, type: command, command: pnpm build, verify: [pnpm test] }
```

group 只能嵌套一层，内部只允许 `agent`、`skill`、`gate`、`command`；所有 scope 的节点 id 全局唯一。目录拓扑只显示顶层控制节点；编辑定义后重新编译即可更新目录。

部署为原生 CLI 命令时，人工确认由宿主遵循生成的指令；托管运行的人工审批由 RecastFlow 持久化并暂停执行。基础示例见 [`example.cf.yaml`](../pipelines/example.cf.yaml)，条件分支见 [`branching-example.cf.yaml`](../pipelines/branching-example.cf.yaml)，运行时字段和控制流见 [`runtime-control.cf.yaml`](../pipelines/runtime-control.cf.yaml)；三者都可以直接校验。

### 节点类型

| type | 语义 | 编译产物（claude-code） | 必填特有字段 |
|---|---|---|---|
| `agent` | 干活的执行单元 | `.claude/agents/<id>.md` | — |
| `skill` | 复用已有 skill 工作流 | skill 引用/安装 | — |
| `gate` | 人工审批卡点 | 入口 command 的审批提示 | `mode: human \| auto` |
| `command` | 注入原生命令（如 `git commit`） | 入口 command 片段 | `command: "..."` |
| `foreach` | 对列表输入或上游输出的每一项执行 group | 入口 command 的循环说明 | `over`、`body` |
| `loop` | 重复执行 group，直到验收通过或达到轮数 | 入口 command 的循环说明 | `max`、`body` |

### 字段说明

**顶层**：`apiVersion`（固定 `caesarflow/v1`）、`name`（同受 id 命名规则约束）、`description`（可选）、`targets`（非空子集）、`nodes`（非空）、`edges`（默认 `[]`）。

**节点**：`id`（唯一）、`type`、`template`（内置模板名或项目已有 agent 引用）、`model`（可选）、`tools`（可选白名单）、`mode`（仅 gate）、`command`（仅 command）。

**运行时顶层字段**：

- `inputs`：非空输入声明列表。每项包含 `name`、可选 `description`、`type: string | list`（默认 `string`）、`required` 和 `default`。`name` 遵循 id 命名规则；`required: true` 与 `default` 互斥；`list` 输入不能设置 `default`。
- `env`：非空环境变量声明列表。每项包含 `name`、可选 `description` 和 `required`；名字必须匹配 `^[A-Z][A-Z0-9_]{0,63}$`。这里只声明名字，值由运行环境提供。
- `verify`：非空命令列表，作为整条流水线完成后的验收命令。
- `maxParallel`：顶层最大并发数，整数 `1..64`，缺省为 `1`。
- `groups`：可选步骤组列表，每组包含 `id`、可选 `description`、非空 `nodes` 和默认 `[]` 的 `edges`。

**节点运行时字段**：

- `instructions`：非空任务说明，仅适用于 agent 和 skill。
- `verify`：非空验收命令列表，适用于 agent、skill 和 command。
- `outputs`：非空产出声明列表，适用于 agent、skill 和 command。每项包含唯一的 `name`、可选 `description` 和 `type: string | number | boolean | json`。
- `retry`：重试策略，适用于 agent、skill 和 command。`max` 是 `1..10` 的额外重试次数；`on` 可为 `always` 或 `transient`；`backoffMs` 是不小于 0 的整数。
- `timeoutMs`：正整数毫秒超时，适用于 agent、skill 和 command。
- `continueOnError`：失败后是否继续下游步骤，适用于 agent、skill 和 command。
- `provider`：模型提供方，仅适用于 agent。
- foreach：`over` 是 list 输入名或 `output:<node>.<key>`；可选 `as`；可选 `maxParallel` 为 `1..64`；`body` 引用 group id。
- loop：`max` 为 `1..100`；可选 `until: { node, verify: pass }`；`body` 引用 group id。

**命名规则**：`id` 与 `name` 必须匹配 `^[a-z][a-z0-9-]*$`（小写字母开头，小写字母/数字/连字符）——它们会出现在生成的文件名与命令名中，必须跨平台安全。

**边条件**：旧 `[from, to]` 二元组保持兼容，等价于 `when: 'always'`；新对象形式 `{ from, to, when?, label? }` 支持 `always / on-success / on-failure`。条件边编译为**入口命令内的明确 CLI 指令**（例如"仅在 verify 失败后进入 rollback 路径"）——这是 CLI 指令级软约束，不是 RecastFlow 服务端调度；运行图只高亮实际收到事件的节点，未触发的条件路径保持未执行。第一版不支持任意表达式、变量求值或外部审批结果；同一对节点的重复边、非法条件组合在图校验阶段拒绝。

**输入占位符**：使用 `${input.<name>}` 引用已声明的字符串输入，只能出现在 `command`、`verify` 命令和 `instructions` 中。名字必须对应 `inputs` 中的声明；`list` 输入不能放进占位符；`${input.` 写法不完整也会报错。其他 `${...}`（例如 shell 的 `${HOME}`）原样保留。当前校验器尚未检查 group 边的 `label`，不要在该位置使用输入占位符。RecastFlow 不在部署时替换占位符，而是在生成的入口指令中要求宿主 CLI 收集并传递输入。应先声明输入，再在步骤里引用；网页编辑器在草稿不合法时会阻止继续图形编辑，需要撤销后重来。

**当前编译支持边界**：schema 接受字段不等于 RecastFlow 已有执行引擎。`instructions` 会进入 agent/skill 定义；节点 `verify`、`outputs`、`retry`、`timeoutMs`、`continueOnError`，以及输入、环境变量、条件边、group/控制节点和流水线 `verify` 会编译成宿主 CLI 的文字指令。Claude Code agent 会接收 `model`/`tools` frontmatter；OpenCode 因原生格式语义不同，当前不映射这两个字段。顶层和 foreach 的 `maxParallel` 以及 `provider` 当前只保留在 DSL/IR 中，不写入部署产物。占位符由宿主按文字指令传递，不是 RecastFlow 的字符串替换。真正的调度、验收、重试、超时、并发限制和恢复将在未来版本提供。

**网页编辑边界**：输入声明和普通节点的 instructions、verify、outputs、retry、timeout、continue-on-error、provider 可在属性面板编辑。`env`、流水线级 `verify`、顶层 `maxParallel`、group 结构和控制节点的创建仍需使用 YAML。

### 校验

`recastflow validate` 依次执行三层检查：

1. **形状**（zod schema，`.strict()` 拒绝未知键，拼写错误直接报错）：字段出现在不适用的节点类型上、声明名字重复、输入同时设置 `required: true` 与 `default` 都会被拒绝
2. **图语义**（`validateGraph`）：
   - `DUPLICATE_ID` — 节点 id 重复
   - `EDGE_UNKNOWN_NODE` — 边引用了不存在的节点
   - `CYCLE` — 图中存在环（含自环），DFS 检测并输出环路径
   - `ORPHAN_NODE` — 孤立节点（仅警告，不阻塞）
   - `UNKNOWN_INPUT` — 占位符引用了未声明的输入
   - `LIST_INPUT_PLACEHOLDER` — 列表输入被用于字符串占位符
   - `MALFORMED_PLACEHOLDER` — `${input.` 占位符写法不完整或名字非法
   - `PLACEHOLDER_NOT_ALLOWED` — 输入占位符出现在不允许的位置
   - `DUPLICATE_EDGE` — 同一 scope 内存在重复边
   - `INVALID_BRANCH` — 同一节点混用无条件边和条件出边
   - `DUPLICATE_GROUP` / `UNKNOWN_GROUP` — group id 重复或控制节点引用不存在的 group
   - `CONTROL_IN_GROUP` — group 内包含 foreach/loop
   - `INVALID_FOREACH_SOURCE` — foreach 来源不是 list 输入或拓扑上游已声明输出
   - `INVALID_LOOP_UNTIL` — loop 的 until 不是 body 中带 verify 的节点
3. **编译期**（`checkTemplates`）：agent / skill 节点的 `template` 必须命中内置模板表或项目内已有文件。依赖真实项目上下文，故在 `deploy` 写盘前执行：缺失模板整单拒绝、零落盘；`recastflow validate` 覆盖第 1、2 层

输出纪律：结果走 stdout（`OK <file> (N nodes, M edges)`），问题走 stderr（`INVALID` / `warning [CODE] msg` / `- [CODE] msg`）；无效文件退出码 `1`。

### 查看运行计划

`--plan` 读取旧 YAML 并输出只读计划：

```bash
recastflow run pipelines/example.cf.yaml --plan
recastflow run pipelines/example.cf.yaml --plan --target opencode --json
recastflow run pipelines/example.cf.yaml --plan --cwd /path/to/project
```

计划摘要按拓扑顺序列出 executor、command/gate 信息、agent/skill 模板/模型/工具、节点验收命令、foreach/loop 的 body，以及规范化 `PipelineIR` 的 SHA-256 `irHash`。摘要不展开 inputs、env、instructions、outputs、retry、timeoutMs 或 continueOnError；完整声明仍以 YAML 为准。`irHash` 基于规范化 IR 计算，覆盖的策略数据比摘要更多。`--target` 缺省取流水线 `targets[0]`，并且必须属于该流水线。`--json` 只向 stdout 输出 JSON，警告写 stderr。无效 DSL、文件或 target 退出码为 `2`。

使用生成的 `.manifest.json` 作为参数可启动[托管运行](#托管运行)。

## Monorepo 结构

```
packages/
  core/       @recastflow/core      DSL schema、图校验、加载器、会话模型（tool 事件）、adapter 契约 + topoOrder + 通用 diff/deploy/backup/rollback + 观察固化 captureToPipeline（纯逻辑，无 IO）
  adapters/   @recastflow/adapters  claude-code / opencode 编译器 + hooks v2 全量工具遥测 + 内置模板（4 套 pipeline / 13 agent / skills）+ 技能本地化 + detect + 契约测试
  compiler/   @recastflow/compiler TypeScript / YAML manifest 编译
  runtime/    @recastflow/runtime  SQLite、线性任务执行与人工审批
  cli/        @recastflow/cli       编译、部署、观察和托管运行命令
  server/     @recastflow/server    fastify REST（pipelines/sessions/skills）+ chokidar 会话聚合 + SSE 实时推送
  web/        @recastflow/web       Vue 3 工作台：会话、技能、用量与流水线目录
```

下游包只允许从 `@recastflow/core` 的 barrel 导入（公共 API surface 有契约测试钉住）。

## 开发

```bash
pnpm test      # 先全量构建再跑 Vitest
pnpm build     # tsc 构建全部包（web 为 vue-tsc + vite build）
pnpm lint      # eslint 全仓（TS 包 + web vue，存量零告警）
pnpm e2e       # Playwright 冒烟（根脚本转发到 web 包；需先 pnpm build）
pnpm -r test   # 按包跑测试
```

推送到 GitHub 的提交和 pull request 会运行 [CI 工作流](../.github/workflows/ci.yml)：在 Ubuntu 上执行 lint，在 Ubuntu 和 Windows 上安装依赖、运行单元测试和端到端测试。

- TypeScript strict + ESM（NodeNext），相对导入一律带 `.js` 后缀
- DSL 用 Zod，测试用 vitest；web 组件测试用 vitest + jsdom，e2e 用 Playwright（单列，不计入 vitest 门禁——冒烟需真实 server 与浏览器）

### npm 打包与发布

正式发版使用 [Release 工作流](../.github/workflows/release.yml)。首次使用前，在 npm 上创建对 `@recastflow` 的包有读写权限的访问令牌，并添加为 GitHub 仓库的机密 `NPM_TOKEN`（Settings → Secrets and variables → Actions）。

发版时在 Actions 的 "Release" 工作流中输入目标版本。工作流会在需要时更新六个包的版本，运行 lint 和单元测试并打包，再提交版本修改和创建 `v<版本>` 标签。按 `core` → `compiler` → `adapters` → `runtime` → `server` → `cli` 的顺序发布到 `next`；六包齐全后再依序提升到 `latest`。如果标签已创建但发布中断，请从同一个 `v<版本>` 标签重新触发（`gh workflow run release.yml --ref v<版本> -f version=<版本>`）；只有标签与构建提交一致时才能继续。发布后单独安装 CLI 即可。

需要在本机检查发布包时，在工作区根目录通过 `pnpm test`、`pnpm lint` 和 `pnpm e2e` 后生成：

```bash
pnpm run pack:release --pack-destination ./release
```

该命令打包 core、compiler、adapters、runtime、server 和 cli。服务端 tarball 自带 Web 工作台。把六个 tarball 一起交给 `npm install --prefix <临时目录> --ignore-scripts`，即可在隔离目录中试装本次构建的依赖。

npm 包页面的正文来自 [`packages/cli/README.md`](../packages/cli/README.md)。更新正文或包元数据后，需要发布新的 CLI 版本才会反映到 npm 页面。先用 `npm publish <tarball> --access public --tag next` 逐个发布，确认仅安装 CLI 的确可使用新版工作台，再用 `npm dist-tag add <package>@<version> latest` 按依赖顺序提升标签。

- 各源码文件均有中文 JSDoc，可作导航

## 已知限制

- **opencode gate 不可行（spike 结论）**：opencode 1.19.0 没有可挂钩的提问类工具；唯一挂得上「等人」语义的 `permission.ask` 是裁决钩子（插件决定 allow/deny，每次权限调用都触发），映射成 gate_wait/gate_pass 会刷屏且语义错位——故 opencode 侧不 emit gate 事件（结论已写入插件源码注释）。
- **hooks 真机验证**：opencode PASS / claude-code 待跑（opencode 通道 2026-11-20 真机 PASS；hooks v2 的 claude-code 通道真机验证同样待跑）。
- **技能部署写盘是用户级**：「部署到 targets」写入用户级 CLI 目录（`~/.claude/skills/`、`~/.config/opencode/skills/`），无项目级部署；内置技能不落盘（各 CLI 已自带）。
- **技能自动引导仅全局模式**：bootstrap 注入只服务全局库部署（deployRoot = 用户主目录）；单项目模式的部署不注入。opencode 侧引导依赖 `~/.config/opencode/AGENTS.md` 托管段（`CAESARFLOW_SKILLS` 标记注释）——请勿手工改写段内内容（server 会在下次部署/强度变更时重写），段外内容不受影响；强度状态文件损坏按缺省档兜底，绝不阻断会话启动。
- **登录自启仅覆盖 macOS / Windows**：LaunchAgent 与启动文件夹 VBS 分别在 darwin / win32 安装；Linux 靠懒启动兜底（首次监控事件唤起服务），重启后到首次 CLI 会话之间 4317 不可用。
- **GitHub 导入的 URL 简化**：`/tree/` 形态的 ref 只取单段（分支名含斜杠的仓库请用短格式 + 显式 ref 参数）；仅支持公开仓库直连（私有仓经 env token）；不支持 Claude 插件 marketplace 等非 `SKILL.md` 布局的仓库。
- **分支条件是 prompt/CLI 指令级软约束**：`when: on-success / on-failure` 编译进入口命令文本，依赖 CLI 遵循指令——不是运行时强制调度；不要把它当作事务性分支保证。
- **模板重名检查**：应用模板会检查目标文件名、现有 manifest 和 YAML 声明。工作台不会加载 TypeScript 源码；如果某个未编译的 TypeScript 文件以不同文件名声明了同名流水线，请先重命名或在 CLI 编译现有定义。
- **卸载后的自动清理依赖 CLI 事件**：npm、pnpm 和 yarn 不执行卸载脚本。卸载包之后，要等下一次 Claude Code 或 OpenCode 事件触发采集器，再经过约 60 秒的宽限期，全局绑定才会自动移除；这期间不再使用 CLI 时，绑定会一直保留。希望立即清理时运行 `recastflow unbind --global`。`verify:hooks` 是项目级 CLI 冒烟检查，要求同一会话出现配对的节点起止事件，报告保存在本次临时项目中。`--dry-run` 仍会向临时项目部署，但跳过轮询和报告。自动化录制器测试使用模拟事件，不能替代在真实 Claude Code 和 OpenCode 上分别验证全局绑定、退出与恢复。
- **激活制下 activate 影响未指定项目的请求**：`recastflow ui --projects` 的激活根由多标签页共享；全局服务按显式项目选择查找流水线和托管运行，`activate` 仅校验项目是否存在。
- **会话终态依赖 CLI 生命周期信号**：opencode 侧 `session.status`（busy/idle）与 claude 侧 `SessionEnd`/resume 上报终态与复活（session_active）；进程被 kill -9 / 断电等收不到信号的退出仍无终态——列表 UI 对超过 30 分钟无事件的「运行中」会话降级显示为「未知」兜底。

## License

[MIT](../LICENSE)。第三方材料的署名与许可见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
