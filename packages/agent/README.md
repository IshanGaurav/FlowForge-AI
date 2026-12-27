# `@flowforge/agent`

Phase 7 implementation of FlowForge AI's bounded agentic AI runtime, multi-provider LLM abstraction, genuine Model Context Protocol (MCP) server/client, atomic PostgreSQL quota manager, prompt-injection defenses, and offline evaluation harness.

## Key Modules

- `src/types.ts` — normalized LLM request/response/tool/usage/error contracts.
- `src/capabilities.ts` — provider/model capability table and token estimation bounds.
- `src/providers/` — `mock` (deterministic, `isMock: true`), `gemini` (SSRF-pinned HTTPS, `x-goog-api-key`), `groq` (SSRF-pinned HTTPS), `ollama` (optional loopback-only), and `provider-registry` (no silent fallback to mock).
- `src/mcp/` — real `@modelcontextprotocol/sdk@1.32.3` `flowforge-ops` stdio server (4 read-only tools: `search_issues`, `get_issue`, `list_pull_requests`, `get_check_status`) and policy-enforcing client.
- `src/security/prompt-defense.ts` — `<untrusted_data>` boundary wrapping, secret/CoT redaction, write-tool refusal (`LIVE_WRITE_APPROVAL_REQUIRED`), and label safety validator.
- `src/quota/atomic-quota-manager.ts` — canonical advisory-locked (`global -> workspace`) PostgreSQL reservation ledger (`RESERVED`, `SETTLED`, `SETTLED_UNKNOWN`, `RELEASED`).
- `src/runtime/durable-agent-runner.ts` — crash-resumable bounded execution loop (`maxSteps` 1–10) with fenced checkpoints and zero DB locks held during model/MCP I/O.
- `src/eval/` — versioned 30-case synthetic dataset (`dataset-v1.json`), quantitative evaluator (`evaluator.ts`), and CLI (`pnpm eval:agent`).

## Zero-Cost Policy

Hosted providers (`gemini`, `groq`) and local `ollama` are **disabled by default** (`AI_HOSTED_PROVIDERS_ENABLED=false`, `OLLAMA_ENABLED=false`). Offline evaluations and CI run exclusively against the deterministic `mock` provider and report `LIVE MODEL QUALITY: NOT VERIFIED`.
