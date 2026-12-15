# RecastFlow

**看清 AI Agent 做了什么，把跑通的做法变成下次还能用的工作流。**

RecastFlow 是面向 **Claude Code** 和 **OpenCode** 的本地工作台。当你同时开着几个 Agent，一边改代码、一边跑测试时，你可以在一个页面里找到正在跑、失败或等确认的会话，点进去看命令结果和涉及的文件。如果某次任务跑得很顺，还能把观察到的步骤转成流程草稿，补上检查和人工评审，再部署回熟悉的 CLI。

[![npm](https://img.shields.io/npm/v/@recastflow/cli?label=npm)](https://www.npmjs.com/package/@recastflow/cli) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE) · [English](README.en.md) · [文档](docs/README.md)

[两分钟上手](#两分钟上手) · [产品图览](#产品图览) · [常见用法](#常见用法)

![RecastFlow 运行概览：跨项目状态、今日新开主会话、技能调用趋势与最近会话](docs/images/workbench-overview.png)

## 为什么用 RecastFlow？

| 你遇到的事 | RecastFlow 怎么帮你 |
| --- | --- |
| 「几个任务同时跑，我该先看哪个？」 | 概览显示跨项目运行状态；从失败或阻塞卡片直接定位会话。 |
| 「测试失败了，Agent 到底跑了什么？」 | 按时间查看工具、命令结果和涉及文件；在观察流程图里点节点，可以缩小时间线范围。 |
| 「这套评审流程不错，下次不想从头交代。」 | 从会话生成草稿，在步骤、画布或 YAML 中编辑，预览后部署为原生 `/pipeline-…` 命令。 |
| 「用量突然涨了，是上下文变大还是输出变多？」 | 分开看未缓存输入、输出和缓存读写，按项目、CLI 和模型筛选，再从排行跳回对应会话。 |

继续用原来的 CLI 和模型。工作台无需云账号，会话记录保存在本机；记录可能包含文件路径和命令片段，详见[隐私说明](docs/reference.md#隐私边界)。流程是可编辑的 YAML，可以和项目一起管理，也可以在全局工作台维护自己的流程库。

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

从旧 npm 包迁移到 `1.0.0` 后，运行 `recastflow ui --global` 即可切换到新后台。[迁移步骤](docs/reference.md#从旧包迁移后页面返回-404)

## 产品图览

下面用 **Storefront** 和 **Inventory API** 两个演示项目，带你从发现问题走到沉淀工作流。

### 1. 运行概览：先确定哪里需要你

打开 **概览**，先扫一眼运行中、阻塞和失败的会话；点击状态卡就能按条件打开会话列表。今日指标记录当天新开的主会话。下面的技能趋势和排行能帮你发现哪些检查清单经常被用到，也可以点技能查看相关会话。

### 2. 会话列表：在多个任务里找到那一个

用流水线、CLI、状态、时间或关键词筛选。比如在 **运行会话** 搜 `checkout`，可以找到结账问题的跟进工作；OpenCode 已识别的后台子会话会收在主会话下面，点「展开」再看细节。每条会话都有可以直接打开的详情链接。

![会话列表：跨项目筛选、状态和已展开的 OpenCode 子会话](docs/images/session-list.png)

### 3. 会话详情：查清 Agent 做了什么

看到测试失败时，进详情展开对应事件，检查命令摘要、退出码和耗时；在「涉及文件」里定位 Agent 访问过的路径。打开流程图看已观察到的步骤，用「自动排列」「适应画布」或拖动节点调整视角。找到值得复用的会话后，点 **固化为流程**，可以据此生成草稿。

![会话详情：结账任务的工具时间线、可拖动节点、用量摘要和「固化为流程」入口](docs/images/session-workbench.png)

### 4. Token 消耗：找到用量花在哪

在全局模式打开 **运行会话 → Token 消耗**，选日期、项目、CLI 和模型。先对比未缓存输入和输出；如果输出柱太小，切到「仅输出」看波动。点某天看该天明细，或从每页 5 条的用量排行跳到会话。大数字默认用 `k / M / B` 缩写，需要核对时点「显示精确值」。缓存用量来自 CLI 上报，可参阅[统计口径](docs/reference.md#token-消耗)。

![Token 看板：过滤器、输入和输出分项、每日趋势、日期明细和会话排行](docs/images/token-dashboard.png)

### 5. 流水线库：把常做的事留成模板

进 **流水线**，从模板新建、导入已有 YAML，或复制一个流程作为新场景的起点。用目标 CLI 和有效性筛选，就能快速找到适合当前项目的回归、评审或发布流程。

![流水线库：结账评审、库存回归与发布说明流程及其 CLI 目标](docs/images/pipeline-library.png)

### 6. 流程编排：把「这次跑通」改成「下次可跑」

在 **步骤、画布、YAML 或分栏**里检查草稿。以结账为例：先分析现有逻辑，再补回归用例，运行测试，通过后进入人工评审。按需改节点参数和分支条件；还可以用 `foreach` / `loop` 引用一层 group 表达批量和重复步骤。画布可以编辑从 YAML 载入的顶层控制节点，但新建控制节点以及新建或编辑 group 内部步骤仍需使用 YAML。输入和普通节点的验收、重试、超时等设置可在属性面板编辑；环境变量、流水线级验收和顶层并发数仍需使用 YAML。人工确认由宿主 CLI 按指令发起。[流水线 YAML 说明](docs/reference.md#pipeline-dslcaesarflowv1)

![流程编辑器：画布与 YAML 并排，展示检查、实现、验证和人工评审](docs/images/workflow-studio.png)

### 7. 部署预览：先看会写哪些文件

在编辑器里打开 **预览部署**，选择目标 CLI 并生成 diff，逐个检查要新建或更新的原生配置。确认后再写入。重新打开目标 CLI，运行部署面板提示的 `/pipeline-…` 命令即可复用。[部署与回滚](docs/reference.md#deploy)

提交或部署前，也可以先在终端查看规范化后的执行计划：`recastflow run pipelines/example.cf.yaml --plan`。加 `--json` 可供脚本读取。当前 `run` 只提供计划预览，不会执行任务；实际流程仍由部署后的宿主 CLI 按生成指令完成。[运行计划说明](docs/reference.md#查看运行计划)

![部署预览：OpenCode 目标、新建文件统计和将写入的 Agent 与命令差异](docs/images/deploy-preview.png)

### 8. 技能库：把检查清单带到不同项目

在 **技能库** 编写自己的 `SKILL.md`，也可以从 GitHub 导入已有技能。按场景分类，比如回归测试、代码评审、版本发布，再勾选要部署到 Claude Code 或 OpenCode 的技能。这样，常用约定可以单独维护，多个任务都能复用。[技能库指南](docs/reference.md#技能库)

![技能库：自定义技能、分类、来源与部署入口](docs/images/skill-library.png)

## 常见用法

- **回顾一次失败的修复**：从概览点「失败」 → 进入会话 → 展开失败命令和相关节点。
- **复用一套有效的 PR 评审过程**：找一次满意的会话 → 固化为流程 → 加测试和人工确认 → 预览并部署。
- **排查某个项目的用量高峰**：到 Token 消耗选项目 → 点当天趋势 → 从排行打开具体会话核对。

[使用指南与技术参考](docs/README.md) · [反馈问题](https://github.com/TyresePeng/RecastFlow/issues) · [从源码运行](docs/reference.md#从源码运行)

如果 RecastFlow 帮你看清了 Agent 的工作，或者省下了重复搭流程的时间，欢迎给项目点个 **[Star](https://github.com/TyresePeng/RecastFlow)**，让更多人在需要时找到它。
