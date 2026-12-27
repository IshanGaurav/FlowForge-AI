# @flowforge/engine

**Status:** Phases 3–8 implemented — pure DAG orchestration, graph validation, state machines, canonical digests, and exact-action approval domain rules.

## Implemented Responsibilities

- Kahn topological DAG validation (cycle rejection, reachability, port checks, `humanApproval` target-action binding validation)
- Deterministic run/node/edge/approval state machines (including `WAITING_APPROVAL` pause/resume and `skip_target` join resolution)
- Conditional routing, fan-out/join resolution, skipped branches, cooperative cancellation, and retry backoff
- Canonical JSON serialization, SHA-256 workflow/proposal digests, secret blocking, and frozen action normalization
- Safe data-path evaluation (no `eval()` / prototype traversal) and bounded UTC cron utilities

Must never be imported by `apps/web`.
