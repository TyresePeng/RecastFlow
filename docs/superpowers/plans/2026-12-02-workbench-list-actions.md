# Workbench List Actions Implementation Plan

> **For agentic workers:** Use executing-plans to implement this plan task-by-task.

**Goal:** Improve three workbench lists and add selected-skill deployment.

**Architecture:** Reuse `AppModal`, page the filtered session snapshot, and extend `POST /api/skills/deploy` with an optional skill whitelist.

**Tech Stack:** Vue 3, Fastify, Vitest, Playwright.

**Spec:** [Workbench list actions](../specs/2026-12-02-workbench-list-actions-design.md).

## Global Constraints

Preserve theme, existing deployment modes, session deep links, and realtime updates.

## Review Focus

- Reject an empty whitelist and validate every selected skill before starting deployment.
- Preserve cross-page skill selection and avoid cleanup of unselected artifacts.
- Clamp a session page when its live snapshot shrinks and reset it when filters change.
- Keep new/create/import dialogs dismissible by keyboard when idle; lock async submissions.

## Tasks

- [ ] Update `AppModal.vue`, `PipelineList.vue`, and workbench E2E to support responsive template cards and footer actions.
- [ ] Test and implement filtered session pagination in `Sessions.test.ts` and `Sessions.vue` (20/50/100 rows).
- [ ] Test and implement modal skill operations and cross-page selection in `Skills.test.ts` and `Skills.vue`.
- [ ] Test selected-skill deployment against an isolated deploy root; add optional `skills` to `deploySkills(targets?, skills?)` and both server routes. Use `only` in the planner, bypass cleanup if supplied, and retain full deployment if omitted.
- [ ] Run build, Vitest, lint, Playwright, and `git diff --check`.
