# ADR-012: Multi-Provider LLM Abstraction & Zero-Cost Policy

- **Status:** Accepted (Phase 7)
- **Date:** 2026-12-27

## Context

FlowForge AI requires a production-oriented multi-provider LLM abstraction supporting four distinct providers (`gemini`, `groq`, `ollama`, and deterministic `mock`) while honoring a strict **INR 0** budget, zero mandatory billing accounts, zero personal API keys in CI, and transparent reporting of mock vs real model outputs.

Consumer AI subscriptions (such as Google AI Pro / Gemini Advanced) do **not** grant Gemini API credits. Furthermore, Google Gemini Free Tier inputs/outputs may be used for model improvement outside EEA/UK/CH.

## Decision

1. **Normalized Typed Contracts (`packages/agent/src/types.ts`):** Define `LlmProvider`, `ModelRequest`, `ModelResponse`, `ModelMessage`, `ModelCapabilities`, `ToolCall`, `ToolResult`, `ModelUsage`, and categorized `ProviderError`.
2. **Four Distinct Adapters:**
   - `MockLlmProvider` (`isMock: true`): deterministic offline provider for CI, tests, and local demos; visibly labeled `MOCK` in database rows, events, API responses, UI, and evaluation reports.
   - `GeminiLlmProvider` (fixed host `generativelanguage.googleapis.com`): routed via Phase 6 `executeSsrfProtectedRequest` (DNS-pinned, TLS-verified, no redirects, bounded response size). API key sent in `x-goog-api-key` header only (never URL query params).
   - `GroqLlmProvider` (fixed host `api.groq.com`): OpenAI-compatible REST adapter via `executeSsrfProtectedRequest` with `Authorization: Bearer` header.
   - `OllamaLlmProvider`: optional local loopback endpoint (`http://127.0.0.1` or `http://localhost` only) with a separate trust policy distinct from general HTTP connectors. Never downloads model weights automatically.
3. **Fail-Closed Zero-Cost Defaults:**
   - `AI_HOSTED_PROVIDERS_ENABLED=false` and `OLLAMA_ENABLED=false` by default in `.env.example`, API, worker, and CI.
   - Both server policy AND explicit workspace OWNER opt-in (`allowHostedProviders` / `allowLocalOllama`) are required before invoking external or local providers.
4. **No Silent Fallback to Mock:** `ProviderRegistry.assertFallbackAllowed` strictly rejects falling back from any real provider (`gemini`, `groq`, `ollama`) to `mock`. Explicit fallbacks are permitted only between approved real providers.

## Architecture

```mermaid
flowchart LR
  Runner["DurableAgentRunner"] --> Registry["ProviderRegistry<br/>(capability & fallback policy)"]
  Registry --> Mock["MockLlmProvider<br/>(isMock=true, INR 0)"]
  Registry --> Gemini["GeminiLlmProvider<br/>(SSRF-pinned HTTPS)"]
  Registry --> Groq["GroqLlmProvider<br/>(SSRF-pinned HTTPS)"]
  Registry --> Ollama["OllamaLlmProvider<br/>(loopback-only HTTP)"]
  Gemini --> Vault["CredentialCipher<br/>(JIT workspace decrypt)"]
  Groq --> Vault
```

## Consequences

- CI and local development run reliably at INR 0 with zero external dependencies or API keys.
- Real free-tier providers can be opted in without architectural changes once a workspace owner supplies an encrypted credential and enables the server/workspace gates.
- Evaluation and execution UI clearly distinguish deterministic `mock` outputs from real LLM quality (`LIVE MODEL QUALITY: NOT VERIFIED` unless actually run against a real model).
