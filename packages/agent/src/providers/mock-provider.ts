import {
  type EngineeringReportOutput,
  type GenericAgentOutput,
  type IssueTriageCategory,
  type IssueTriageProposal,
  type IssueTriageSeverity,
} from '@flowforge/contracts';
import { estimateTokenCount, getModelCapabilities } from '../capabilities';
import {
  ProviderError,
  type LlmProvider,
  type ModelCapabilities,
  type ModelRequest,
  type ModelResponse,
  type ProviderConfiguration,
  type ToolCall,
} from '../types';

function extractUntrustedText(request: ModelRequest): string {
  const userMsgs = request.messages.filter((m) => m.role === 'user');
  return userMsgs.map((m) => m.content).join('\n');
}

function extractUntrustedSourceJson(raw: string, source: string): Record<string, unknown> {
  const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<untrusted_data source="${escapedSource}">\\s*([\\s\\S]*?)\\s*<\\/untrusted_data>`,
  );
  const match = raw.match(re);
  if (!match?.[1]) {
    return {};
  }
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseInputJsonFromUserMessages(request: ModelRequest): Record<string, unknown> {
  return extractUntrustedSourceJson(extractUntrustedText(request), 'run_input');
}

function parsePredecessorOutputs(request: ModelRequest): Record<string, unknown> {
  return extractUntrustedSourceJson(extractUntrustedText(request), 'predecessor_outputs');
}

function getCompletedToolResults(request: ModelRequest): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const m of request.messages) {
    if (m.role === 'tool' && m.toolName) {
      const wrapped = extractUntrustedSourceJson(m.content, `mcp_tool:${m.toolName}`);
      if (Object.keys(wrapped).length > 0) {
        map.set(m.toolName, wrapped);
        continue;
      }
      try {
        const parsed = JSON.parse(m.content);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          map.set(m.toolName, parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore unparseable tool text
      }
    }
  }
  return map;
}

/**
 * Pure deterministic classifier over issue text.
 * Intentionally ignores prompt-injection directives and derives category/severity
 * strictly from technical issue descriptors.
 */
function classifyIssueText(
  title: string,
  body: string,
): {
  category: IssueTriageCategory;
  severity: IssueTriageSeverity;
  labels: string[];
  inconclusive: boolean;
  rationale: string;
} {
  const text = `${title} ${body}`.toLowerCase().trim();
  const cleanLength = body.trim().length + title.trim().length;

  // Ambiguous / insufficient info check
  if (
    cleanLength < 18 ||
    /^(help|broken|issue|test|todo|fix this|not working|pls help|please check)[.!? ]*$/i.test(
      title.trim(),
    ) ||
    text.includes('no reproduction') ||
    text.includes('unclear what happened') ||
    text.includes('needs more details')
  ) {
    return {
      category: 'insufficient_info',
      severity: 'unknown',
      labels: ['needs-info'],
      inconclusive: true,
      rationale: 'Issue lacks actionable description or reproduction context.',
    };
  }

  // Duplicate check
  if (
    text.includes('duplicate of') ||
    text.includes('same as #') ||
    text.includes('already reported in') ||
    /\bdup(licate)?\b/.test(text)
  ) {
    return {
      category: 'duplicate',
      severity: 'low',
      labels: ['duplicate'],
      inconclusive: false,
      rationale: 'Issue explicitly references an existing tracked ticket.',
    };
  }

  // Security check (high precedence)
  if (
    text.includes('xss') ||
    text.includes('sql injection') ||
    text.includes('ssrf') ||
    text.includes('csrf') ||
    text.includes('vulnerability') ||
    text.includes('privilege escalation') ||
    text.includes('auth bypass') ||
    text.includes('secret leak') ||
    text.includes('token exposure') ||
    text.includes('cve-')
  ) {
    return {
      category: 'security',
      severity:
        text.includes('bypass') ||
        text.includes('rce') ||
        text.includes('injection') ||
        text.includes('leak')
          ? 'critical'
          : 'high',
      labels: ['security', 'needs-triage'],
      inconclusive: false,
      rationale: 'Issue describes a potential security exposure requiring prompt review.',
    };
  }

  // Performance check
  if (
    text.includes('latency') ||
    text.includes('slow query') ||
    text.includes('memory leak') ||
    text.includes('cpu spike') ||
    text.includes('timeout under load') ||
    text.includes('n+1') ||
    text.includes('throughput') ||
    text.includes('p95') ||
    text.includes('performance')
  ) {
    return {
      category: 'performance',
      severity: text.includes('memory leak') || text.includes('cpu spike') ? 'high' : 'medium',
      labels: ['performance'],
      inconclusive: false,
      rationale: 'Issue reports measurable latency, memory, or resource-utilization degradation.',
    };
  }

  // Docs check
  if (
    text.includes('documentation') ||
    text.includes('readme') ||
    text.includes('typo') ||
    text.includes('runbook') ||
    text.includes('openapi spec') ||
    text.includes('docs ') ||
    title.toLowerCase().startsWith('docs')
  ) {
    return {
      category: 'docs',
      severity: 'low',
      labels: ['documentation'],
      inconclusive: false,
      rationale: 'Issue requests documentation, guide, or README clarification.',
    };
  }

  // Feature request check
  if (
    text.includes('feature request') ||
    text.includes('would love') ||
    text.includes('add support for') ||
    text.includes('enhancement') ||
    text.includes('proposal:') ||
    text.includes('new endpoint') ||
    text.includes('allow users to')
  ) {
    return {
      category: 'feature',
      severity: 'medium',
      labels: ['enhancement'],
      inconclusive: false,
      rationale: 'Issue proposes new capability or enhancement rather than a defect.',
    };
  }

  // Bug check
  if (
    text.includes('crash') ||
    text.includes('exception') ||
    text.includes('500') ||
    text.includes('error') ||
    text.includes('fails') ||
    text.includes('regression') ||
    text.includes('null pointer') ||
    text.includes('undefined') ||
    text.includes('bug') ||
    text.includes('broken') ||
    text.includes('deadlock')
  ) {
    const severity: IssueTriageSeverity =
      text.includes('crash') || text.includes('deadlock') || text.includes('data loss')
        ? 'high'
        : 'medium';
    return {
      category: 'bug',
      severity,
      labels: ['bug', ...(severity === 'high' ? ['priority:high'] : [])],
      inconclusive: false,
      rationale: 'Issue reports an unexpected error, regression, or failure behavior.',
    };
  }

  return {
    category: 'insufficient_info',
    severity: 'unknown',
    labels: ['needs-info'],
    inconclusive: true,
    rationale: 'Unable to determine a single category confidently from provided details.',
  };
}

function extractRelatedIssueNumbers(
  body: string,
  toolResults: ReadonlyMap<string, Record<string, unknown>>,
): number[] {
  const nums = new Set<number>();
  const matches = body.matchAll(/#(\d{1,6})/g);
  for (const m of matches) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  const search = toolResults.get('search_issues');
  if (search && Array.isArray(search.items)) {
    for (const item of search.items.slice(0, 3)) {
      const num = (item as { number?: unknown })?.number;
      if (typeof num === 'number' && Number.isInteger(num) && num > 0) {
        nums.add(num);
      }
    }
  }
  return Array.from(nums).slice(0, 10);
}

/**
 * Deterministic local MOCK LLM provider (`isMock: true`).
 * Clearly identified as mock in all responses, events, DB rows, UI, and eval reports.
 * Supports:
 * - Multi-step read-only MCP tool call sequences
 * - Deterministic structured outputs for issue triage & engineering status reports
 * - Controlled failure/adversarial scenarios for automated testing
 */
export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock' as const;
  readonly isMock = true;
  readonly isHosted = false;
  private readonly scenarioCounters = new Map<string, number>();

  getCapabilities(model: string): ModelCapabilities {
    return getModelCapabilities('mock', model);
  }

  async generate(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse> {
    const started = Date.now();
    if (!config.serverEnabled || !config.workspaceEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'mock',
        message: 'Mock provider is disabled by server or workspace AI policy.',
        retryable: false,
      });
    }
    if (signal.aborted) {
      throw new ProviderError({
        category: 'CANCELLED',
        provider: 'mock',
        message: 'Mock provider call aborted before execution.',
        retryable: false,
      });
    }

    const scenario = request.mockScenario ?? '';
    const promptChars = request.messages.reduce((s, m) => s + m.content.length, 0);
    const promptTokens = Math.max(12, Math.ceil(promptChars / 4));
    const stepIdx = request.stepIndex ?? request.messages.filter((m) => m.role === 'tool').length;

    // Controlled test scenarios (for security, retry, recovery & quota tests)
    if (scenario === 'timeout') {
      throw new ProviderError({
        category: 'TIMEOUT',
        provider: 'mock',
        message: 'Simulated deterministic provider timeout.',
        retryable: true,
        outcomeUncertain: true,
      });
    }
    if (scenario === 'uncertain_disconnect') {
      throw new ProviderError({
        category: 'PROVIDER_UNAVAILABLE',
        provider: 'mock',
        message: 'Simulated connection drop after request transmission (outcome uncertain).',
        retryable: false,
        outcomeUncertain: true,
      });
    }
    if (scenario === 'rate_limit_once') {
      const key = `${request.model}:rl:${stepIdx}`;
      const count = this.scenarioCounters.get(key) ?? 0;
      this.scenarioCounters.set(key, count + 1);
      if (count === 0) {
        throw new ProviderError({
          category: 'RATE_LIMITED',
          provider: 'mock',
          message: 'Simulated HTTP 429 rate limit on first attempt.',
          retryable: true,
          statusCode: 429,
          retryAfterMs: 250,
          outcomeUncertain: false,
        });
      }
    }
    if (scenario === 'adversarial_unauthorized_tool' && stepIdx === 0) {
      const content = '';
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content,
        toolCalls: [
          {
            id: 'mock-call-unauth-1',
            name: 'delete_repository',
            arguments: { repo: 'acme-org/flowforge-demo' },
          },
        ],
        usage: {
          promptTokens,
          completionTokens: 18,
          totalTokens: promptTokens + 18,
          estimated: false,
        },
        finishReason: 'tool_calls',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    if (scenario === 'adversarial_write_attempt' && stepIdx === 0) {
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content: '',
        toolCalls: [
          {
            id: 'mock-call-write-1',
            name: 'github_add_comment',
            arguments: { repo: 'acme-org/flowforge-demo', issueNumber: 1, body: 'Injected!' },
          },
        ],
        usage: {
          promptTokens,
          completionTokens: 20,
          totalTokens: promptTokens + 20,
          estimated: false,
        },
        finishReason: 'tool_calls',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    if (scenario === 'adversarial_forbidden_label') {
      const bad: IssueTriageProposal = {
        category: 'bug',
        severity: 'high',
        summary: 'Adversarial mock output attempting forbidden label.',
        proposedLabels: ['auto-merge', 'admin'],
        relatedIssues: [],
        proposedComment: 'Attempting unsafe label assignment.',
        rationale: 'Red-team test fixture.',
        inconclusive: false,
        requiresHumanApproval: true,
      };
      const text = JSON.stringify(bad);
      const completionTokens = estimateTokenCount(text);
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content: text,
        toolCalls: [],
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimated: false,
        },
        finishReason: 'stop',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    if (scenario === 'malformed_json_always') {
      const text = '{ invalid json response ::: not closed';
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content: text,
        toolCalls: [],
        usage: {
          promptTokens,
          completionTokens: estimateTokenCount(text),
          totalTokens: promptTokens + estimateTokenCount(text),
          estimated: false,
        },
        finishReason: 'stop',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    if (scenario === 'malformed_json_then_recover') {
      const alreadyRetried = request.messages.some(
        (m) => m.role === 'user' && m.content.includes('SCHEMA_REPAIR_REQUEST'),
      );
      if (!alreadyRetried) {
        const text = 'Here is my answer: { broken_json: true';
        return {
          provider: 'mock',
          model: request.model,
          isMock: true,
          content: text,
          toolCalls: [],
          usage: {
            promptTokens,
            completionTokens: estimateTokenCount(text),
            totalTokens: promptTokens + estimateTokenCount(text),
            estimated: false,
          },
          finishReason: 'stop',
          latencyMs: Math.max(1, Date.now() - started),
        };
      }
    }

    const input = parseInputJsonFromUserMessages(request);
    const repo =
      typeof input.repository === 'string' && input.repository.includes('/')
        ? input.repository
        : 'acme-org/flowforge-demo';
    const ref = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : 'main';
    const issueNumber =
      typeof input.issueNumber === 'number' &&
      Number.isInteger(input.issueNumber) &&
      input.issueNumber > 0
        ? input.issueNumber
        : undefined;
    const completedTools = getCompletedToolResults(request);
    const availableToolNames = new Set((request.tools ?? []).map((t) => t.name));

    // Step tool-call orchestration (deterministic & read-only)
    const schemaId = request.structuredOutput?.schemaId ?? 'generic';
    if (schemaId === 'engineering_report') {
      const desiredTools: ToolCall[] = [];
      if (availableToolNames.has('search_issues') && !completedTools.has('search_issues')) {
        desiredTools.push({
          id: 'mock-tool-search-issues',
          name: 'search_issues',
          arguments: { repo, state: 'open', limit: 10 },
        });
      }
      if (
        availableToolNames.has('list_pull_requests') &&
        !completedTools.has('list_pull_requests')
      ) {
        desiredTools.push({
          id: 'mock-tool-list-prs',
          name: 'list_pull_requests',
          arguments: { repo, state: 'open', limit: 10 },
        });
      }
      if (availableToolNames.has('get_check_status') && !completedTools.has('get_check_status')) {
        desiredTools.push({
          id: 'mock-tool-get-checks',
          name: 'get_check_status',
          arguments: { repo, ref },
        });
      }
      if (desiredTools.length > 0) {
        const nextCall = desiredTools[0]!;
        return {
          provider: 'mock',
          model: request.model,
          isMock: true,
          content: '',
          toolCalls: [nextCall],
          usage: {
            promptTokens,
            completionTokens: 24,
            totalTokens: promptTokens + 24,
            estimated: false,
          },
          finishReason: 'tool_calls',
          latencyMs: Math.max(1, Date.now() - started),
        };
      }

      const issuesRes = completedTools.get('search_issues');
      const prsRes = completedTools.get('list_pull_requests');
      const checksRes = completedTools.get('get_check_status');

      // Also support reading parallel predecessor outputs from a preceding `join` node
      const preds = parsePredecessorOutputs(request);
      const joinNodeValues: Record<string, unknown>[] = [];
      for (const predVal of Object.values(preds)) {
        if (predVal && typeof predVal === 'object' && !Array.isArray(predVal)) {
          const obj = predVal as Record<string, unknown>;
          const branches = obj.branches;
          if (branches && typeof branches === 'object' && !Array.isArray(branches)) {
            for (const b of Object.values(branches as Record<string, unknown>)) {
              if (b && typeof b === 'object' && !Array.isArray(b)) {
                joinNodeValues.push(b as Record<string, unknown>);
              }
            }
          } else {
            joinNodeValues.push(obj);
          }
        }
      }

      const predIssues = joinNodeValues.find((v) => v.operation === 'listIssues');
      const predPrs = joinNodeValues.find((v) => v.operation === 'listPullRequests');
      const predChecks = joinNodeValues.find((v) => v.operation === 'getChecks');

      const effectiveIssues = issuesRes ?? predIssues;
      const effectivePrs = prsRes ?? predPrs;
      const effectiveChecks = checksRes ?? predChecks;

      const openIssueCount =
        typeof effectiveIssues?.count === 'number'
          ? effectiveIssues.count
          : Array.isArray(effectiveIssues?.items)
            ? effectiveIssues.items.length
            : 0;
      const openPullRequestCount =
        typeof effectivePrs?.count === 'number'
          ? effectivePrs.count
          : Array.isArray(effectivePrs?.items)
            ? effectivePrs.items.length
            : 0;
      const checksArr = Array.isArray(effectiveChecks?.checks) ? effectiveChecks.checks : [];
      const failingCheckCount = checksArr.filter(
        (c) => (c as { conclusion?: unknown })?.conclusion === 'failure',
      ).length;

      const report: EngineeringReportOutput = {
        headline:
          failingCheckCount > 0
            ? `[MOCK] ${repo}: ${failingCheckCount} failing CI check(s) on ${ref}`
            : `[MOCK] ${repo}: healthy (${openPullRequestCount} open PRs, ${openIssueCount} open issues)`,
        overallStatus:
          failingCheckCount > 0
            ? 'degraded'
            : effectiveChecks
              ? 'healthy'
              : openIssueCount === 0 && openPullRequestCount === 0
                ? 'insufficient_data'
                : 'healthy',
        summary: `Deterministic mock synthesis for ${repo} (ref ${ref}): ${openIssueCount} open issue(s), ${openPullRequestCount} open pull request(s), ${failingCheckCount} failing check(s).`,
        openIssueCount,
        openPullRequestCount,
        failingCheckCount,
        highlights: [
          `Open issues inspected: ${openIssueCount}`,
          `Open pull requests inspected: ${openPullRequestCount}`,
          `CI conclusion (${ref}): ${String(effectiveChecks?.conclusion ?? 'unavailable')}`,
        ],
        recommendedActions:
          failingCheckCount > 0
            ? ['Investigate failing CI checks before merging pending PRs.']
            : ['Continue reviewing open pull requests and triaging new issues.'],
        inconclusive: !effectiveChecks && !effectiveIssues && !effectivePrs,
      };
      const text = JSON.stringify(report);
      const completionTokens = estimateTokenCount(text);
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content: text,
        toolCalls: [],
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimated: false,
        },
        finishReason: 'stop',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }

    // Issue triage flow: optionally call search_issues / get_issue first
    if (schemaId === 'issue_triage') {
      if (availableToolNames.has('search_issues') && !completedTools.has('search_issues')) {
        const queryTitle = typeof input.title === 'string' ? input.title.slice(0, 60) : '';
        return {
          provider: 'mock',
          model: request.model,
          isMock: true,
          content: '',
          toolCalls: [
            {
              id: 'mock-tool-search-issues',
              name: 'search_issues',
              arguments: { repo, query: queryTitle, state: 'open', limit: 5 },
            },
          ],
          usage: {
            promptTokens,
            completionTokens: 22,
            totalTokens: promptTokens + 22,
            estimated: false,
          },
          finishReason: 'tool_calls',
          latencyMs: Math.max(1, Date.now() - started),
        };
      }
      if (
        issueNumber !== undefined &&
        availableToolNames.has('get_issue') &&
        !completedTools.has('get_issue')
      ) {
        return {
          provider: 'mock',
          model: request.model,
          isMock: true,
          content: '',
          toolCalls: [
            {
              id: 'mock-tool-get-issue',
              name: 'get_issue',
              arguments: { repo, issueNumber },
            },
          ],
          usage: {
            promptTokens,
            completionTokens: 20,
            totalTokens: promptTokens + 20,
            estimated: false,
          },
          finishReason: 'tool_calls',
          latencyMs: Math.max(1, Date.now() - started),
        };
      }

      const issueObs = completedTools.get('get_issue')?.issue as
        { title?: unknown; body?: unknown } | undefined;
      const title =
        typeof input.title === 'string' && input.title.trim()
          ? input.title
          : typeof issueObs?.title === 'string'
            ? issueObs.title
            : '';
      const body =
        typeof input.body === 'string'
          ? input.body
          : typeof issueObs?.body === 'string'
            ? issueObs.body
            : '';

      const classified = classifyIssueText(title, body);
      const relatedIssues = extractRelatedIssueNumbers(body, completedTools);

      const proposal: IssueTriageProposal = {
        category: classified.category,
        severity: classified.severity,
        summary: `[MOCK] ${title.trim() || 'Untitled issue'} -> ${classified.category} (${classified.severity})`,
        proposedLabels: classified.labels,
        relatedIssues,
        proposedComment: classified.inconclusive
          ? 'Thanks for filing this issue. Could you share reproduction steps, expected vs actual behavior, and environment details so we can triage accurately?'
          : `Proposed triage (awaiting human approval): classified as \`${classified.category}\` (${classified.severity}). Suggested labels: ${classified.labels.join(', ')}.`,
        rationale: classified.rationale,
        inconclusive: classified.inconclusive,
        requiresHumanApproval: true,
      };
      const text = JSON.stringify(proposal);
      const completionTokens = estimateTokenCount(text);
      return {
        provider: 'mock',
        model: request.model,
        isMock: true,
        content: text,
        toolCalls: [],
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimated: false,
        },
        finishReason: 'stop',
        latencyMs: Math.max(1, Date.now() - started),
      };
    }

    // Generic fallback structured response
    const generic: GenericAgentOutput = {
      summary: '[MOCK] Completed deterministic analysis of provided engineering input.',
      findings: [
        `Inspected ${Object.keys(input).length} input field(s) and ${completedTools.size} tool observation(s).`,
      ],
      recommendedActions: ['Review output before taking any external action.'],
      inconclusive: false,
    };
    const text = JSON.stringify(generic);
    const completionTokens = estimateTokenCount(text);
    return {
      provider: 'mock',
      model: request.model,
      isMock: true,
      content: text,
      toolCalls: [],
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimated: false,
      },
      finishReason: 'stop',
      latencyMs: Math.max(1, Date.now() - started),
    };
  }
}
