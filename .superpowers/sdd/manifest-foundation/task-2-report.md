# Task 2 Report: Project Source Compiler

## Status

DONE

## Red Evidence

The package metadata and complete source/project tests were created before production files.

Initial command:

`pnpm --filter @recastflow/compiler exec vitest run test/sources.test.ts`

Result: exit code 1. This first run was an environment/setup failure because the new workspace package had not yet been linked; Vitest could not resolve `@recastflow/core`. I ran `pnpm install --no-frozen-lockfile` to create the workspace link and update the lockfile, without adding production code.

Valid feature RED command:

`pnpm --filter @recastflow/compiler exec vitest run test/sources.test.ts`

Result: exit code 1. Vitest reported one failed suite and zero collected tests because `../src/index.js` did not exist:

`Error: Failed to load url ../src/index.js ... Does the file exist?`

This was the expected failure caused by the missing compiler implementation. Production code was then added.

Self-review added a TypeScript warning-parity regression test before changing production code:

`pnpm --filter @recastflow/compiler exec vitest run test/sources.test.ts -t "preserves graph warnings from TypeScript sources"`

Result: exit code 1; 1 failed and 12 skipped. The assertion received `[]` instead of `['ORPHAN_NODE']`. After deriving TypeScript warnings from `validateGraph`, the complete source suite passed 13/13.

### Review Fix Red/Green Evidence

- Plain Node portability RED: after adding `test/node-compat.test.ts`, `pnpm --filter @recastflow/compiler build` followed by `pnpm --filter @recastflow/compiler exec vitest run test/node-compat.test.ts` exited 1. The built loader returned `LOAD_FAILED` with `Unknown file extension ".ts"` for a fixture containing a type annotation and `satisfies`, while native type stripping was explicitly disabled. After adding production `tsx` and loading through `tsx/esm/api` `tsImport`, the current-Node test passed 1/1. The loader also normalizes tsx's Node-version-dependent CommonJS default wrapper while retaining the cache-busting URL.
- Exact Node 22.16 interop RED: the first `npx -y node@22.16.0 ../../node_modules/vitest/vitest.mjs run test/node-compat.test.ts` run exited 1 after TypeScript execution succeeded but Node 22 exposed the CommonJS export as a one-key nested default namespace. After normalizing that documented module-format interop shape, the exact command passed 1/1 under `Node.js v22.16.0`.
- Discovery error RED: `pnpm --filter @recastflow/compiler exec vitest run test/project.test.ts -t "returns READ_FAILED when the pipelines directory cannot be read"` exited 1 because `ENOTDIR` rejected the promise. After project-level conversion, it passed 1/1 and returns `READ_FAILED` with the absolute `pipelines` directory as source; missing-directory `ENOENT` remains empty success.
- Hostile export RED: `pnpm --filter @recastflow/compiler exec vitest run test/sources.test.ts -t "returns INVALID_PIPELINE when export property access throws"` exited 1 because Zod property access rejected the loader promise. After enclosing all export validation in diagnostic conversion, it passed 1/1. A project test also passed with the hostile export aggregated beside an independent invalid YAML diagnostic.
- Portable ordering RED: focused source and project ordering tests both exited 1 under `localeCompare`, ordering punctuation/case differently from code units. After replacing locale-sensitive comparisons with normalized string `<`/`>` comparisons, both focused tests passed 1/1.
- Warning aggregation coverage: `pnpm --filter @recastflow/compiler exec vitest run test/project.test.ts -t "aggregates warnings in source order"` passed 1/1, proving YAML then TypeScript warnings follow sorted source order.
- Full-suite harness correction: the first review `pnpm test` run had 974 passes and one compatibility-test failure because the child test resolved `dist/index.js` from root `process.cwd()`. The test now resolves the built compiler relative to `import.meta.url`; the final full suite passed 975/975.

### Review Fix Round 2 Red/Green Evidence

