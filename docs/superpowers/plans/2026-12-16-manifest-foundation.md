# Manifest Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Compile project-owned TypeScript or legacy YAML pipeline sources into one deterministic, validated, commit-ready manifest format.

**Architecture:** `@recastflow/core` owns the pure authoring and manifest contracts. A new Node-only `@recastflow/compiler` package owns source discovery/loading and manifest file IO. The CLI exposes explicit compilation; no server or runtime path executes TypeScript.

**Tech Stack:** TypeScript 5.9, Node.js >=22.16, Zod, native dynamic import/type stripping, Vitest, Commander, pnpm workspaces

**Spec:** `docs/superpowers/specs/2026-12-16-product-redesign-design.md`

## Global Constraints

- Generated manifests are committed assets at `pipelines/generated/<pipeline-name>.manifest.json`.
- Primary sources are one default export per `pipelines/*.pipeline.ts`; `*.cf.yaml` remains accepted.
- The semantic manifest hash excludes source path and generation time and includes canonical `manifestVersion`, `pipeline`, and `ir`.
- Source modules execute only during explicit compile commands.
- Existing YAML validate/run-plan/deploy behavior and adapter output remain unchanged.
- Node.js is `>=22.16.0`; pnpm is `10.12.1`; TypeScript is strict ESM/NodeNext with `.js` relative imports.
- Windows and Linux are supported equally.
- Follow TDD: each production behavior must first have a focused failing test.

## Review Focus

- A manifest whose pipeline was edited without updating hashes must be rejected; Task 1 tests tampering.
- Equivalent TS and YAML definitions must emit byte-identical semantic manifests; Task 2 tests cross-format equality.
- Duplicate logical names from different files must fail before any output write; Task 2 tests all-or-nothing compilation.
- Recompilation must not rewrite byte-identical files or delete unrelated generated files; Task 3 tests write behavior.
- A TypeScript module with no valid default pipeline export or a thrown load error must become a concise diagnostic, not an uncaught stack; Task 2 tests both cases.

---

### Task 1: Core Authoring and Manifest Contract

**Files:**
- Create: `packages/core/src/authoring.ts`
- Create: `packages/core/src/manifest.ts`
- Create: `packages/core/test/manifest.test.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/core/src/browser.ts`

**Interfaces:**
- Consumes: existing `Pipeline`, `pipelineSchema`, `validateGraph`, `PipelineIR`, `compilePipelineIR`, and `canonicalJson`.
- Produces: `definePipeline(definition: Pipeline): Pipeline`; `PipelineManifest`; `compilePipelineManifest(pipeline: Pipeline): PipelineManifest`; `loadPipelineManifest(text: string): ManifestLoadResult`; `formatPipelineManifest(manifest: PipelineManifest): string`.

- [ ] Write focused tests proving `definePipeline` identity, normalized manifest shape/hash, deterministic newline-terminated JSON, and rejection of pipeline/IR/hash tampering.
- [ ] Run `pnpm --filter @recastflow/core exec vitest run test/manifest.test.ts` and verify failure because APIs do not exist.
- [ ] Implement the minimum authoring and manifest APIs. Validation must reject unknown manifest keys, invalid pipeline graphs, canonical IR mismatch, `irHash` mismatch, and `manifestHash` mismatch.
- [ ] Export pure authoring/types from both barrels; keep Node crypto-backed compilation/loading in the Node barrel through a Node-only module boundary.
- [ ] Run focused core tests, then `pnpm --filter @recastflow/core build` and the full core test set.
- [ ] Commit the task as `feat(core): add pipeline manifest contract`.

### Task 2: Project Source Compiler

**Files:**
- Create: `packages/compiler/package.json`
- Create: `packages/compiler/tsconfig.json`
- Create: `packages/compiler/vitest.config.ts`
- Create: `packages/compiler/src/index.ts`
- Create: `packages/compiler/src/sources.ts`
- Create: `packages/compiler/src/project.ts`
- Create: `packages/compiler/test/sources.test.ts`
- Create: `packages/compiler/test/project.test.ts`
- Modify: `pnpm-lock.yaml`

**Interfaces:**
- Consumes: Task 1 manifest APIs and existing `loadPipeline`.
- Produces: `PipelineSource`, `loadPipelineSource(source): Promise<SourceLoadResult>`, `discoverPipelineSources(projectRoot): Promise<PipelineSource[]>`, and `compileProjectPipelines(projectRoot): Promise<ProjectCompileResult>`.

- [ ] Write source tests for valid TypeScript default exports, legacy YAML, missing/invalid exports, thrown module errors, and TS/YAML semantic equality.
- [ ] Run the focused compiler tests and verify expected missing-module/API failures.
- [ ] Implement explicit source loading. Resolve dynamic imports by absolute file URL with a cache-busting query; convert all expected failures to diagnostics without stack output.
- [ ] Write project tests for stable discovery order, duplicate logical names, invalid mixed projects, and no output responsibility in the compile result.
- [ ] Run project tests red, then implement discovery for `pipelines/*.pipeline.ts` and `pipelines/*.cf.yaml` plus all-or-nothing project compilation.
- [ ] Run compiler tests and build, then the repository test suite.
- [ ] Commit the task as `feat(compiler): compile project pipeline sources`.

### Task 3: CLI Compile and Committed Output

**Files:**
- Create: `packages/cli/src/compile.ts`
- Create: `packages/cli/test/compile.test.ts`
- Create: `packages/cli/test/compile.e2e.test.ts`
- Create: `pipelines/example.pipeline.ts`
- Create: `pipelines/generated/feature-dev.manifest.json`
- Modify: `packages/cli/src/index.ts`
- Modify: `packages/cli/package.json`
- Modify: `docs/reference.md`
- Modify: `README.md`
- Modify: `pnpm-lock.yaml`

**Interfaces:**
- Consumes: `compileProjectPipelines` and `formatPipelineManifest`.
- Produces: `writeProjectManifests(projectRoot, result): WriteManifestResult` and CLI `recastflow compile [source] --cwd <dir> --check`.

- [ ] Write unit tests proving deterministic target paths, create/update/unchanged status, no rewrite for equal bytes, and preservation of unrelated files.
- [ ] Run focused tests red, then implement atomic per-file writes under `pipelines/generated` and check-mode drift reporting without writes.
- [ ] Write CLI E2E tests for project compilation, explicit TS/YAML source compilation, duplicate/invalid diagnostics with zero writes, and `--check` exit behavior.
- [ ] Run E2E tests red, then register the command and dependency with stdout/stderr and exit-code discipline.
- [ ] Add an equivalent TypeScript example and its generated manifest; document source/manifest authority and migration behavior.
- [ ] Run focused CLI tests, package builds, `pnpm lint`, `pnpm test`, and `git diff --check`.
- [ ] Commit the task as `feat(cli): compile pipeline manifests`.
