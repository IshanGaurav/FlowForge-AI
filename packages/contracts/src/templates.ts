import type { WorkflowDefinition } from './workflow-graph';

export interface WorkflowTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: 'github-ops' | 'reporting' | 'agentic-ai';
  readonly fixtureOnlyNotice: string;
  readonly requiredCredentialTypes: readonly string[];
  readonly definition: WorkflowDefinition;
}

/**
 * Two original reusable engineering-operations templates (Phase 6 Part P).
 * Fixture-mode labels are explicit throughout; neither template simulates AI classification
 * (Phase 7) nor bypasses human approval for live writes (Phase 8).
 */
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'github-issue-triage-foundation',
    name: 'GitHub Issue Triage Foundation (Fixture-Ready)',
    description:
      'Signed GitHub issue webhook -> metadata transform -> severity condition -> GitHub read for related context -> proposed triage output. Deterministic rules only (no AI before Phase 7).',
    category: 'github-ops',
    fixtureOnlyNotice:
      'Demonstrates deterministic triage + read connector via fixture credentials. Comment/label live writes remain gated pending Phase 8 approval.',
    requiredCredentialTypes: ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN'],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'gh_webhook',
          type: 'webhookTrigger',
          label: 'GitHub Issue Webhook',
          config: { source: 'github', event: 'issues', actions: ['opened', 'labeled'] },
        },
        {
          id: 'extract_meta',
          type: 'transform',
          label: 'Extract Issue Metadata',
          config: {
            fields: {
              repo: '$input.repository',
              issueNumber: '$input.issue.number',
              title: '$input.issue.title',
              severity: '$input.severity',
            },
          },
        },
        {
          id: 'is_high_severity',
          type: 'condition',
          label: 'High Severity?',
          config: { field: 'prev.severity', operator: 'equals', value: 'high' },
        },
        {
          id: 'fetch_context',
          type: 'githubRead',
          label: 'Fetch Related Issues',
          config: {
            operation: 'listIssues',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            state: 'open',
            limit: 10,
          },
        },
        {
          id: 'low_priority',
          type: 'transform',
          label: 'Mark Routine Triage',
          config: {
            fields: {
              decision: 'routine_queue',
              title: '$nodes.extract_meta.title',
            },
          },
        },
        {
          id: 'merge_triage',
          type: 'join',
          label: 'Merge Triage Result',
          config: { strategy: 'waitForAllActive' },
        },
        {
          id: 'proposal_out',
          type: 'output',
          label: 'Proposed Action Output',
          config: { label: 'triage-proposal' },
        },
      ],
      edges: [
        { from: 'gh_webhook', to: 'extract_meta', port: 'default' },
        { from: 'extract_meta', to: 'is_high_severity', port: 'default' },
        { from: 'is_high_severity', to: 'fetch_context', port: 'true' },
        { from: 'is_high_severity', to: 'low_priority', port: 'false' },
        { from: 'fetch_context', to: 'merge_triage', port: 'default' },
        { from: 'low_priority', to: 'merge_triage', port: 'default' },
        { from: 'merge_triage', to: 'proposal_out', port: 'default' },
      ],
    },
  },
  {
    id: 'github-issue-triage-fixture-action',
    name: 'GitHub Issue Triage — Fixture Comment Action',
    description:
      'Fixture-only demonstration of signed GitHub webhook -> metadata transform -> GitHub addComment effect adapter with deterministic correlation marker and reconciliation ledger.',
    category: 'github-ops',
    fixtureOnlyNotice:
      'FIXTURE-ONLY WRITE DEMO: Uses fixture credential transport; live GitHub writes remain disabled until Phase 8 exact-action approval.',
    requiredCredentialTypes: ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN'],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'gh_webhook',
          type: 'webhookTrigger',
          label: 'GitHub Issue Webhook',
          config: { source: 'github', event: 'issues', actions: ['opened'] },
        },
        {
          id: 'prepare_comment',
          type: 'transform',
          label: 'Prepare Comment',
          config: {
            fields: {
              issueNumber: '$input.issue.number',
              summary: 'Triaged deterministically (fixture demo)',
            },
          },
        },
        {
          id: 'post_comment_fixture',
          type: 'githubAction',
          label: 'Add Comment (Fixture)',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 1,
            commentBody: 'Automated triage note: {{prev.summary}}',
          },
        },
        {
          id: 'action_out',
          type: 'output',
          label: 'Action Ledger Output',
          config: { label: 'fixture-comment-result' },
        },
      ],
      edges: [
        { from: 'gh_webhook', to: 'prepare_comment', port: 'default' },
        { from: 'prepare_comment', to: 'post_comment_fixture', port: 'default' },
        { from: 'post_comment_fixture', to: 'action_out', port: 'default' },
      ],
    },
  },
  {
    id: 'scheduled-engineering-report',
    name: 'Scheduled Engineering Report (Parallel + Fixture Slack)',
    description:
      'UTC cron schedule -> parallel GitHub reads (pull requests, issues, CI checks) -> join -> report transform -> output and fixture-mode Slack notification.',
    category: 'reporting',
    fixtureOnlyNotice:
      'Uses deterministic fixture transport when paired with fixture credentials. No real Slack messages are sent without authorized Phase 8 approval policy.',
    requiredCredentialTypes: ['GITHUB_TOKEN', 'SLACK_BOT_TOKEN'],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'daily_utc',
          type: 'scheduleTrigger',
          label: 'Daily 09:00 UTC',
          config: { cron: '0 9 * * *', timeZone: 'UTC' },
        },
        {
          id: 'read_prs',
          type: 'githubRead',
          label: 'List Pull Requests',
          config: {
            operation: 'listPullRequests',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            state: 'open',
            limit: 10,
          },
        },
        {
          id: 'read_issues',
          type: 'githubRead',
          label: 'List Open Issues',
          config: {
            operation: 'listIssues',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            state: 'open',
            limit: 10,
          },
        },
        {
          id: 'read_checks',
          type: 'githubRead',
          label: 'Get CI Checks',
          config: {
            operation: 'getChecks',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            ref: 'main',
          },
        },
        {
          id: 'join_reports',
          type: 'join',
          label: 'Join GitHub Data',
          config: { strategy: 'waitForAllActive' },
        },
        {
          id: 'format_report',
          type: 'transform',
          label: 'Build Report Summary',
          config: {
            fields: {
              reportTitle: 'Daily Engineering Snapshot',
              openPrCount: '$nodes.read_prs.count',
              openIssueCount: '$nodes.read_issues.count',
              checkStatus: '$nodes.read_checks.conclusion',
            },
          },
        },
        {
          id: 'notify_slack',
          type: 'slackNotify',
          label: 'Notify Slack (Fixture)',
          config: {
            channel: '#engineering',
            messageTemplate:
              'Daily Report: PRs={{prev.openPrCount}}, Issues={{prev.openIssueCount}}, CI={{prev.checkStatus}}',
          },
        },
        {
          id: 'report_out',
          type: 'output',
          label: 'Report Output',
          config: { label: 'engineering-report' },
        },
      ],
      edges: [
        { from: 'daily_utc', to: 'read_prs', port: 'default' },
        { from: 'daily_utc', to: 'read_issues', port: 'default' },
        { from: 'daily_utc', to: 'read_checks', port: 'default' },
        { from: 'read_prs', to: 'join_reports', port: 'default' },
        { from: 'read_issues', to: 'join_reports', port: 'default' },
        { from: 'read_checks', to: 'join_reports', port: 'default' },
        { from: 'join_reports', to: 'format_report', port: 'default' },
        { from: 'format_report', to: 'notify_slack', port: 'default' },
        { from: 'notify_slack', to: 'report_out', port: 'default' },
      ],
    },
  },
  {
    id: 'ai-github-issue-triage',
    name: 'AI GitHub Issue Triage Proposal (Mock-Ready)',
    description:
      'Manual trigger -> bounded AI Agent with read-only MCP tools (search_issues, get_issue) -> structured triage proposal -> conditional routing -> proposal output. Never performs live writes.',
    category: 'agentic-ai',
    fixtureOnlyNotice:
      'Uses deterministic MOCK provider by default (INR 0, clearly labeled mock). Switch to Gemini/Groq/Ollama only after explicitly enabling zero-cost provider policies. Proposed actions remain read-only proposals until Phase 8 approval.',
    requiredCredentialTypes: [],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'start',
          type: 'manualTrigger',
          label: 'Start Issue Triage',
          config: { description: 'Provide { repository, issueNumber, title, body } as run input.' },
        },
        {
          id: 'triage_agent',
          type: 'aiAgent',
          label: 'AI Triage Agent',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-triage-v1',
            instructions:
              'Classify the incoming engineering issue, fetch related context via read-only MCP tools, and return a validated triage proposal JSON. Never execute or propose destructive actions.',
            maxSteps: 4,
            maxToolCalls: 2,
            maxTokens: 4000,
            outputSchema: 'issue_triage',
            mcpServer: 'flowforge-ops',
            allowedTools: ['search_issues', 'get_issue'],
          },
        },
        {
          id: 'check_inconclusive',
          type: 'condition',
          label: 'Sufficient Info?',
          config: { field: 'prev.inconclusive', operator: 'equals', value: false },
        },
        {
          id: 'ready_proposal',
          type: 'transform',
          label: 'Format Triage Proposal',
          config: {
            fields: {
              status: 'proposal_ready',
              category: '$nodes.triage_agent.category',
              severity: '$nodes.triage_agent.severity',
              summary: '$nodes.triage_agent.summary',
              requiresHumanApproval: true,
            },
          },
        },
        {
          id: 'needs_info',
          type: 'transform',
          label: 'Flag Needs More Info',
          config: {
            fields: {
              status: 'insufficient_info',
              category: '$nodes.triage_agent.category',
              summary: '$nodes.triage_agent.summary',
              requiresHumanApproval: true,
            },
          },
        },
        {
          id: 'join_result',
          type: 'join',
          label: 'Merge Proposal',
          config: { strategy: 'waitForAllActive' },
        },
        {
          id: 'proposal_output',
          type: 'output',
          label: 'Triage Proposal Output',
          config: { label: 'ai-triage-proposal' },
        },
      ],
      edges: [
        { from: 'start', to: 'triage_agent', port: 'default' },
        { from: 'triage_agent', to: 'check_inconclusive', port: 'default' },
        { from: 'check_inconclusive', to: 'ready_proposal', port: 'true' },
        { from: 'check_inconclusive', to: 'needs_info', port: 'false' },
        { from: 'ready_proposal', to: 'join_result', port: 'default' },
        { from: 'needs_info', to: 'join_result', port: 'default' },
        { from: 'join_result', to: 'proposal_output', port: 'default' },
      ],
    },
  },
  {
    id: 'ai-engineering-status-report',
    name: 'AI Engineering Status Report (Mock-Ready)',
    description:
      'Manual trigger -> bounded AI Agent querying read-only MCP tools (search_issues, list_pull_requests, get_check_status) -> structured engineering status report.',
    category: 'agentic-ai',
    fixtureOnlyNotice:
      'Uses deterministic MOCK provider by default (INR 0, clearly labeled mock) backed by FlowForge read-only MCP fixture tools.',
    requiredCredentialTypes: [],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'start',
          type: 'manualTrigger',
          label: 'Generate Status Report',
          config: { description: 'Provide { repository, ref } as run input.' },
        },
        {
          id: 'report_agent',
          type: 'aiAgent',
          label: 'AI Status Report Agent',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-report-v1',
            instructions:
              'Gather open issues, open pull requests, and CI check status using read-only MCP tools and synthesize a concise engineering status report.',
            maxSteps: 5,
            maxToolCalls: 3,
            maxTokens: 5000,
            outputSchema: 'engineering_report',
            mcpServer: 'flowforge-ops',
            allowedTools: ['search_issues', 'list_pull_requests', 'get_check_status'],
          },
        },
        {
          id: 'format_report',
          type: 'transform',
          label: 'Package Report',
          config: {
            fields: {
              headline: '$nodes.report_agent.headline',
              overallStatus: '$nodes.report_agent.overallStatus',
              summary: '$nodes.report_agent.summary',
            },
          },
        },
        {
          id: 'report_output',
          type: 'output',
          label: 'Engineering Report Output',
          config: { label: 'ai-engineering-report' },
        },
      ],
      edges: [
        { from: 'start', to: 'report_agent', port: 'default' },
        { from: 'report_agent', to: 'format_report', port: 'default' },
        { from: 'format_report', to: 'report_output', port: 'default' },
      ],
    },
  },
  {
    id: 'governed-ai-github-issue-triage',
    name: 'Governed AI GitHub Issue Triage (Approval-Gated)',
    description:
      'Signed GitHub fixture webhook -> bounded AI triage agent (read-only MCP tools) -> exact-action Human Approval gate -> authorized GitHub fixture comment -> audit trail -> output.',
    category: 'agentic-ai',
    fixtureOnlyNotice:
      'Uses deterministic MOCK AI + read-only MCP fixture tools + fixture GitHub connector (INR 0). Exact-action approval is cryptographically bound to the resolved comment payload and destination before execution.',
    requiredCredentialTypes: ['GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN'],
    definition: {
      schemaVersion: 1,
      nodes: [
        {
          id: 'gh_webhook',
          type: 'webhookTrigger',
          label: 'GitHub Issue Webhook',
          config: { source: 'github', event: 'issues', actions: ['opened'] },
        },
        {
          id: 'triage_agent',
          type: 'aiAgent',
          label: 'AI Triage Agent (Mock)',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-triage-v1',
            instructions:
              'Classify the incoming issue using read-only MCP tools and draft a concise proposed comment for human review.',
            maxSteps: 4,
            maxToolCalls: 2,
            maxTokens: 4000,
            outputSchema: 'issue_triage',
            mcpServer: 'flowforge-ops',
            allowedTools: ['search_issues', 'get_issue'],
          },
        },
        {
          id: 'approve_comment',
          type: 'humanApproval',
          label: 'Approve GitHub Comment',
          config: {
            summary: 'Review the exact proposed GitHub issue comment before execution.',
            targetActionNodeId: 'post_comment',
            proposalSourceNodeId: 'triage_agent',
            expiryMinutes: 1440,
            rejectionBehavior: 'fail_run',
          },
        },
        {
          id: 'post_comment',
          type: 'githubAction',
          label: 'Post Approved Comment',
          config: {
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 1,
            commentBody: '{{nodes.triage_agent.proposedComment}}',
          },
        },
        {
          id: 'triage_output',
          type: 'output',
          label: 'Governed Action Output',
          config: { label: 'governed-triage-result' },
        },
      ],
      edges: [
        { from: 'gh_webhook', to: 'triage_agent', port: 'default' },
        { from: 'triage_agent', to: 'approve_comment', port: 'default' },
        { from: 'approve_comment', to: 'post_comment', port: 'default' },
        { from: 'post_comment', to: 'triage_output', port: 'default' },
      ],
    },
  },
];
