# RecastFlow Product Redesign

**Status:** Approved for implementation

## Intent

RecastFlow must distinguish authored pipeline code, factual CLI observation, and managed execution. Pipelines are project-owned code assets. Ordinary sessions report only facts supplied by host CLIs. Authoritative pipeline graphs exist only for runs executed by RecastFlow. Skill intensity is one global policy whose configured value is separate from deployment and injection health.

## Goals

- Author pipelines in project TypeScript and compile them explicitly into deterministic, reviewable JSON manifests.
- Keep legacy `*.cf.yaml` as an input format during migration.
- Make manifests the read-only contract consumed by the server, Web, adapters, and managed runtime.
- Allow Web users to set only code-declared inputs for one run; never mutate topology or project source.
- Show ordinary sessions as factual activity and explicit host-provided relationships.
- Show authoritative graphs only for managed runs using the exact persisted manifest/IR snapshot.
- Replace per-skill intensity overrides with one global `off | normal | strict` setting and report target deployment/injection status separately.
- Add a durable managed runtime for a strict linear `agent -> command -> human approval` subset.

## Non-Goals

- Executing project TypeScript while serving Web/API reads or starting a run.
- Web create, import, copy, delete, YAML editing, or topology editing.
- Inferring pipeline provenance or graph edges from ordinary session labels or event order.
- First-release managed execution for skill, foreach, loop, branching, fan-out, or automatic agent retries.
- Backward-compatible retention of per-skill intensity controls.

## Selected Approach

Use a manifest-first phased redesign.

1. Add a TypeScript authoring helper and explicit CLI compiler. TypeScript and legacy YAML compile through one validated pipeline model into the same versioned manifest.
2. Make server and Web pipeline surfaces read-only manifest consumers, remove mutation routes and inferred ordinary-session graphs, and simplify Skill intensity.
3. Add `@recastflow/runtime`, persisting exact manifest/IR snapshots and transactional run state in SQLite.

Alternatives rejected:

- Runtime-first would persist contracts around the current IR before it contains all adapter and historical-display inputs.
- A single replacement change would couple four independently testable migrations and make regressions difficult to isolate.

## Pipeline Sources

- Primary convention: one default export per `pipelines/*.pipeline.ts`.
- A source module exports the result of `definePipeline({...})`; the helper validates no IO and returns the supplied definition.
- TypeScript is executed only by explicit source commands such as `recastflow compile` or migration/scaffold commands.
- Legacy `pipelines/*.cf.yaml` remains accepted by the compiler and existing file-oriented commands during migration.
- Logical pipeline names remain independent of source filenames.
- Duplicate logical names in one project are compilation errors.
- Built-in examples scaffold into project source through CLI; they are never Web-owned records.

## Manifest Contract

Generated manifests are committed project assets under `pipelines/generated/<pipeline-name>.manifest.json`.

Each manifest contains:

- `manifestVersion: "recastflow.pipeline/v1"`
- the fully validated source `pipeline`, preserving descriptions and adapter-relevant declarations;
- normalized `ir`, including its existing `irHash`;
- `manifestHash`, a SHA-256 hash over canonical JSON of `manifestVersion`, `pipeline`, and `ir` only.

Source path and generation time are excluded from semantic identity. Object keys are canonicalized; declaration order remains meaningful. JSON output ends with one newline. Compilation writes only when bytes changed and removes no unrelated files.

Manifest validation reparses the pipeline, repeats graph validation, recompiles IR, verifies exact canonical IR equality, and verifies both hashes. Consumers never trust serialized hashes without this validation.

## Server and Web

- Pipeline APIs list and read validated manifests scoped by project identity.
- Source mutation endpoints are removed: create, update, delete, and arbitrary draft validation.
- Deployment preview/confirmation remains, but consumes a validated manifest.
- The pipeline page remains as read-only catalog, diagnostics, topology, declared inputs, targets, and deployment preview.
- Run initiation accepts only declared input overrides and never changes topology.
- The central server no longer imports project pipelines into a global mutable library. Existing global YAML is exposed as legacy migration input until explicitly converted.

## Sessions and Managed Runs

- `pipeline` text in a legacy session event is a claim, not proof of provenance.
- Ordinary sessions expose timelines, tool/skill activity, touched files, agent labels, and explicit session/agent relationships supplied by hosts.
- Unknown ownership remains unknown. Event order never creates dependency edges.
- Managed runs have explicit provenance and persist the exact manifest and IR used to create them.
- Only managed runs render pipeline topology with task statuses.
- Ordinary-session capture into a deployable inferred pipeline is removed. A future scaffold may emit disconnected discovered nodes, but is outside the initial migration.

## Skill Policy

- Persist one global intensity: `off`, `normal`, or `strict`.
- Legacy state reads `default` and ignores the old `skills` override map; the next explicit mutation writes the new versioned shape.
- Skill list rows do not expose intensity controls.
- Server-computed status distinguishes source enablement, target artifact state, channel installation, active injection, staleness, and omission by the injection limit.
- Unchanged deployment still repairs an owned stale or missing OpenCode managed block.

## Managed Runtime

- Create `@recastflow/runtime`; it consumes validated manifests/IR and never source modules.
- Initial capability profile accepts one connected linear top-level sequence containing only agent, command, and human gate nodes with unconditional edges and `maxParallel: 1`.
- SQLite stores runs, task runs, attempts, approvals, and monotonic events transactionally. Persist exact manifest/IR JSON for historical authority and recovery.
- RecastFlow owns command and agent child processes, logs, timeout, cancellation, process-tree termination, and recovery decisions.
- Human approval is a persisted wait and survives restart.
- Interrupted agents require explicit retry confirmation because they may already have changed the workspace.
- Agent adapters build target-specific Claude Code/OpenCode process specifications; runtime owns process supervision.

## Compatibility and Migration

- Existing YAML validate, plan, and deploy behavior remains available while manifest consumers are introduced.
- Compiler diagnostics use the existing discriminated-result style and print user results to stdout, errors/warnings to stderr.
- Node.js remains `>=22.16.0`, pnpm remains `10.12.1`, modules remain strict ESM/NodeNext, and relative TypeScript imports include `.js`.
- Windows and Linux are equal supported platforms.
- Public behavior changes require reference documentation and focused tests.

## Delivery Plans

1. Manifest foundation: authoring helper, manifest compiler/validator, TypeScript/YAML source loader, CLI compile, examples and docs.
2. Read-only product surfaces: project manifest repository, server query/deploy API, Web catalog/detail, removal of CRUD/editor.
3. Factual observation and global Skill policy/status.
4. Managed runtime capability spikes and durable runtime package.
5. CLI/server/Web managed-run integration and full migration cleanup.

Each plan must leave the repository buildable and testable. The complete redesign is released only after plans 1-5 integrate successfully.
