# Token Usage Implementation Plan

**Goal** Record model usage from activation onward and show saved totals by date, project, CLI, model, and session.

**Architecture** Save normalized usage events in the existing session JSONL. OpenCode emits one observation per completed step. Claude Code can send official OTLP request logs to a local endpoint. The global server aggregates the same events for Overview. Session detail reads its own events.

- [x] Exercise capture and replay with an OpenCode step fixture and a Claude OTLP request fixture. Prove retries and same-named sessions are counted correctly across project boundaries.
- [x] Add the usage event contract, both capture paths, and the global API. Validate inclusive UTC dates and report missing usage as no data.
- [x] Add the Overview panel, custom historical dates, session drill-down and session totals. Exercise the filters and links in the existing view tests.
- [x] Run workspace tests and lint. Document activation and the date and token-count conventions.