- Ordinary ESM RED: after adding an explicit temp `package.json` with `{ "type": "module" }` and a `.pipeline.ts` containing only one typed `export default`, `pnpm --filter @recastflow/compiler build` followed by `pnpm --filter @recastflow/compiler exec vitest run test/node-compat.test.ts` exited 1. The valid ESM source returned `INVALID_EXPORT` because the loader treated every one-key namespace as a CommonJS wrapper.
- Hostile ESM RED: the same run exited 1 for a default-exported proxy whose `getOwnPropertyDescriptor` throws. The built plain-Node child terminated with `Error: esm descriptor exploded`, proving namespace/default inspection was outside diagnostic containment.
- Round 2 GREEN: export normalization now uses precise loader markers: Node's `module.exports` namespace marker or tsx's nested `__esModule` marker. A normal one-default ESM namespace uses its direct default. All namespace/default inspection and validation is inside the post-import `INVALID_PIPELINE` catch, while missing/primitive exports still return `INVALID_EXPORT` and import/transform failures remain `LOAD_FAILED`.
- `pnpm --filter @recastflow/compiler exec vitest run test/node-compat.test.ts` then passed 3/3: plain TypeScript in a CommonJS-default project, single-default ESM in an explicit module package, and hostile ESM inspection containment.

## Implementation

- Added publishable Node-only ESM package `@recastflow/compiler` at version `1.1.0`, Node `>=22.16.0`, with the standard build/test/prepack metadata and `@recastflow/core: workspace:*` dependency.
- Added exact non-recursive discovery of `pipelines/*.pipeline.ts` and `pipelines/*.cf.yaml`, sorted by normalized project-relative paths.
- Added explicit TypeScript loading through absolute file URLs with a unique cache-busting query on every load.
- Added default-export shape checks and concise `INVALID_EXPORT`, `INVALID_PIPELINE`, and `LOAD_FAILED` diagnostics without stack text.
- Added YAML reads through `loadPipeline`, preserving validation warnings and mapping read/validation failures to discriminated diagnostics.
- Compiled both TypeScript and YAML definitions through `compilePipelineManifest`, giving equivalent sources deeply equal manifests and byte-identical formatted output.
- Added project compilation that loads all sources, aggregates independent diagnostics in source order, reports every duplicate-name participant, and suppresses successful payloads whenever diagnostics exist.
- Added successful empty-project behavior and no filesystem writes.
- Added portable TypeScript execution through the scoped `tsx/esm/api` `tsImport` API, including real type syntax under Node 22.16 without process loader flags or native stripping.
- Converted project discovery read failures into `READ_FAILED` results while retaining absent-directory empty success.
- Contained hostile export property access as `INVALID_PIPELINE` and preserved project-wide diagnostic aggregation.
- Replaced locale-sensitive ordering with normalized code-unit ordering for sources and diagnostics.
- Normalized ordinary ESM and tsx CommonJS namespaces without export-count heuristics, and contained every post-import inspection failure as a diagnostic.

## Exact Files

- `packages/compiler/package.json`
- `packages/compiler/tsconfig.json`
- `packages/compiler/vitest.config.ts`
- `packages/compiler/src/index.ts`
- `packages/compiler/src/sources.ts`
- `packages/compiler/src/project.ts`
- `packages/compiler/test/sources.test.ts`
- `packages/compiler/test/project.test.ts`
- `packages/compiler/test/node-compat.test.ts`
- `pnpm-lock.yaml`
- `.superpowers/sdd/manifest-foundation/task-2-report.md` (this report, written after the required implementation commit so it can record the hash)

## Verification

- `pnpm install --frozen-lockfile`
  Result: exit code 0; lockfile up to date across all 7 workspace projects.
- `pnpm --filter @recastflow/compiler exec vitest run test/sources.test.ts`
  Result: exit code 0; 1 test file passed; 13 tests passed.
- `pnpm --filter @recastflow/compiler exec vitest run test/project.test.ts`
  Result: exit code 0; 1 test file passed; 4 tests passed.
- `pnpm --filter @recastflow/compiler build`
  Result: exit code 0; `tsc` completed without diagnostics.
- `pnpm --filter @recastflow/compiler test`
  Result: exit code 0; 2 test files passed; 17 tests passed.
- `pnpm test`
  Result: exit code 0; build completed and 75 test files passed with 968 tests passed.
- Full-suite line-ending effects restored:
  `packages/adapters/test/__snapshots__/claude-code.test.ts.snap`, `packages/adapters/test/__snapshots__/opencode.test.ts.snap`, and `packages/core/test/__snapshots__/ir.test.ts.snap` were line-ending-only changes and were restored before commit.
