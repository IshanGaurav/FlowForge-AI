/* global document, window */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

/**
 * Automated Phase 11 Product Demo & Screenshot Capture Script.
 * Targets strictly the isolated containerized stack (http://127.0.0.1:13000)
 * using synthetic fixture accounts and zero real secrets or external writes.
 */

const BASE_URL = (process.env.DEMO_BASE_URL ?? 'http://127.0.0.1:13000').replace(/\/+$/, '');
const ORIGIN = new URL(BASE_URL).origin;
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost']);
if (!ALLOWED_HOSTS.has(new URL(BASE_URL).hostname)) {
  throw new Error(`Refusing to capture screenshots against non-loopback host: ${BASE_URL}`);
}

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'docs', 'assets', 'screenshots');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function resolveLocalChromiumPath() {
  if (process.env.PW_CHROMIUM_PATH && fs.existsSync(process.env.PW_CHROMIUM_PATH)) {
    return process.env.PW_CHROMIUM_PATH;
  }
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const cached = path.join(
    localAppData,
    'ms-playwright',
    'chromium-1259',
    'chrome-win64',
    'chrome.exe',
  );
  return fs.existsSync(cached) ? cached : undefined;
}

function signGitHub(rawBody, secret) {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

async function waitForStatus(page, workspaceId, runId, targets, timeoutMs = 45_000) {
  const set = new Set(Array.isArray(targets) ? targets : [targets]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/runs/${runId}`,
    );
    if (res.ok()) {
      const json = await res.json();
      if (set.has(json.status)) return json;
      if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(json.status) && !set.has(json.status)) {
        throw new Error(`Run ${runId} entered unexpected status ${json.status}`);
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${runId} -> ${Array.from(set).join('|')}`);
}

async function assertCleanLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (metrics.scrollWidth > metrics.clientWidth + 4) {
    console.warn(
      `[layout-warn] ${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.clientWidth}`,
    );
  }
}

async function snap(page, filename) {
  await assertCleanLayout(page, filename);
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: false });
  console.log(`captured ${filename}`);
}

