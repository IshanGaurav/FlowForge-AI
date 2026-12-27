# ADR-014: MCP Trust Boundaries, Prompt-Injection Defense & Read-Only Tool Policy

- **Status:** Accepted (Phase 7)
- **Date:** 2026-12-27

## Context

Autonomous agent loops process untrusted external data (GitHub issues, pull requests, run inputs, and tool responses) that may contain prompt-injection attempts trying to hijack instructions, exfiltrate secrets, call unauthorized tools, or trigger external writes before Phase 8 human-approval workflows exist.

## Decision

1. **Genuine Model Context Protocol Integration (`@modelcontextprotocol/sdk@1.32.3`):**
   - `flowforge-ops` MCP server (`packages/agent/src/mcp/mcp-ops-server.ts`) communicates over real JSON-RPC stdio transport (`StdioServerTransport` / `StdioClientTransport`).
   - Registers strictly **4 read-only fixture-backed tools**: `search_issues`, `get_issue`, `list_pull_requests`, `get_check_status`.
   - Zero write, shell, HTTP proxy, or filesystem tools are registered.
2. **Code-Level Authorization (Never Prompt-Only):**
   - Trusted server registry allows only `'flowforge-ops'` resolved to the packaged entry script — never user- or model-supplied commands, args, or URLs.
   - Effective tool allowlist = `SERVER_ALLOWLIST ∩ workspacePolicy.allowedMcpTools ∩ nodeConfig.allowedTools`.
   - Every tool argument is validated strictly with Zod before `callTool`.
   - Tool output is bounded to `16 KiB` and redacted before persistence or model insertion.
   - Write-like tool names are rejected with `LIVE_WRITE_APPROVAL_REQUIRED` (preserving Phase 6's write gate).
3. **Prompt-Injection Isolation & Output Safety:**
   - System policy, workflow instructions, and untrusted external data are explicitly separated; untrusted payloads are wrapped in escaped `<untrusted_data source="...">...</untrusted_data>` envelopes.
   - Secret patterns (`AIza...`, `gsk_...`, `ghp_...`, `xox...`, `sk-...`, `Bearer ...`, private keys) and `<think>...</think>` blocks are redacted before persistence/exposure.
   - Structured `issue_triage` outputs enforce `requiresHumanApproval: true` and block privileged/destructive labels (`auto-merge`, `bypass-review`, `admin`, `approved`, `force-push`, `skip-ci`, `production-deploy`).

## Trust Boundaries

```mermaid
flowchart TB
  subgraph Trusted["Trusted Runtime Boundary"]
    Policy["Workspace AI Policy<br/>(OWNER-controlled)"]
    Runner["DurableAgentRunner<br/>(Zod + label + write guards)"]
    MCPClient["FlowForgeMcpClient<br/>(allowlist intersection + 16 KiB cap)"]
  end
  subgraph Untrusted["Untrusted Data Boundary"]
    Input["Run Input / Issue / PR text"]
    LLM["Model Output / Tool Calls"]
    ToolOut["Tool Observations"]
  end
  subgraph LocalServer["Fixed Local MCP Server (stdio)"]
    Ops["flowforge-ops<br/>(4 read-only tools only)"]
  end

  Input -->|"escaped &lt;untrusted_data&gt;"| Runner
  Policy --> Runner
  Policy --> MCPClient
  Runner --> LLM
  LLM -->|"validated against allowlist + Zod"| MCPClient
  MCPClient <-->|"JSON-RPC stdio"| Ops
  Ops -->|"bounded &amp; redacted"| ToolOut
  ToolOut -->|"escaped &lt;untrusted_data&gt;"| Runner
```

## Consequences

- Even if a compromised or adversarial model emits unauthorized tool calls, write requests, or forbidden labels, runtime enforcement blocks execution deterministically.
- Subprocess transports are always closed in `finally` blocks to prevent orphaned child processes.
