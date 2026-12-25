# @flowforge/engine

**Status:** Phase 2 contract foundation only — runtime DAG orchestration is **not yet implemented** (planned for Phase 3+).

## Planned Responsibilities

- Kahn topological DAG validation (cycle rejection, reachability, port checks)
- Deterministic run/node/edge state transitions
- Conditional routing, fan-out/join resolution, skipped branches
- Transactional outbox coordination and fencing contracts

Must never be imported by `apps/web`.
