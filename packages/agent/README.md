# @flowforge/agent

**Status:** Phase 2 contract foundation only — bounded AI agent runtime, LLM provider adapters, and MCP integration are **not yet implemented**.

## Planned Responsibilities

- Provider adapters (`gemini`, `groq`, `ollama`, explicitly labeled `mock`)
- Bounded step loop with persisted tool calls and quota reservations
- Server-side tool allowlist enforcement and MCP read-only adapter
- Strict zero-cost policy (no paid API keys or paid fallback)

Must never be imported by `apps/web`.
