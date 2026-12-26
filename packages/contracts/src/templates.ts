import type { WorkflowDefinition } from './workflow-graph';

export interface WorkflowTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: 'github-ops' | 'reporting';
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
];
