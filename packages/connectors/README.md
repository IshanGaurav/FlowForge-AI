# @flowforge/connectors

**Status:** Phases 6–8 implemented — encrypted credential vault, SSRF-pinned HTTP transport, fixture-safe GitHub/Slack/HTTP connectors, and exact-action approval boundary enforcement.

## Implemented Responsibilities

- `CredentialCipher` AES-256-GCM vault with versioned keyring and AAD tenant/record/type binding
- Centralized SSRF defense (`ipaddr.js`, DNS pinning, TLS verification, disabled redirects, no proxy inheritance)
- GitHub (`githubRead`, `githubAction`), Slack (`slackNotify`), and HTTP (`httpRequest`) connectors with deterministic fixture providers
- Defense-in-depth live-write gate (`CONNECTOR_LIVE_WRITES_ENABLED=false` default + mandatory `approvedProposal` frozen payload)
- External effect reconciliation lookup contracts and cluster-wide Valkey quota limiter

Must never be imported by `apps/web`.