- `git diff --check`
  Result: exit code 0; no whitespace errors. Git printed only LF-to-CRLF conversion warnings.
- `git diff --cached --check`
  Result before commit: exit code 0; no whitespace errors.
- Review fix `pnpm --filter @recastflow/compiler test`
  Result: exit code 0; 3 test files passed; 24 tests passed.
- Review fix plain built-package check on current Node:
  `pnpm --filter @recastflow/compiler exec vitest run test/node-compat.test.ts`
  Result: exit code 0; 1 test passed with `--no-experimental-strip-types` in the child Node process.
- Review fix exact Node 22.16 check:
  `npx -y node@22.16.0 ../../node_modules/vitest/vitest.mjs run test/node-compat.test.ts`
  Result: exit code 0; 1 test file passed; 1 test passed; child output identified `Node.js v22.16.0` during the prior RED and the final run completed without diagnostics.
- Review fix `pnpm test`
  Result: exit code 0; build completed and 76 test files passed with 975 tests passed.
- Review fix snapshot cleanup restored the same three known line-ending-only snapshot changes before commit.
- Review fix round 2 `pnpm --filter @recastflow/compiler test`
  Result: exit code 0; 3 test files passed; 26 tests passed.
- Review fix round 2 exact Node 22.16 check:
  `npx -y node@22.16.0 ../../node_modules/vitest/vitest.mjs run test/node-compat.test.ts`
  Result: exit code 0; 1 test file passed; all 3 plain-Node compatibility tests passed.
- Review fix round 2 `pnpm test`
  Result: exit code 0; build completed and 76 test files passed with 977 tests passed.
- Review fix round 2 snapshot cleanup restored the same three known line-ending-only snapshot changes before commit.

## Commit

Implementation commit: `a777f5749004517ac79297665b261a6c8940458a`

Commit message: `feat(compiler): compile project pipeline sources`

Review fix commit: `a8fbe74e72ed96cb9b3ba015b65222dbe66359b1`

Commit message: `fix(compiler): load TypeScript sources portably`

Review fix round 2 commit: `41955dacdb33b2e21dc2ab541a0266d152e87423`

Commit message: `fix(compiler): normalize ESM pipeline exports`

The implementation commit contains only the eight required compiler production/test/package files and `pnpm-lock.yaml`.

## Self-Review

- Confirmed TypeScript is imported only from explicit loader/project calls; discovery performs directory inspection only.
- Confirmed source discovery accepts only exact suffixes, ignores nested files, and normalizes separators before sorting.
- Confirmed each import URL is absolute and uniquely cache-busted, including repeated loads within the same filesystem timestamp tick.
- Confirmed import/read failures expose the source path and error message but never use `Error.stack`.
- Confirmed object exports are separated from missing/primitive exports: missing or primitive values are `INVALID_EXPORT`, while schema/graph failures are `INVALID_PIPELINE`.
- Confirmed YAML and TypeScript both compile through the authoritative core manifest contract and preserve graph warnings.
- Confirmed project compilation awaits every load before deciding failure and sorts aggregate diagnostics by source path.
- Confirmed duplicate logical names generate one diagnostic for every colliding successful source and successful pipelines are omitted from failures.
- Confirmed the package performs no writes; filesystem writes exist only in temporary test fixtures.
- Confirmed no unrelated files were committed and the worktree was clean immediately after the implementation commit.
- Confirmed the built package executes `.pipeline.ts` with type annotations and `satisfies` under exact Node 22.16 without caller flags and without native type stripping.
- Confirmed tsx's fresh namespace behavior plus the unique URL query preserves repeated explicit-load cache busting.
- Confirmed discovery IO errors, hostile exports, and ordinary source failures all return discriminated diagnostics rather than rejecting project compilation.
- Confirmed source, diagnostic, and warning order is independent of host locale.
- Confirmed a one-key ordinary ESM namespace is not confused with a CommonJS bridge, on current Node and exact Node 22.16.
- Confirmed hostile namespace/default descriptor access resolves to `INVALID_PIPELINE` rather than rejecting `loadPipelineSource`.

## Concerns

- None blocking. The final round-2 full suite emits existing Vue Flow container-size stderr warnings and a Vite chunk-size warning, but all 977 tests and the build passed.
