# RecastFlow

**See what your coding agents did and run repeatable workflows from project code.**

RecastFlow is a local workbench for **Claude Code** and **OpenCode**. Follow observed activity, define repeatable workflows in your project, and deploy them to the CLI or run them with managed approvals.

[中文](README.md) · [npm](https://www.npmjs.com/package/@recastflow/cli) · [Quick start](#try-it-in-two-minutes) · [Product tour](#product-tour) · [Documentation](docs/README.md)

![RecastFlow overview with cross-project status, new main sessions, skill usage, and recent sessions](docs/images/workbench-overview.png)

## Why RecastFlow?

- **See where an agent got stuck.** Follow tool calls, command outcomes, and touched files without digging through a long chat.
- **Reuse a process that worked.** Author a pipeline in your project, compile it to a manifest, and preview CLI changes or start a managed run.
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

![Session list across projects with CLI and status filters and an expanded OpenCode child session](docs/images/session-list.png)

### 3. Session detail — understand what happened

Check command results, durations, exit codes, and touched files. Filter by recorded agent labels or follow explicit parent and child session links. A historical pipeline label is displayed as a claim from the log.

![Session detail with a failed command's exit code and duration, touched files, token usage, and a recorded child session link](docs/images/session-detail.png)

### 4. Token usage — investigate a spike

In global mode, filter by date, project, CLI, or model. Compare uncached input with output or switch to the output-only scale, inspect a day, and open a session from the paginated ranking. Large numbers use `k / M / B`; toggle exact values to inspect the original counts.

![Token dashboard with input and output trends, cache usage, daily detail, and session ranking](docs/images/token-dashboard.png)

### 5. Pipeline catalog — inspect a project workflow

Put definitions in `pipelines/*.pipeline.ts` or scaffold a built-in YAML template with `recastflow init`. Run `recastflow compile` and commit the generated manifests. The Web catalog shows each project's validated topology, target CLIs, and declared inputs. Use `recastflow compile --check` in CI to catch stale output.

![Project pipeline detail with the manifest version, read-only graph, target CLI, and an input for this run](docs/images/pipeline-catalog-detail.png)

### 6. Managed runs — execute and approve

Start a run with declared inputs from the catalog, or run `recastflow run pipelines/generated/my-flow.manifest.json`. The initial runtime supports linear Agent, Command, and human Approval chains. Run history retains the manifest used at start, and a pending approval survives restart. See the [managed run reference](docs/reference.md#托管运行).

![Managed run snapshot showing verification complete, review awaiting approval, and the next task still pending](docs/images/managed-run-detail.png)

### 7. Deployment preview — see what the CLI will get

Choose the target CLI and inspect the file diff before confirming the write. Restart that CLI and use the generated `/pipeline-…` command to run the workflow.

Inspect a legacy YAML plan with `recastflow run pipelines/example.cf.yaml --plan`; add `--json` for machine-readable output. See the [run-plan reference](docs/reference.md#查看运行计划).

![Deployment preview from the selected project's pipeline detail, showing the OpenCode command file diff](docs/images/deploy-preview.png)

### 8. Skill library — reuse checklists across projects

Write a `SKILL.md` or import a skill from GitHub, organize the library by purpose, and deploy selected skills to Claude Code or OpenCode. The library shows deployment and injection status for each CLI; set the global automatic guidance level in the deployment panel.

![Skill library with custom checklists, categories, and deployment and injection status per CLI](docs/images/skill-library.png)

If RecastFlow makes your agents easier to follow or your workflows easier to repeat, consider [starring the project](https://github.com/TyresePeng/RecastFlow). · [Report an issue](https://github.com/TyresePeng/RecastFlow/issues) · [MIT](LICENSE)
