# RecastFlow 文档

刚开始？先看 [项目首页](../README.md) 的安装和首次体验。

| 我想做什么 | 去哪里 |
|---|---|
| 观察单个项目或配置全局观测 | [项目级观测](reference.md#安装即监控observe) · [全局绑定](reference.md#全局安装与自动监控一次安装) |
| 看输入、输出和缓存用量 | [Token 消耗与 CLI 配置](reference.md#token-消耗) |
| 编译项目流程、执行和部署 | [编译 manifest](reference.md#编译流水线-manifest) · [托管运行](reference.md#托管运行) · [部署](reference.md#deploy) |
| 查看流水线任务顺序和 IR 哈希 | [`run --plan`](reference.md#查看运行计划) |
| 管理和部署技能 | [技能库](reference.md#技能库) |
| 把一段对话里验证有效的做法保存成技能 | [从会话生成 Skill](reference.md#从会话生成-skill) |
| 了解日志内容和保存位置 | [隐私边界](reference.md#隐私边界) |
| 编写 YAML 或接入本地 API | [流水线 DSL](reference.md#pipeline-dslcaesarflowv1) · [REST / SSE](reference.md#rest--sse-一览) |
| 开发、运行测试或发 npm 包 | [开发](reference.md#开发) · [打包与发布](reference.md#npm-打包与发布) |

示例流程在 [pipelines/](../pipelines/)。

## 更新产品截图

README 的[产品图览](../README.md#产品图览)使用独立的演示数据。更新界面后，可在仓库根目录重新生成：

```bash
pnpm build
pnpm --filter @recastflow/web exec playwright install chromium
node scripts/capture-readme.mjs
```

脚本启动临时工作台，使用独立的项目 manifest、会话和 CLI 配置演示会话、技能、用量、流水线和部署预览。所有画面拍摄成功后才更新 `docs/images/`，无需安装或登录 Claude Code / OpenCode。
