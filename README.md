# RecastFlow

**看清 AI Agent 做了什么，把跑通的做法变成下次还能用的工作流。**

RecastFlow 是面向 **Claude Code** 和 **OpenCode** 的本地工作台。你可以在一个页面里找到正在跑、失败或等确认的会话，查看命令结果和涉及的文件。需要稳定复用的流程可以作为项目代码维护、部署到熟悉的 CLI，或交给 RecastFlow 托管执行和审批。

[![npm](https://img.shields.io/npm/v/@recastflow/cli?label=npm)](https://www.npmjs.com/package/@recastflow/cli) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE) · [English](README.en.md) · [文档](docs/README.md)

[两分钟上手](#两分钟上手) · [产品图览](#产品图览) · [常见用法](#常见用法)

![RecastFlow 运行概览：跨项目状态、今日新开主会话、技能调用趋势与最近会话](docs/images/workbench-overview.png)

## 为什么用 RecastFlow？

| 你遇到的事 | RecastFlow 怎么帮你 |
| --- | --- |
| 「几个任务同时跑，我该先看哪个？」 | 概览显示跨项目运行状态；从失败或阻塞卡片直接定位会话。 |
| 「测试失败了，Agent 到底跑了什么？」 | 按时间查看工具、命令结果和涉及文件；可按已记录的代理标签过滤事件。 |
| 「这套评审流程不错，下次不想从头交代。」 | 用项目代码定义步骤和审批，编译后预览 CLI 产物或启动托管运行。 |
| 「用量突然涨了，是上下文变大还是输出变多？」 | 分开看未缓存输入、输出和缓存读写，按项目、CLI 和模型筛选，再从排行跳回对应会话。 |

继续用原来的 CLI 和模型。工作台无需云账号，会话记录保存在本机；详见[隐私说明](docs/reference.md#隐私边界)。

## 两分钟上手

需要 **Node.js 22.16+** 和 Claude Code 或 OpenCode。也可以先看[图览](#产品图览)，下面的截图均使用演示数据。

**先观察一个项目。** 在项目目录里执行：

```bash
npm install -g @recastflow/cli --ignore-scripts
recastflow observe --targets claude-code
recastflow ui
```

用 OpenCode 时把 `claude-code` 换成 `opencode`。`--ignore-scripts` 跳过安装时的全局绑定，由你选择从哪个项目开始观察。保持工作台运行，在另一个终端里打开该项目的新 CLI 会话，让 Agent 做个小任务，比如「找出测试入口并运行测试」，然后回到 **运行会话** 看它的进展。

**想看多个项目或 Token 看板？** 运行 `recastflow bind --global` 和 `recastflow ui --global`，再重启 CLI。OpenCode 和 Claude Code 的用量都会自动采集。[全局模式](docs/reference.md#全局安装与自动监控一次安装) · [Token 采集配置](docs/reference.md#token-消耗)

**把流水线作为项目代码管理。** 将定义放在 `pipelines/*.pipeline.ts`，运行 `recastflow compile` 生成可提交的 `pipelines/generated/*.manifest.json`。CI 可用 `recastflow compile --check` 检查生成结果。现有 `*.cf.yaml` 也能编译，并可继续用于 `deploy` 和 `run --plan`。Web 从生成的 manifest 读取目录、拓扑和声明输入。[完整说明](docs/reference.md#编译流水线-manifest)

从旧 npm 包迁移到 `1.0.0` 后，运行 `recastflow ui --global` 即可切换到新后台。[迁移步骤](docs/reference.md#从旧包迁移后页面返回-404)

## 产品图览

下面用 **Storefront** 和 **Inventory API** 两个演示项目，带你从发现问题走到沉淀工作流。

### 1. 运行概览：先确定哪里需要你

打开 **概览**，先扫一眼运行中、阻塞和失败的会话；点击状态卡就能按条件打开会话列表。今日指标记录当天新开的主会话。下面的技能趋势和排行能帮你发现哪些检查清单经常被用到，也可以点技能查看相关会话。

### 2. 会话列表：在多个任务里找到那一个

用流水线、CLI、状态、时间或关键词筛选。比如在 **运行会话** 搜 `checkout`，可以找到结账问题的跟进工作；OpenCode 已识别的后台子会话会收在主会话下面，点「展开」再看细节。每条会话都有可以直接打开的详情链接。

![会话列表：跨项目会话、CLI 和状态筛选，以及已展开的 OpenCode 子会话](docs/images/session-list.png)

### 3. 会话详情：查清 Agent 做了什么

看到测试失败时，进详情展开对应事件，检查命令摘要、退出码和耗时；在「涉及文件」里定位 Agent 访问过的路径。详情展示已记录的代理标签和宿主明确提供的父子会话链接。

![会话详情：失败命令的退出码和耗时、涉及文件、Token 用量和已记录的子会话链接](docs/images/session-detail.png)

### 4. Token 消耗：找到用量花在哪

在全局模式打开 **运行会话 → Token 消耗**，选日期、项目、CLI 和模型。先对比未缓存输入和输出；如果输出柱太小，切到「仅输出」看波动。点某天看该天明细，或从每页 5 条的用量排行跳到会话。大数字默认用 `k / M / B` 缩写，需要核对时点「显示精确值」。缓存用量来自 CLI 上报，可参阅[统计口径](docs/reference.md#token-消耗)。

![Token 看板：过滤器、输入和输出分项、每日趋势、日期明细和会话排行](docs/images/token-dashboard.png)

### 5. 流水线目录：查看项目声明的流程

用 `recastflow init` 将内置模板写入项目，或直接维护 TypeScript 定义。编译后在 **流水线** 选择项目并查看只读拓扑、目标和输入。

![项目流水线详情：manifest 版本、只读拓扑、运行目标和本次运行的输入](docs/images/pipeline-catalog-detail.png)

### 6. 托管运行：执行并等待人工审批

在流水线详情填写本次运行的声明输入并启动。**托管运行** 显示持久化状态、审批和当时使用的 manifest；重新编译不会改写历史。初版支持 Agent、Command 和人工 Approval 组成的线性链。[托管运行说明](docs/reference.md#托管运行)

![托管运行详情：快照拓扑中验证已完成、评审等待人工批准，下一步尚未执行](docs/images/managed-run-detail.png)

### 7. 部署预览：先看会写哪些文件

在流水线详情打开 **预览部署**，选择目标 CLI 并生成 diff，逐个检查需要新建或更新的原生配置。确认后写入。重新打开目标 CLI，运行部署面板提示的 `/pipeline-…` 命令即可复用。[部署与回滚](docs/reference.md#deploy)

终端中可用 `recastflow run pipelines/example.cf.yaml --plan` 查看旧格式的规范化计划，或用 `recastflow run <manifest>` 启动托管运行。[运行计划说明](docs/reference.md#查看运行计划)

![部署预览：从所选项目的流水线详情查看 OpenCode 命令文件的差异](docs/images/deploy-preview.png)

### 8. 技能库：把检查清单带到不同项目

在 **技能库** 编写或从 GitHub 导入 `SKILL.md`，按场景分类，再勾选要部署到 Claude Code 或 OpenCode 的技能。列表显示各 CLI 的部署与注入状态；全局自动引导档位在部署面板中设置。[技能库指南](docs/reference.md#技能库)

![技能库：自定义技能、分类，以及各 CLI 的部署与注入状态](docs/images/skill-library.png)

## 常见用法

- **回顾一次失败的修复**：从概览点「失败」 → 进入会话 → 展开失败命令和相关节点。
- **复用一套有效的 PR 评审过程**：在项目中定义测试和人工确认步骤 → 编译 → 启动托管运行或预览部署。
- **排查某个项目的用量高峰**：到 Token 消耗选项目 → 点当天趋势 → 从排行打开具体会话核对。

[使用指南与技术参考](docs/README.md) · [反馈问题](https://github.com/TyresePeng/RecastFlow/issues) · [从源码运行](docs/reference.md#从源码运行)

如果 RecastFlow 帮你看清了 Agent 的工作，或者省下了重复搭流程的时间，欢迎给项目点个 **[Star](https://github.com/TyresePeng/RecastFlow)**，让更多人在需要时找到它。
