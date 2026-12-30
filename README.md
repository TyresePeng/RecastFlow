# RecastFlow

**在本机查看 Agent 做了什么，把有效的做法沉淀成 Skill。**

RecastFlow 是面向 **Claude Code** 和 **OpenCode** 的本地工作台。按项目查看会话活动、节点图和模型用量，从原对话提炼可复用的 Skill，或将内置流水线模板添加到项目。

[![npm](https://img.shields.io/npm/v/@recastflow/cli?label=npm)](https://www.npmjs.com/package/@recastflow/cli) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE) · [English](README.en.md) · [文档](docs/README.md)

[两分钟上手](#两分钟上手) · [从会话生成 Skill](#从会话生成-skill) · [产品图览](#产品图览) · [常见用法](#常见用法)

![RecastFlow 会话列表：按项目筛选并展开 OpenCode 子会话](docs/images/session-list.png)

## 为什么用 RecastFlow？

| 你遇到的事 | RecastFlow 怎么帮你 |
| --- | --- |
| 「几个任务同时跑，我该先看哪个？」 | 概览显示跨项目运行状态；从失败或阻塞卡片直接定位会话。 |
| 「测试失败了，Agent 到底跑了什么？」 | 按时间查看工具、命令结果和涉及文件；可按已记录的代理标签过滤事件。 |
| 「这套评审清单不错，下次还想用。」 | 保存到技能库，给它分类，需要时部署到不同 CLI。 |
| 「用量突然涨了，是上下文变大还是输出变多？」 | 分开看未缓存输入、输出和缓存读写，按项目、CLI 和模型筛选，再从排行跳回对应会话。 |

继续用原来的 CLI 和模型。工作台无需云账号，会话记录保存在本机；详见[隐私说明](docs/reference.md#隐私边界)。

## 两分钟上手

需要 **Node.js 22.16+**。先安装 RecastFlow；`--ignore-scripts` 跳过安装时的全局绑定。

```bash
npm install -g @recastflow/cli --ignore-scripts
```

**先观察一个项目。** 在项目目录执行：

```sh
recastflow observe --targets claude-code
recastflow ui
```

用 OpenCode 时把 `claude-code` 换成 `opencode`。保持工作台运行，在另一个终端打开该项目的新 CLI 会话，让 Agent 做个小任务，然后回到 **会话** 看它的进展。

**想看多个项目或 Token 看板？** 运行 `recastflow bind --global` 和 `recastflow ui --global`，再重启 CLI。OpenCode 和 Claude Code 的用量都会自动采集。[全局模式](docs/reference.md#全局安装与自动监控一次安装) · [Token 采集配置](docs/reference.md#token-消耗)

**只用技能库？** 安装后运行 `recastflow ui --global`，不需要绑定或安装任何 Agent CLI。

### 从会话生成 Skill

1. 在项目根目录运行 `recastflow context-to-skill install`，安装 Claude Code 的项目命令和 OpenCode 的项目技能。
2. 回到**原来的 CLI 对话**。Claude Code 运行 `/context-to-skill`，可在后面加主题；OpenCode 发一条普通消息，例如「用 `@context-to-skill` 整理刚才的发布检查流程」。如果宿主还没加载新配置，重新打开 CLI 并恢复原对话。
3. 审阅并确认草稿。CLI 会将它保存到 `skills/<名称>/SKILL.md`。回到 **技能 → 从会话生成 Skill → 刷新技能列表**，即可按生成的名称搜索和查看。全局模式下，该项目需已被工作台识别。
4. 在技能所在行点击 **部署**，选择要用的 CLI 并确认。新开 Claude Code 会话运行 `/<名称>`，或在新的 OpenCode 会话中发普通消息提及 `@<名称>`。

![从会话生成 Skill：安装、生成草稿、确认保存、部署与复用](docs/images/context-to-skill-guide.png)

## 产品图览

下面用 **Storefront** 和 **Inventory API** 两个演示项目，带你从发现问题走到沉淀工作流。

### 1. 运行概览：先确定哪里需要你

打开 **概览**，先扫一眼运行中、阻塞和失败的会话；点击状态卡就能按条件打开会话列表。今日指标记录当天新开的主会话。下面的技能趋势和排行能帮你发现哪些检查清单经常被用到，也可以点技能查看相关会话。

![跨项目概览：会话状态、CLI 分布和技能使用趋势](docs/images/workbench-overview.png)

### 2. 会话列表：在多个任务里找到那一个

工作台默认打开 **会话**。用顶部筛选项或关键词查找；点开会话后，桌面在列表下方显示详情。OpenCode 已识别的后台子会话会收在主会话下面。每条会话都有独立的详情链接。

![会话列表：跨项目会话、CLI 和状态筛选，以及已展开的 OpenCode 子会话](docs/images/session-list.png)

### 3. 会话详情：查清 Agent 做了什么

「活动时间线」按本地时区显示完整日期和时间。展开事件可检查命令摘要、退出码和耗时，也可从「涉及文件」定位路径。「观察到的流程」中，点击节点可过滤事件；虚线只表示记录中节点首次出现的顺序。父子会话按宿主的显式记录链接。

![会话详情：失败命令的退出码和耗时、涉及文件、Token 用量和已记录的子会话链接](docs/images/session-detail.png)

### 4. Token 消耗：找到用量花在哪

在全局模式打开 **用量**，选日期、项目、CLI 和模型。点「已使用模型」里的模型即可筛选，或从用量排行跳回会话。缓存用量来自 CLI 上报，可参阅[统计口径](docs/reference.md#token-消耗)。

![Token 看板：过滤器、输入和输出分项、每日趋势、日期明细和会话排行](docs/images/token-dashboard.png)

### 5. 流水线目录：查看项目声明的流程

在 **流水线 → 内置模板** 浏览 `feature-dev`、`bugfix`、`refactor` 和 `role-pack`，无需先选项目。打开模板查看拓扑，再选一个已识别的项目，点 **应用到项目**，即可生成 YAML 源文件和编译产物；同名时不会覆盖。完成后进入项目流水线详情，可从那里预览 CLI 部署。

![内置流水线模板与项目选择](docs/images/pipeline-template-detail.png)

也可以用 `recastflow init` 生成 YAML，或在 `pipelines/*.pipeline.ts` 维护定义。运行 `recastflow compile` 更新 `pipelines/generated/*.manifest.json`，在 CI 用 `recastflow compile --check` 检查产物。[编译说明](docs/reference.md#编译流水线-manifest)

![项目流水线详情：manifest 版本、只读拓扑和部署目标](docs/images/pipeline-catalog-detail.png)

### 6. 部署预览：先看会写哪些文件

在流水线详情打开 **预览部署**，选择目标 CLI 并生成 diff，逐个检查需要新建或更新的原生配置。确认后写入。重新打开目标 CLI，运行部署面板提示的 `/pipeline-…` 命令即可复用。[部署与回滚](docs/reference.md#deploy)

终端中可用 `recastflow run pipelines/example.cf.yaml --plan` 查看旧格式的规范化计划，或用 `recastflow run <manifest>` 启动托管运行。[运行计划说明](docs/reference.md#查看运行计划)

![部署预览：从所选项目的流水线详情查看 OpenCode 命令文件的差异](docs/images/deploy-preview.png)

### 7. 技能库：把检查清单带到不同项目

在 **技能** 创建或导入 `SKILL.md`。库内技能和本机安装技能在同一张表里，都可以分类；本机版本可以预览正文和路径。需要同步时，勾选库内技能部署到 Claude Code 或 OpenCode。[技能库指南](docs/reference.md#技能库)

「从会话生成 Skill」是操作指南。保存后的 Skill 才会出现在可搜索的列表中。

![技能库：自定义技能、分类，以及各 CLI 的部署与注入状态](docs/images/skill-library.png)

## 常见用法

- **回顾一次失败的修复**：从概览点「失败」 → 进入会话 → 展开失败命令和相关节点。
- **复用一套有效的 PR 评审过程**：把评审清单存入技能库 → 归类 → 按需部署到 CLI。
- **排查某个项目的用量高峰**：到 Token 消耗选项目 → 点当天趋势 → 从排行打开具体会话核对。

[使用指南与技术参考](docs/README.md) · [反馈问题](https://github.com/TyresePeng/RecastFlow/issues) · [从源码运行](docs/reference.md#从源码运行)

如果 RecastFlow 帮你看清了 Agent 的工作，或者省下了重复搭流程的时间，欢迎给项目点个 **[Star](https://github.com/TyresePeng/RecastFlow)**，让更多人在需要时找到它。
