# RecastFlow

**See what coding agents did and turn successful workflows into reusable skills.**

RecastFlow is a local workbench for **Claude Code** and **OpenCode**. Review session activity, observed nodes, and model usage by project. Capture reusable skills from your original conversations or add a built-in pipeline template to a project.

[中文](README.md) · [npm](https://www.npmjs.com/package/@recastflow/cli) · [Quick start](#try-it-in-two-minutes) · [Conversation to Skill](#create-a-skill-from-a-conversation) · [Product tour](#product-tour) · [Documentation](docs/README.md)

![RecastFlow session list with project filters and an expanded OpenCode child session](docs/images/session-list.png)

## Why RecastFlow?

- **See where an agent got stuck.** Follow tool calls, command outcomes, and touched files without digging through a long chat.
- **Reuse a checklist that worked.** Save and categorize it in the skill library, then deploy it to your preferred CLI when needed.
- **Keep tabs on multiple projects.** Use the global workbench to follow sessions and compare recorded input, output, and cache usage across projects and models.

The workbench runs locally and needs no cloud account. Session logs stay on your machine and may contain paths and command snippets. See [privacy details](docs/reference.md#隐私边界).

## Try it in two minutes

With **Node.js 22.16+**, install RecastFlow. `--ignore-scripts` skips install-time global setup.

```bash
npm install -g @recastflow/cli --ignore-scripts
```

To observe one project, run these commands from its root:

```sh
recastflow observe --targets claude-code
recastflow ui
```

Use `--targets opencode` for OpenCode. Leave the workbench running, start a fresh CLI session in that project from another terminal, and follow its activity in **Sessions**.

For several projects and the Token dashboard, run `recastflow bind --global` and `recastflow ui --global`, then restart the CLI. Token usage is collected for both OpenCode and Claude Code. See [global setup](docs/reference.md#全局安装与自动监控一次安装) and [Token collection](docs/reference.md#token-消耗) for details.

To use just the skill library, run `recastflow ui --global`. You don't need to install or bind an agent CLI.

### Create a Skill from a conversation

1. From the project root, run `recastflow context-to-skill install` to add a Claude Code command and an OpenCode skill to the project.
2. Return to the **original CLI conversation**. In Claude Code, run `/context-to-skill`, optionally followed by a topic. In OpenCode, send an ordinary message such as “Use `@context-to-skill` to save the release checklist we just used.” If the host hasn't loaded the new configuration, reopen it and resume the conversation.
3. Review and approve the draft. The CLI saves it to `skills/<name>/SKILL.md`. In the workbench, open **Skills → Create a Skill from a conversation → Refresh skills**, then search for the saved name. In global mode, the project must be registered in the workbench.
4. Click **Deploy** on the skill's row and choose the CLI. In a new Claude Code session, run `/<name>`; in a new OpenCode session, mention `@<name>` in an ordinary message.

![Conversation-to-Skill guide: install, draft, approve, deploy, and reuse](docs/images/context-to-skill-guide.png)

## Product tour

The screenshots use two demo projects: **Storefront** and **Inventory API**.

### 1. Overview — decide where to look first

See what's running, blocked, or failed across projects. Click a status card to find the relevant sessions. Use the skill trend and ranking to see which checklists the agents actually call and open the associated sessions.

![Cross-project overview with session status, CLI breakdown, and skill usage trends](docs/images/workbench-overview.png)

### 2. Sessions — find the run you care about

The workbench opens in **Sessions**. Choose a project or search by keyword; details open below the full-width list on desktop. Expand recognized OpenCode child sessions to see what a background agent did.

![Session list across projects with CLI and status filters and an expanded OpenCode child session](docs/images/session-list.png)

### 3. Session detail — understand what happened

The activity timeline shows full local dates and times alongside command outcomes, durations, exit codes, and touched files. Select a node to filter events. Dashed lines mark the order in which nodes first appeared in the log. Parent and child sessions link only when the host recorded the relationship.

![Session detail with a failed command's exit code and duration, touched files, token usage, and a recorded child session link](docs/images/session-detail.png)

### 4. Token usage — investigate a spike

In global mode, open **Usage** to filter by date, project, CLI, or model. Select a recorded model in the ranking, compare uncached input with output, and open a session from the paginated ranking.

![Token dashboard with input and output trends, cache usage, daily detail, and session ranking](docs/images/token-dashboard.png)

### 5. Pipeline catalog — inspect a project workflow

Browse `feature-dev`, `bugfix`, `refactor`, and `role-pack` in **Pipelines → Built-in templates** without selecting a project. Preview the graph, then choose a registered project and apply the template to create a YAML source and a compiled manifest. Existing files are preserved. The resulting project pipeline opens with a separate CLI deployment preview.

![Built-in pipeline template and project selector](docs/images/pipeline-template-detail.png)

From the CLI, use `recastflow init` or maintain definitions in `pipelines/*.pipeline.ts`, then run `recastflow compile`. Use `recastflow compile --check` in CI to catch stale output.

![Project pipeline detail with the manifest version, read-only graph, and deployment targets](docs/images/pipeline-catalog-detail.png)

### 6. Deployment preview — see what the CLI will get

Choose the target CLI and inspect the file diff before confirming the write. Restart that CLI and use the generated `/pipeline-…` command to run the workflow.

Inspect a legacy YAML plan with `recastflow run pipelines/example.cf.yaml --plan`; add `--json` for machine-readable output. See the [run-plan reference](docs/reference.md#查看运行计划).

![Deployment preview from the selected project's pipeline detail, showing the OpenCode command file diff](docs/images/deploy-preview.png)

### 7. Skill library — reuse checklists across projects

Write a `SKILL.md` or import a skill from GitHub. Browse and categorize both library and installed skills in one list, preview installed versions, and deploy selected library skills to Claude Code or OpenCode.

The conversation guide lives beside **New skill**. A draft becomes searchable after it is saved as a named Skill.

![Skill library with custom checklists, categories, and deployment and injection status per CLI](docs/images/skill-library.png)

If RecastFlow makes your agents easier to follow or your workflows easier to repeat, consider [starring the project](https://github.com/TyresePeng/RecastFlow). · [Report an issue](https://github.com/TyresePeng/RecastFlow/issues) · [MIT](LICENSE)
