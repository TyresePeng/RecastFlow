# RecastFlow

**Turn a good AI coding session into a workflow you can run again.**

RecastFlow is a local workbench for **Claude Code** and **OpenCode**. See what your agent is doing, capture the steps worth keeping as an editable workflow, and deploy it back to the CLI you already use.

[中文](README.md) · [npm](https://www.npmjs.com/package/@recastflow/cli) · [Quick start](#try-it-in-two-minutes) · [Product tour](#product-tour) · [Documentation](docs/README.md)

![RecastFlow overview with cross-project status, new main sessions, skill usage, and recent sessions](docs/images/workbench-overview.png)

## Why RecastFlow?

- **See where an agent got stuck.** Follow tool calls, command outcomes, and touched files without digging through a long chat.
- **Reuse a process that worked.** Capture a draft, shape it on the canvas or in YAML, and preview the changes before deploying a native CLI command.
- **Keep tabs on multiple projects.** Use the global workbench to follow sessions and compare recorded input, output, and cache usage across projects and models.

The workbench runs locally and needs no cloud account. Session logs stay on your machine and may contain paths and command snippets. See [privacy details](docs/reference.md#隐私边界).

## Try it in two minutes

With **Node.js 22.16+**, run these commands from your project:

```bash
npm install -g @recastflow/cli --ignore-scripts
recastflow observe --targets claude-code
recastflow ui
```

Use `--targets opencode` for OpenCode. `--ignore-scripts` skips install-time global setup. Leave the workbench running, start a fresh CLI session from another terminal in that project, and ask the agent to run your tests. Follow it in **Sessions**.

For several projects and the Token dashboard, run `recastflow bind --global` and `recastflow ui --global`, then restart the CLI. Token usage is collected for both OpenCode and Claude Code. See [global setup](docs/reference.md#全局安装与自动监控一次安装) and [Token collection](docs/reference.md#token-消耗) for details.

After migrating from the previous npm package to `1.0.0`, run `recastflow ui --global` to switch to the updated service. [Migration steps](docs/reference.md#从旧包迁移后页面返回-404)

## Product tour

The screenshots use two demo projects: **Storefront** and **Inventory API**.

### 1. Overview — decide where to look first

See what's running, blocked, or failed across projects. Click a status card to find the relevant sessions. Use the skill trend and ranking to see which checklists the agents actually call and open the associated sessions.

### 2. Sessions — find the run you care about

Filter by pipeline, CLI, status, time, or keyword. Expand recognized OpenCode child sessions under their main session when you want to see what a background agent did.

![Session list showing project and CLI filters, status badges, and an expanded child session](docs/images/session-list.png)

### 3. Session detail — understand what happened

Check command results, durations, exit codes, and touched files. Open the run graph to inspect the observed steps; drag cards or use automatic layout to make room. Use **固化为流程** (capture as a workflow) to start a draft from a run worth repeating.

![Session detail with a tool timeline, run graph, Token summary, and capture entry point](docs/images/session-workbench.png)

### 4. Token usage — investigate a spike

In global mode, filter by date, project, CLI, or model. Compare uncached input with output or switch to the output-only scale, inspect a day, and open a session from the paginated ranking. Large numbers use `k / M / B`; toggle exact values to inspect the original counts.

![Token dashboard with input and output trends, cache usage, daily detail, and session ranking](docs/images/token-dashboard.png)

### 5. Pipeline library — start from a process that works

Choose a built-in template, import a YAML file, or copy an existing workflow for a new project. Filter by target CLI and validation status to find the right starting point.

![Pipeline library with checkout review, inventory checks, and release notes workflows](docs/images/pipeline-library.png)

### 6. Workflow Studio — turn a good run into a repeatable process

Edit in Steps, Canvas, YAML, or Split view. This example inspects a checkout change, adds a regression test, verifies it, and asks for human review on success. Pipelines can also use `foreach` and `loop` control nodes that reference a one-level group. The canvas can edit existing top-level controls loaded from YAML; creating controls and creating or editing group bodies still requires YAML. Inputs and ordinary-node verification, retry, timeout, and related settings are editable in the inspector, while environment declarations, pipeline-level verification, and top-level concurrency remain YAML-only. Human review gates instruct the host CLI to ask for confirmation. See the [pipeline DSL reference](docs/reference.md#pipeline-dslcaesarflowv1).

![Workflow Studio with an editable graph, a human review step, and the workflow YAML](docs/images/workflow-studio.png)

### 7. Deployment preview — see what the CLI will get

Choose the target CLI and inspect the file diff before confirming the write. Restart that CLI and use the generated `/pipeline-…` command to run the workflow.

Before deploying, inspect the normalized execution plan with `recastflow run pipelines/example.cf.yaml --plan`; add `--json` for machine-readable output. The `run` command is plan-only in this release and does not execute tasks. See the [run-plan reference](docs/reference.md#查看运行计划).

![Deployment preview showing the OpenCode target and the native files that would be created](docs/images/deploy-preview.png)

### 8. Skill library — reuse checklists across projects

Write a `SKILL.md` or import a skill from GitHub, organize the library by purpose, and deploy selected skills to Claude Code or OpenCode. Keep review, testing, and release instructions in one place.

![Skill library with custom checklists, categories, and deployment controls](docs/images/skill-library.png)

If RecastFlow makes your agents easier to follow or your workflows easier to repeat, consider [starring the project](https://github.com/TyresePeng/RecastFlow). · [Report an issue](https://github.com/TyresePeng/RecastFlow/issues) · [MIT](LICENSE)