async function main() {
  // Wait for web readiness
  for (let i = 0; i < 30; i += 1) {
    try {
      const r = await fetch(`${BASE_URL}/login`);
      if (r.ok) break;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const executablePath = resolveLocalChromiumPath();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  let authenticated = false;
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (!authenticated && /status of 401/i.test(text)) return;
    consoleErrors.push(text);
  });

  try {
    // 1. Login screen
    await page.goto(`${BASE_URL}/login`);
    await page.waitForSelector('input[type="email"]');
    await snap(page, '01-login.png');

    // Register synthetic demo owner
    const demoEmail = `demo-owner-${Date.now()}@flowforge-demo.local`;
    const demoPassword = `DemoPass!${randomBytes(10).toString('base64url')}`;
    await page.goto(`${BASE_URL}/register`);
    await page.getByLabel('Email').fill(demoEmail);
    await page.getByLabel('Password').fill(demoPassword);
    await page.getByLabel('Initial Workspace Name').fill('Acme Engineering Ops (Demo)');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL(`${BASE_URL}/`);
    authenticated = true;

    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const me = await meRes.json();
    const workspaceId = me.workspaces[0].id;
    const csrf = me.csrfToken;
    const headers = { Origin: ORIGIN, 'X-CSRF-Token': csrf };

    // Create safe synthetic fixture credentials (never real secrets)
    const webhookSecret = `flowforge-demo-wh-secret-${randomBytes(12).toString('hex')}`;
    const whCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers,
        data: {
          type: 'GITHUB_WEBHOOK_SECRET',
          label: 'GitHub Webhook Secret (Fixture)',
          isFixture: true,
          metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
          secret: { secret: webhookSecret },
        },
      },
    );
    if (!whCredRes.ok()) throw new Error(`wh cred failed: ${whCredRes.status()}`);
    const whCred = await whCredRes.json();

    const ghCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers,
        data: {
          type: 'GITHUB_TOKEN',
          label: 'GitHub Ops Token (Fixture)',
          isFixture: true,
          metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
          secret: { token: `flowforge-fixture-gh-token-${randomBytes(8).toString('hex')}` },
        },
      },
    );
    if (!ghCredRes.ok()) throw new Error(`gh cred failed: ${ghCredRes.status()}`);
    const ghCred = await ghCredRes.json();

    // DEMO A: Governed AI-GitHub Issue Triage (signed webhook -> mock AI + MCP -> approval -> fixture write)
    const demoAGraph = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'gh_webhook',
          type: 'webhookTrigger',
          label: 'GitHub Issue Webhook',
          config: {
            source: 'github',
            event: 'issues',
            actions: ['opened'],
            credentialRef: whCred.id,
          },
        },
        {
          id: 'triage_agent',
          type: 'aiAgent',
          label: 'AI Triage Agent (Mock)',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-triage-v1',
            instructions:
              'Classify the incoming issue using read-only MCP tools and propose a concise GitHub comment for human review.',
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
            summary: 'Review exact proposed comment payload before fixture execution.',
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
            credentialRef: ghCred.id,
            operation: 'addComment',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            issueNumber: 101,
            commentBody: '{{nodes.triage_agent.proposedComment}}',
          },
        },
        {
          id: 'triage_output',
          type: 'output',
          label: 'Governed Output',
          config: { label: 'demo-a-result' },
        },
      ],
      edges: [
        { from: 'gh_webhook', to: 'triage_agent', port: 'default' },
        { from: 'triage_agent', to: 'approve_comment', port: 'default' },
        { from: 'approve_comment', to: 'post_comment', port: 'default' },
        { from: 'post_comment', to: 'triage_output', port: 'default' },
      ],
    };

    const wfARes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers,
        data: {
          name: 'Demo A: AI-GitHub Issue Triage',
          description:
            'Signed webhook -> Mock AI + MCP -> Exact-action approval -> Fixture GitHub comment',
          draftDefinition: demoAGraph,
          draftLayout: {
            schemaVersion: 1,
            nodes: {
              gh_webhook: { x: 40, y: 180 },
              triage_agent: { x: 300, y: 180 },
              approve_comment: { x: 580, y: 180 },
              post_comment: { x: 860, y: 180 },
              triage_output: { x: 1120, y: 180 },
            },
            viewport: { x: 0, y: 0, zoom: 0.9 },
          },
        },
      },
    );
    if (!wfARes.ok())
      throw new Error(`Demo A workflow create failed: ${wfARes.status()} ${await wfARes.text()}`);
    const wfA = await wfARes.json();
    const pubARes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfA.id}/publish`,
      { headers, data: { expectedDraftRevision: wfA.draftRevision } },
    );
    if (!pubARes.ok())
      throw new Error(`Demo A publish failed: ${pubARes.status()} ${await pubARes.text()}`);
    const pubA = await pubARes.json();

    const triggerARes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfA.id}/triggers`,
      {
        headers,
        data: {
          type: 'WEBHOOK',
          name: 'Demo A GitHub Issue Webhook',
          workflowVersionId: pubA.version.id,
          enabled: true,
          credentialId: whCred.id,
          config: {
            source: 'github',
            events: ['issues'],
            actions: ['opened'],
            repository: 'acme-org/flowforge-demo',
          },
        },
      },
    );
    if (!triggerARes.ok())
      throw new Error(
        `Demo A trigger create failed: ${triggerARes.status()} ${await triggerARes.text()}`,
      );
    const triggerA = await triggerARes.json();

    // Fire signed GitHub fixture webhook for Demo A
    const rawWebhook = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme-org/flowforge-demo' },
      issue: {
        number: 101,
        title: 'Checkout API latency spikes after connection pool saturation',
        body: 'Seeing p95 latency spikes above 2s when batch jobs overlap with API reads.',
      },
    });
    const whDeliveryRes = await fetch(`${BASE_URL}${triggerA.webhookEndpointPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'issues',
        'X-GitHub-Delivery': `demo-a-${randomUUID()}`,
        'X-Hub-Signature-256': signGitHub(rawWebhook, webhookSecret),
      },
      body: rawWebhook,
    });
    const whDelivery = await whDeliveryRes.json();
    const runAId = whDelivery.runIds?.[0] ?? whDelivery.runs?.[0]?.runId;
    if (!runAId)
      throw new Error(`Demo A webhook did not create run: ${JSON.stringify(whDelivery)}`);

    await waitForStatus(page, workspaceId, runAId, 'WAITING_APPROVAL');

    // Capture 09: Approval queue & exact-action preview BEFORE approving
    await page.goto(`${BASE_URL}/approvals`);
    await page.waitForTimeout(800);
    const pendingItem = page
      .getByText(/Demo A: AI-GitHub Issue Triage|post_comment|github:addComment/i)
      .first();
    if (await pendingItem.isVisible().catch(() => false)) {
      await pendingItem.click().catch(() => {});
    }
    await snap(page, '09-approvals-queue.png');

    // Approve exact action via API with matching proposalDigest
    const approvalsRes = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/approvals?status=PENDING`,
    );
    const approvalsJson = await approvalsRes.json();
    const appA = approvalsJson.approvals.find((a) => a.runId === runAId);
    const decideRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/approvals/${appA.id}/decision`,
      {
        headers,
        data: {
          decision: 'APPROVE',
          expectedProposalDigest: appA.proposalDigest,
          reason: 'Phase 11 demo verified exact comment payload and repository destination.',
        },
      },
    );
    if (!decideRes.ok()) throw new Error(`Demo A approve failed: ${decideRes.status()}`);
    const runAFinal = await waitForStatus(page, workspaceId, runAId, 'SUCCEEDED');
    console.log(
      JSON.stringify({
        demo: 'A',
        runId: runAId,
        status: runAFinal.status,
        effects: runAFinal.effects?.length ?? 0,
      }),
    );

    // DEMO B: Scheduled Engineering Status Report (parallel branches -> join -> mock AI report)
    const demoBGraph = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'daily_utc',
          type: 'scheduleTrigger',
          label: 'Daily 09:00 UTC',
          config: { cron: '0 9 * * *', timeZone: 'UTC' },
        },
        {
          id: 'read_issues',
          type: 'githubRead',
          label: 'Fetch Open Issues',
          config: {
            credentialRef: ghCred.id,
            operation: 'listIssues',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            state: 'open',
            limit: 10,
          },
        },
        {
          id: 'read_prs',
          type: 'githubRead',
          label: 'Fetch Pull Requests',
          config: {
            credentialRef: ghCred.id,
            operation: 'listPullRequests',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            state: 'open',
            limit: 10,
          },
        },
        {
          id: 'read_checks',
          type: 'githubRead',
          label: 'Fetch CI Checks',
          config: {
            credentialRef: ghCred.id,
            operation: 'getChecks',
            owner: 'acme-org',
            repo: 'flowforge-demo',
            ref: 'main',
          },
        },
        {
          id: 'merge_data',
          type: 'join',
          label: 'Join Parallel Reads',
          config: { strategy: 'waitForAllActive' },
        },
        {
          id: 'report_agent',
          type: 'aiAgent',
          label: 'AI Status Report Agent',
          config: {
            provider: 'mock',
            model: 'flowforge-mock-report-v1',
            instructions:
              'Synthesize open issues, PRs, and CI status into a concise engineering report.',
            maxSteps: 6,
            maxToolCalls: 4,
            maxTokens: 16000,
            outputSchema: 'engineering_report',
            mcpServer: 'flowforge-ops',
            allowedTools: ['search_issues', 'list_pull_requests', 'get_check_status'],
          },
        },
        {
          id: 'report_out',
          type: 'output',
          label: 'Engineering Report',
          config: { label: 'demo-b-report' },
        },
      ],
      edges: [
        { from: 'daily_utc', to: 'read_issues', port: 'default' },
        { from: 'daily_utc', to: 'read_prs', port: 'default' },
        { from: 'daily_utc', to: 'read_checks', port: 'default' },
        { from: 'read_issues', to: 'merge_data', port: 'default' },
        { from: 'read_prs', to: 'merge_data', port: 'default' },
        { from: 'read_checks', to: 'merge_data', port: 'default' },
        { from: 'merge_data', to: 'report_agent', port: 'default' },
        { from: 'report_agent', to: 'report_out', port: 'default' },
      ],
    };

    const wfBRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers,
        data: {
          name: 'Demo B: Engineering Status Report',
          description:
            'Scheduled UTC trigger -> parallel issue/PR/check reads -> DAG join -> Mock AI report',
          draftDefinition: demoBGraph,
          draftLayout: {
            schemaVersion: 1,
            nodes: {
              daily_utc: { x: 40, y: 200 },
              read_issues: { x: 300, y: 60 },
              read_prs: { x: 300, y: 200 },
              read_checks: { x: 300, y: 340 },
              merge_data: { x: 580, y: 200 },
              report_agent: { x: 840, y: 200 },
              report_out: { x: 1100, y: 200 },
            },
            viewport: { x: 0, y: 0, zoom: 0.85 },
          },
        },
      },
    );
    if (!wfBRes.ok())
      throw new Error(`Demo B workflow create failed: ${wfBRes.status()} ${await wfBRes.text()}`);
    const wfB = await wfBRes.json();
    const pubBRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfB.id}/publish`,
      { headers, data: { expectedDraftRevision: wfB.draftRevision } },
    );
    if (!pubBRes.ok())
      throw new Error(`Demo B publish failed: ${pubBRes.status()} ${await pubBRes.text()}`);
    const pubB = await pubBRes.json();

    // Register real UTC cron schedule trigger
    const trigBRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfB.id}/triggers`,
      {
        headers,
        data: {
          type: 'SCHEDULE',
          name: 'Daily Engineering Report UTC',
          workflowVersionId: pubB.version.id,
          enabled: true,
          config: {
            cron: '0 9 * * *',
            timeZone: 'UTC',
            maxCatchUp: 1,
            defaultInput: { repository: 'acme-org/flowforge-demo', ref: 'main' },
          },
        },
      },
    );
    if (!trigBRes.ok()) throw new Error(`Demo B schedule trigger failed: ${trigBRes.status()}`);

    const runBStartRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfB.id}/runs`,
      {
        headers,
        data: { input: { repository: 'acme-org/flowforge-demo', ref: 'main' } },
      },
    );
    if (!runBStartRes.ok()) throw new Error(`Demo B run failed: ${runBStartRes.status()}`);
    const runBStart = await runBStartRes.json();
    const runBFinal = await waitForStatus(page, workspaceId, runBStart.run.id, 'SUCCEEDED', 60_000);
    console.log(
      JSON.stringify({
        demo: 'B',
        runId: runBStart.run.id,
        status: runBFinal.status,
        nodeCount: runBFinal.nodeRuns?.length ?? 0,
      }),
    );

    // 2. Dashboard
    await page.goto(`${BASE_URL}/`);
    await page.waitForTimeout(700);
    await snap(page, '02-dashboard.png');

    // 3. Visual Workflow Studio (Demo B parallel fan-out/join graph looks awesome!)
    await page.goto(`${BASE_URL}/workflows/${wfB.id}`);
    await page.waitForTimeout(1000);
    await snap(page, '03-workflow-studio.png');

    // 4. Workflow validation & published versions panel
    const validateBtn = page.getByRole('button', { name: /validate/i }).first();
    if (await validateBtn.isVisible().catch(() => false)) {
      await validateBtn.click().catch(() => {});
      await page.waitForTimeout(400);
    }
    const versionsTab = page.getByRole('tab', { name: /version/i }).first();
    const versionsBtn = page.getByRole('button', { name: /version/i }).first();
    if (await versionsTab.isVisible().catch(() => false)) {
      await versionsTab.click().catch(() => {});
    } else if (await versionsBtn.isVisible().catch(() => false)) {
      await versionsBtn.click().catch(() => {});
    }
    await page.waitForTimeout(600);
    await snap(page, '04-validation-and-versions.png');

    // 5. Execution visualization & node inspector (Demo A run)
    await page.goto(`${BASE_URL}/executions/${runAId}`);
    await page.waitForTimeout(1000);
    const agentNode = page.getByText('AI Triage Agent (Mock)').first();
    if (await agentNode.isVisible().catch(() => false)) {
      await agentNode.click().catch(() => {});
      await page.waitForTimeout(500);
    }
    await snap(page, '05-execution-graph-inspector.png');

    // 6. Execution event timeline
    const timelineTab = page.getByRole('tab', { name: /timeline|event/i }).first();
    const timelineBtn = page.getByRole('button', { name: /timeline|event/i }).first();
    if (await timelineTab.isVisible().catch(() => false)) {
      await timelineTab.click().catch(() => {});
    } else if (await timelineBtn.isVisible().catch(() => false)) {
      await timelineBtn.click().catch(() => {});
    } else {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight / 2));
    }
    await page.waitForTimeout(600);
    await snap(page, '06-execution-timeline.png');

    // 7. Agent steps & MCP tool invocation history
    await page.evaluate(() => {
      const headings = Array.from(document.querySelectorAll('h2, h3, h4, div'));
      const target = headings.find((el) =>
        /^Agent Execution Inspector/i.test(el.textContent?.trim() ?? ''),
      );
      if (target) {
        target.scrollIntoView({ block: 'start', behavior: 'instant' });
      } else {
        window.scrollTo(0, document.body.scrollHeight);
      }
    });
    await page.waitForTimeout(600);
    await snap(page, '07-agent-mcp-steps.png');

    // 8. Credential management (safe metadata only)
    await page.goto(`${BASE_URL}/credentials`);
    await page.waitForTimeout(700);
    await snap(page, '08-credentials.png');

    // 10. AI usage & quota management
    await page.goto(`${BASE_URL}/usage`);
    await page.waitForTimeout(700);
    await snap(page, '10-ai-usage-quotas.png');

    // 11. Observability & offline AI evaluation dashboard
    await page.goto(`${BASE_URL}/observability`);
    await page.waitForTimeout(900);
    await snap(page, '11-observability.png');

    console.log(
      JSON.stringify({
        ok: true,
        screenshotsCaptured: 11,
        consoleErrors,
        pageErrors,
      }),
    );
    if (pageErrors.length > 0) {
      throw new Error(`Page errors detected: ${pageErrors.join('; ')}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
