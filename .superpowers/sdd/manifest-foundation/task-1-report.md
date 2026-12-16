# Task 1 Report: Core Authoring and Manifest Contract

## Status

DONE

## Red Evidence

Before adding production code, `packages/core/test/manifest.test.ts` was created against the required `authoring.js` and `manifest.js` APIs.

Command:

`pnpm --filter @recastflow/core exec vitest run test/manifest.test.ts`

Result: exit code 1. Vitest reported one failed suite and zero collected tests because `../src/authoring.js` did not exist:

`Error: Failed to load url ../src/authoring.js ... Does the file exist?`

This was the expected failure caused by the missing production feature.

The first post-implementation focused run collected 10 tests and produced 9 passes / 1 failure. The failing assertion expected a source-description mutation to produce an IR mismatch. Since descriptions are intentionally preserved in `pipeline` but excluded from normalized IR, the implementation correctly returned `invalid manifestHash`. The assertion was corrected to match the specified semantic boundary; production code was not changed for this test correction.

Independent review follow-up used two additional red/green cycles:

- Compiler validation red: after adding schema-invalid, graph-invalid, and validated-data storage tests, `pnpm --filter @recastflow/core exec vitest run test/manifest.test.ts` exited 1 with 3 failed / 10 passed. Schema-invalid and cyclic values did not throw, while omitted `edges` crashed in `compilePipelineIR` because compilation had bypassed schema defaults. After validating with `pipelineSchema`, checking `validateGraph`, and compiling/storing `parsed.data`, the focused suite exited 0 with 13/13 passed.
- Canonical loading red: after adding top-level and group-level defaulted-`edges` deletion tests, the same focused command exited 1 with 2 failed / 13 passed. Both mutated manifests incorrectly returned `{ ok: true }`. After comparing canonical JSON of the raw serialized pipeline with schema-parsed data before graph/IR/hash validation, the focused suite exited 0 with 15/15 passed.

## Implementation Summary

- Added browser-safe `definePipeline`, a typed identity helper that preserves object reference.
- Added the exact `recastflow.pipeline/v1` manifest contract with `manifestVersion`, `pipeline`, `ir`, and `manifestHash`.
- Reused `compilePipelineIR` and `canonicalJson` to normalize IR and calculate lowercase SHA-256 hashes.
- Added deterministic canonical-key pretty formatting with two-space indentation and exactly one final newline.
- Added non-throwing JSON manifest loading with strict top-level keys, pipeline schema validation, graph validation, exact recompiled IR comparison, `irHash` validation, and `manifestHash` validation.
- Made manifest compilation validate schema and graph input, throw concise programmer-facing errors, and compile/store only schema-validated data.
- Made loading reject non-canonical serialized pipeline representations when schema parsing would inject defaults, including top-level and group-level `edges`.
- Pinned deterministic formatted top-level key order without pinning unstable hash values.
- Exported authoring from both barrels while keeping the crypto-backed manifest module in the Node barrel only.
- Added focused coverage for identity, defaults and hashes, deterministic bytes, successful loading, unknown keys, pipeline and IR tampering, individual hash tampering, malformed JSON, and graph-invalid pipelines.

## Exact Files

- `docs/superpowers/plans/2026-12-16-manifest-foundation.md` (required ignored plan document)
- `docs/superpowers/specs/2026-12-16-product-redesign-design.md` (required ignored spec document)
- `packages/core/src/authoring.ts`
- `packages/core/src/manifest.ts`
- `packages/core/src/index.ts`
- `packages/core/src/browser.ts`
- `packages/core/test/manifest.test.ts`
- `.superpowers/sdd/manifest-foundation/task-1-report.md` (this report, written after the implementation commit so it can record the hash)

## Verification

- `pnpm --filter @recastflow/core exec vitest run test/manifest.test.ts`
  Result after review fixes: exit code 0; 1 test file passed; 15 tests passed.
- `pnpm --filter @recastflow/core build`
  Result: exit code 0; `tsc` completed without diagnostics.
- `pnpm --filter @recastflow/core test`
  Result after review fixes: exit code 0; 12 test files passed; 148 tests passed.
- `git diff --check`
  Result: exit code 0; no whitespace errors. Git printed only existing LF-to-CRLF conversion warnings for the two modified barrel files.
- `git diff --cached --check`
  Result before commit: exit code 0; no whitespace errors.

## Commit

Implementation commit: `3aec863410115d188287fdbe7d17cd39cd926f05`

Commit message: `feat(core): add pipeline manifest contract`

Review fix commit: `e7fe2b5e43ac0602016002c0f18fbe8f913a73ba`

Commit message: `fix(core): enforce canonical manifest validation`

## Self-Review

- Confirmed the manifest has exactly the four required top-level keys and hashes only the required semantic body.
- Confirmed source declarations remain preserved while IR is independently normalized.
- Confirmed loader validation recompiles rather than trusting serialized IR or either serialized hash.
- Confirmed compiler validation precedes IR compilation and the manifest stores schema-parsed data rather than the unchecked caller object.
- Confirmed serialized pipeline defaults cannot be removed while retaining hashes, at both pipeline and group scope.
- Confirmed formatting starts from canonicalized data, so object key ordering is deterministic and independent of insertion order or platform.
- Confirmed `browser.ts` exports only `authoring.ts`; the authoring module's schema import is type-only and therefore cannot pull `node:crypto` into browser output.
- Confirmed no files outside Task 1 scope were staged in the implementation commit except the explicitly required ignored spec and plan documents.

## Concerns

- None. The line-ending-only `packages/core/test/__snapshots__/ir.test.ts.snap` worktree change was explicitly restored and is clean.
- This report update is committed separately from the code fix so it can contain the code commit hash.
