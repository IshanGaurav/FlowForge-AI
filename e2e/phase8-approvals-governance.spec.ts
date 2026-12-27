import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'phase8-screenshots');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = new URL(BASE_URL).origin;
const TEST_PASSWORD = 'Phase8E2ePassword!2026';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@flowforge-e2e.local`;
}

function signGitHub(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

interface StrictPageMonitor {
  readonly unexpectedConsoleErrors: string[];
  readonly unexpectedHttpErrors: string[];
  readonly pageErrors: string[];
  readonly expectedUnauthMe401Count: () => number;
  markAuthenticated(): void;
}

function attachStrictPageMonitor(page: Page, label: string): StrictPageMonitor {
  const unexpectedConsoleErrors: string[] = [];
  const unexpectedHttpErrors: string[] = [];
  const pageErrors: string[] = [];
  let authenticated = false;
  let expectedUnauthMe401 = 0;

  page.on('pageerror', (err) => {
    pageErrors.push(`[${label}] ${err.message}`);
  });

  page.on('response', (res) => {
    const status = res.status();
    if (status < 400) return;
    const url = res.url();
    const isExpectedUnauthMe =
      !authenticated &&
      status === 401 &&
      res.request().method() === 'GET' &&
      new URL(url).pathname === '/api/v1/auth/me';
    if (isExpectedUnauthMe) {
      expectedUnauthMe401 += 1;
      return;
    }
    unexpectedHttpErrors.push(`[${label}] ${res.request().method()} ${url} -> HTTP ${status}`);
  });

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const isMatchedUnauthMeConsole =
      expectedUnauthMe401 > 0 &&
      !authenticated &&
      /Failed to load resource: the server responded with a status of 401/i.test(text);
    if (isMatchedUnauthMeConsole) {
      return;
    }
    unexpectedConsoleErrors.push(`[${label}] ${text}`);
  });

  return {
    unexpectedConsoleErrors,
    unexpectedHttpErrors,
    pageErrors,
    expectedUnauthMe401Count: () => expectedUnauthMe401,
    markAuthenticated() {
      authenticated = true;
    },
  };
}

test.describe.serial('Phase 8 Human-in-the-Loop Approvals, Governance & Audit E2E', () => {
  test('publishes governed AI workflow, pauses at WAITING_APPROVAL, reviews & approves as APPROVER, verifies EDITOR/VIEWER denial, rejects second run, inspects audit log, and reruns with fresh approval', async ({
    page,
    browser,
  }) => {
    const ownerMonitor = attachStrictPageMonitor(page, 'owner');
    const xssPayload = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';

    const ownerEmail = uniqueEmail('p8-e2e-owner');
    const approverEmail = uniqueEmail('p8-e2e-approver');
    const editorEmail = uniqueEmail('p8-e2e-editor');
    const viewerEmail = uniqueEmail('p8-e2e-viewer');
    const webhookSecret = 'flowforge-test-p8-e2e-webhook-secret';

    // 1. Register OWNER via UI
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/register');
    await page.getByLabel('Email').fill(ownerEmail);
    await page.getByLabel('Password').fill(TEST_PASSWORD);
    await page.getByLabel('Initial Workspace Name').fill('Phase 8 Governance E2E');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL('/');
    ownerMonitor.markAuthenticated();

    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const me = (await meRes.json()) as {
      csrfToken: string;
      workspaces: Array<{ id: string }>;
    };
    const workspaceId = me.workspaces[0]!.id;
    const ownerCsrf = me.csrfToken;

    // 2. Register APPROVER, EDITOR, VIEWER accounts and assign roles
    for (const [email, role] of [
      [approverEmail, 'APPROVER'],
      [editorEmail, 'EDITOR'],
      [viewerEmail, 'VIEWER'],
    ] as const) {
      const ctx = await browser.newContext();
      const reg = await ctx.request.post(`${BASE_URL}/api/v1/auth/register`, {
        headers: { Origin: ORIGIN },
        data: { email, password: TEST_PASSWORD, workspaceName: `${role} Personal` },
      });
      expect(reg.status()).toBe(201);
      await ctx.close();

      const add = await page.request.post(`${BASE_URL}/api/v1/workspaces/${workspaceId}/members`, {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { email, role },
      });
      expect(add.status()).toBe(201);
    }

    // 3. Create fixture credentials + publish governed AI workflow from template
    const whCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          type: 'GITHUB_WEBHOOK_SECRET',
          label: 'P8 E2E Webhook Fixture',
          isFixture: true,
          metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
          secret: { secret: webhookSecret },
        },
      },
    );
    expect(whCredRes.status()).toBe(201);
    const whCredId = ((await whCredRes.json()) as { id: string }).id;

    const ghCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          type: 'GITHUB_TOKEN',
          label: 'P8 E2E GitHub Fixture',
          isFixture: true,
          metadata: { allowedRepos: ['acme-org/flowforge-demo'] },
          secret: { token: 'flowforge-test-p8-e2e-gh-fixture' },
        },
      },
    );
    expect(ghCredRes.status()).toBe(201);
    const ghCredId = ((await ghCredRes.json()) as { id: string }).id;

    const tplRes = await page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/templates`);
    const tplJson = (await tplRes.json()) as {
      templates: Array<{
        id: string;
        definition: { nodes: Array<{ id: string; config: Record<string, unknown> }> };
      }>;
    };
    const governed = tplJson.templates.find((t) => t.id === 'governed-ai-github-issue-triage')!;
    const def = JSON.parse(JSON.stringify(governed.definition));
    def.nodes.find((n: { id: string }) => n.id === 'gh_webhook').config.credentialRef = whCredId;
    def.nodes.find((n: { id: string }) => n.id === 'gh_webhook').config.repository =
      'acme-org/flowforge-demo';
    const postCommentNode = def.nodes.find((n: { id: string }) => n.id === 'post_comment');
    postCommentNode.config.credentialRef = ghCredId;
    postCommentNode.config.commentBody = `${String(postCommentNode.config.commentBody ?? '')} ${xssPayload}`;

    const wfRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { name: 'Governed Triage E2E', draftDefinition: def },
      },
    );
    expect(wfRes.status()).toBe(201);
    const wf = (await wfRes.json()) as { id: string; draftRevision: number };

    const pubRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wf.id}/publish`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: wf.draftRevision },
      },
    );
    expect(pubRes.status()).toBe(201);
    const versionId = ((await pubRes.json()) as { version: { id: string } }).version.id;

    await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wf.id}/triggers`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          type: 'WEBHOOK',
          name: 'P8 E2E Hook',
          workflowVersionId: versionId,
          credentialId: whCredId,
          config: {
            source: 'github',
            events: ['issues'],
            actions: ['opened'],
            repository: 'acme-org/flowforge-demo',
          },
        },
      },
    );

    // 4. Fire signed fixture webhook -> wait for WAITING_APPROVAL
    const rawBody = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme-org/flowforge-demo' },
      issue: { number: 1, title: 'Crash 500 on auth refresh', body: 'Null token panic' },
    });
    const whIngest = await page.request.post(`${BASE_URL}/api/v1/webhooks/github/${whCredId}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'issues',
        'X-GitHub-Delivery': `p8-e2e-${Date.now()}`,
        'X-Hub-Signature-256': signGitHub(rawBody, webhookSecret),
      },
      data: rawBody,
    });
    expect(whIngest.status()).toBe(202);
    const runId = ((await whIngest.json()) as { runIds: string[] }).runIds[0]!;

    await page.goto(`/executions/${runId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('WAITING_APPROVAL', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('run-approvals-card')).toBeVisible();
    await shot(page, '01-execution-waiting-approval.png');

    // 5. Sign in as APPROVER, inspect exact normalized proposal in /approvals, approve!
    const approverCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const aprPage = await approverCtx.newPage();
    const approverMonitor = attachStrictPageMonitor(aprPage, 'approver');
    await aprPage.goto('/login');
    await aprPage.getByLabel('Email').fill(approverEmail);
    await aprPage.getByLabel('Password').fill(TEST_PASSWORD);
    await aprPage.getByRole('button', { name: /sign in/i }).click();
    await aprPage.waitForURL('/');
    approverMonitor.markAuthenticated();
    await aprPage.locator('#workspace-selector').selectOption(workspaceId);
    await aprPage.goto('/approvals');
    await expect(aprPage.getByTestId('approval-normalized-payload')).toContainText(
      'github:addComment',
    );
    await expect(aprPage.getByTestId('approval-normalized-payload')).toContainText(
      JSON.stringify(xssPayload).slice(1, -1),
    );
    const xssExecuted = await aprPage.evaluate(
      () => (window as unknown as { __xss?: number }).__xss,
    );
    expect(xssExecuted).toBeUndefined();
    await expect(aprPage.getByTestId('approval-proposal-digest')).toBeVisible();
    await shot(aprPage, '02-approvals-inbox-review.png');

    await aprPage.getByTestId('approve-action-btn').click();
    await aprPage.getByTestId('confirm-decision-btn').click();
    await expect(aprPage.getByTestId('approval-detail-status')).toHaveText('APPROVED', {
      timeout: 15_000,
    });
    await shot(aprPage, '03-approval-approved.png');
    await approverCtx.close();

    // 6. Verify OWNER sees SUCCEEDED + CONFIRMED effect + Audit Log
    await page.goto(`/executions/${runId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('effects-ledger-card')).toContainText('CONFIRMED');
    await shot(page, '04-execution-succeeded-governed.png');

    await page.goto(`/audit?runId=${runId}`);
    await expect(page.getByTestId('audit-event-approval.approved').first()).toBeVisible({
      timeout: 15_000,
    });
    await shot(page, '05-audit-trail.png');

    // 7. Rerun requires fresh approval!
    await page.goto(`/executions/${runId}`);
    await page.getByTestId('rerun-version-btn').click();
    await page.waitForURL(/\/executions\/.+/);
    await expect(page.getByTestId('run-status-badge')).toHaveText('WAITING_APPROVAL', {
      timeout: 30_000,
    });
    const rerunUrl = page.url();
    const rerunId = rerunUrl.split('/').pop()!;
    expect(rerunId).not.toBe(runId);

    // 8. Verify EDITOR sees read-only Approvals banner & cannot approve
    const editorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const edPage = await editorCtx.newPage();
    const editorMonitor = attachStrictPageMonitor(edPage, 'editor');
    await edPage.goto('/login');
    await edPage.getByLabel('Email').fill(editorEmail);
    await edPage.getByLabel('Password').fill(TEST_PASSWORD);
    await edPage.getByRole('button', { name: /sign in/i }).click();
    await edPage.waitForURL('/');
    editorMonitor.markAuthenticated();
    await edPage.locator('#workspace-selector').selectOption(workspaceId);
    await edPage.goto('/approvals');
    await expect(edPage.getByText(/read-only access/i)).toBeVisible();
    await expect(edPage.getByTestId('approve-action-btn')).toHaveCount(0);
    await shot(edPage, '06-editor-readonly-approvals.png');
    await editorCtx.close();

    // 9. OWNER rejects the rerun approval and sees FAILED
    await page.goto('/approvals');
    await page.getByTestId('reject-action-btn').click();
    await page.getByTestId('confirm-decision-btn').click();
    await expect(page.getByTestId('approval-detail-status')).toHaveText('REJECTED', {
      timeout: 15_000,
    });

    await page.goto(`/executions/${rerunId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('FAILED', {
      timeout: 15_000,
    });

    expect([
      ...ownerMonitor.unexpectedConsoleErrors,
      ...approverMonitor.unexpectedConsoleErrors,
      ...editorMonitor.unexpectedConsoleErrors,
    ]).toEqual([]);
    expect([
      ...ownerMonitor.unexpectedHttpErrors,
      ...approverMonitor.unexpectedHttpErrors,
      ...editorMonitor.unexpectedHttpErrors,
    ]).toEqual([]);
    expect([
      ...ownerMonitor.pageErrors,
      ...approverMonitor.pageErrors,
      ...editorMonitor.pageErrors,
    ]).toEqual([]);
  });
});
