# RecastFlow

**See what coding agents did and save what worked as reusable skills.** RecastFlow is a local workbench for **Claude Code** and **OpenCode**. Review session activity and model usage by project, organize skills, and preview native CLI deployments.

[中文](https://github.com/TyresePeng/RecastFlow#readme) · [Product screenshots](https://github.com/TyresePeng/RecastFlow/blob/main/README.en.md) · [Report an issue](https://github.com/TyresePeng/RecastFlow/issues)

## Install from npm

Requires **Node.js 22.16.0 or later**. The browser workbench is included through the package's dependencies; no source build is needed.

```bash
npm install -g @recastflow/cli --ignore-scripts
recastflow --help
```

`--ignore-scripts` skips the install hook so you can choose where to enable monitoring. Without it, an interactive global install can bind monitoring to your user-level CLI configuration.

If you are switching from the previous npm package, uninstall it before installing `@recastflow/cli`. Open the global workbench with `recastflow ui --global` to refresh an existing binding and replace an outdated background service. [Migration steps](https://github.com/TyresePeng/RecastFlow/blob/main/docs/reference.md#从旧包迁移后页面返回-404)

## Watch a session

From a project directory, enable monitoring for the CLI you use and open the workbench:

```bash
recastflow observe --targets claude-code
recastflow ui
```

Use `--targets opencode` for OpenCode. Start a new session in that project after enabling monitoring. In **Sessions**, follow tool calls live and see which file paths the agent touched. If your browser doesn't open automatically, use the local URL printed by `recastflow ui`.

## Create and deploy a workflow

Run `recastflow init` to choose a built-in template, or save this example as `review.cf.yaml`:

```yaml
apiVersion: caesarflow/v1
name: review
targets: [claude-code, opencode]
nodes:
  - id: specify
    type: agent
    template: spec-writer
  - id: human-review
    type: gate
    mode: human
  - id: plan
    type: agent
    template: planner
edges:
  - [specify, human-review]
  - [human-review, plan]
```

```bash
recastflow validate review.cf.yaml
recastflow run review.cf.yaml --plan
recastflow deploy review.cf.yaml --targets claude-code
```

Deployment previews the changes before writing native CLI files into the current project. After confirming, open or restart the target CLI and run `/pipeline-review`. The human review gate tells the CLI to ask for confirmation; RecastFlow does not enforce a runtime pause.

`recastflow run <file> --plan` prints a read-only summary of a legacy YAML plan. Use `--target claude-code|opencode`, `--json`, or `--cwd <dir>` as needed.

For managed execution, put the source under `pipelines/`, run `recastflow compile`, and then run `recastflow run pipelines/generated/review.manifest.json`. The managed runtime accepts linear Agent, Command, and human Approval steps. A pending approval survives restart and can be resolved with `recastflow runs approve <id>` or `recastflow runs reject <id>`. Use `recastflow runs list` for history. The [managed run reference](https://github.com/TyresePeng/RecastFlow/blob/main/docs/reference.md#托管运行) covers inputs, exit codes, and recovery.

The `caesarflow/v1` DSL supports `agent`, `skill`, `gate`, and `command` steps plus top-level `foreach` and `loop` controls. A control references a one-level group whose body contains ordinary steps. See the [full DSL and validation reference](https://github.com/TyresePeng/RecastFlow/blob/main/docs/reference.md#pipeline-dslcaesarflowv1).

## Monitor across projects

Use `recastflow bind --global` to enable monitoring in your user-level CLI configuration, then open the multi-project workbench with `recastflow ui --global`. This mode also provides a user-level skill library for managing and deploying reusable skills to both CLIs. Binding also configures token usage collection for Claude Code; restart Claude Code to apply it, or pass `--no-token-usage` to leave its telemetry settings untouched.

| Command | Use it to |
| --- | --- |
| `recastflow run <file> --plan` | Inspect a text or JSON execution plan without running tasks. |
| `recastflow doctor` | Diagnose global bindings, token usage collection, the recorder and local service health. |
| `recastflow context-to-skill install` | Install a Claude Code command (`/context-to-skill [topic]`) and an OpenCode skill (mention `@context-to-skill` in an ordinary message). Review the draft in the original conversation, then refresh the workbench skill library and deploy the saved skill before using it in a new session. |
| `recastflow rollback` | Restore files overwritten by the last backed-up project deployment. |
| `recastflow unbind --global` | Remove RecastFlow's user-level bindings while keeping session history. Package managers do not run scripts on uninstall, so after you remove the package the recorder removes RecastFlow's own bindings by itself once a CLI event fires. Run this command to remove them right away. |

Session logs stay on your machine, and the workbench listens only on `127.0.0.1`. Logs can include tool names, file paths, and truncated shell commands. See the [privacy details](https://github.com/TyresePeng/RecastFlow/blob/main/docs/reference.md#隐私边界).

MIT · [Documentation](https://github.com/TyresePeng/RecastFlow/tree/main/docs) · [Star on GitHub](https://github.com/TyresePeng/RecastFlow)
