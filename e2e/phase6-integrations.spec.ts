import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'phase6-screenshots');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = new URL(BASE_URL).origin;
const TEST_PASSWORD = 'Phase6E2ePassword!2026';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@flowforge-e2e.local`;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

function signGitHub(rawBody: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

test.describe.serial('Phase 6 Credentials, Webhooks, Schedules, Effects & Templates E2E', () => {
  const ownerEmail = uniqueEmail('p6-e2e-owner');
  const viewerEmail = uniqueEmail('p6-e2e-viewer');
  const ghSecret = 'fixture-gh-token-e2e-never-shown-in-ui';
  const slackSecret = 'flowforge-test-slack-e2e-never-shown';
  const webhookSecret = 'flowforge-test-webhook-e2e-signing-2026';

  test('verifies credential vault UI, RBAC, templates, signed webhooks, SSE execution, effects ledger, live-write gate, and mobile layout', async ({
    page,
    browser,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Register dedicated E2E OWNER
    await page.goto('/register');
    await page.getByLabel('Email').fill(ownerEmail);
    await page.getByLabel('Password').fill(TEST_PASSWORD);
    await page.getByLabel('Initial Workspace Name').fill('Phase 6 Integrations E2E');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL('/');

    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const meData = (await meRes.json()) as {
      csrfToken: string;
      workspaces: Array<{ id: string }>;
    };
    const workspaceId = meData.workspaces[0]!.id;
    const ownerCsrf = meData.csrfToken;

    // 2. Credentials vault page: create fixture GitHub token, Slack token, and GitHub webhook secret
    await page.goto('/credentials');
    await expect(page.getByRole('heading', { name: 'Credentials & Integrations' })).toBeVisible();

    // Create Fixture GitHub Token
    await page.getByLabel('Label').fill('GH Fixture E2E');
    await page.getByLabel('Credential Type').selectOption('GITHUB_TOKEN');
    await page.getByLabel('GitHub Token (write-only)').fill(ghSecret);
    await page.getByLabel('Allowed Repos (comma-separated)').fill('acme/platform');
    await page.getByRole('button', { name: /save credential/i }).click();
    await expect(page.getByText('GH Fixture E2E', { exact: true })).toBeVisible();

    // Plaintext secret must never appear in page HTML or localStorage
    const bodyText1 = await page.textContent('body');
    expect(bodyText1).not.toContain(ghSecret);
    const storageDump = await page.evaluate(() => JSON.stringify(window.localStorage));
    expect(storageDump).not.toContain(ghSecret);

    // Test fixture credential
    await page
      .getByRole('button', { name: /^test$/i })
      .first()
      .click();
    await expect(page.getByText(/fixture · connected/i)).toBeVisible();
    await shot(page, '01-credentials-vault.png');

    // Create Fixture Slack Bot Token
    await page.getByLabel('Label').fill('Slack Fixture E2E');
    await page.getByLabel('Credential Type').selectOption('SLACK_BOT_TOKEN');
    await page.getByLabel('Slack Bot Token (write-only)').fill(slackSecret);
    await page.getByLabel('Allowed Channels (comma-separated)').fill('#engineering');
    await page.getByRole('button', { name: /save credential/i }).click();
    await expect(page.getByText('Slack Fixture E2E', { exact: true })).toBeVisible();

    // Create Webhook Signing Secret
    await page.getByLabel('Label').fill('GH Webhook E2E');
    await page.getByLabel('Credential Type').selectOption('GITHUB_WEBHOOK_SECRET');
    await page.getByLabel('Webhook Signing Secret').fill(webhookSecret);
    await page.getByLabel('Allowed Repos (comma-separated)').fill('acme/platform');
    await page.getByRole('button', { name: /save credential/i }).click();
    await expect(page.getByText('GH Webhook E2E', { exact: true })).toBeVisible();

    // Fetch created credential IDs via safe OWNER list endpoint
    const credsRes = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
    );
    const credsData = (await credsRes.json()) as {
      credentials: Array<{ id: string; label: string; type: string }>;
    };
    expect(JSON.stringify(credsData)).not.toContain(ghSecret);
    expect(JSON.stringify(credsData)).not.toContain(slackSecret);
    expect(JSON.stringify(credsData)).not.toContain(webhookSecret);

    const ghCredId = credsData.credentials.find((c) => c.label === 'GH Fixture E2E')!.id;
    const slackCredId = credsData.credentials.find((c) => c.label === 'Slack Fixture E2E')!.id;
    const whCredId = credsData.credentials.find((c) => c.label === 'GH Webhook E2E')!.id;

    // 3. Create workflow from template via /workflows UI
    await page.goto('/workflows');
    await expect(page.getByText('Create from Template')).toBeVisible();
    await shot(page, '02-workflow-templates.png');

    await page.getByTestId('template-github-issue-triage-fixture-action').click();
    await page.waitForURL(/\/workflows\/[0-9a-f-]+$/);
    const triageWorkflowId = page.url().split('/').pop()!;

    // Update draft with valid fixture credential references and publish
    const wfGetRes = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${triageWorkflowId}`,
    );
    const wfData = (await wfGetRes.json()) as {
      draftRevision: number;
      draftDefinition: {
        nodes: Array<{ id: string; type: string; config: Record<string, unknown> }>;
      };
    };
    const updatedNodes = wfData.draftDefinition.nodes.map((node) => {
      if (node.type === 'webhookTrigger') {
        return { ...node, config: { ...node.config, credentialRef: whCredId } };
      }
      if (node.type === 'githubRead' || node.type === 'githubAction') {
        return {
          ...node,
          config: { ...node.config, owner: 'acme', repo: 'platform', credentialRef: ghCredId },
        };
      }
      if (node.type === 'slackNotify') {
        return {
          ...node,
          config: { ...node.config, channel: '#engineering', credentialRef: slackCredId },
        };
      }
      return node;
    });

    const patchRes = await page.request.patch(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${triageWorkflowId}`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          expectedDraftRevision: wfData.draftRevision,
          draftDefinition: { ...wfData.draftDefinition, nodes: updatedNodes },
        },
      },
    );
    expect(patchRes.ok()).toBeTruthy();
    const patchedWf = (await patchRes.json()) as { draftRevision: number };

    const pubRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${triageWorkflowId}/publish`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: patchedWf.draftRevision },
      },
    );
    expect(pubRes.ok()).toBeTruthy();
    const published = (await pubRes.json()) as { version: { id: string } };

    // Bind webhook trigger through API and inspect in Triggers UI modal
    const trigRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${triageWorkflowId}/triggers`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          type: 'WEBHOOK',
          name: 'E2E GH Issues Hook',
          workflowVersionId: published.version.id,
          credentialId: whCredId,
          config: { source: 'github', events: ['issues'], repository: 'acme/platform' },
        },
      },
    );
    expect(trigRes.ok()).toBeTruthy();

    await page.reload();
    await page.getByTestId('triggers-btn').click();
    await expect(page.getByText('E2E GH Issues Hook')).toBeVisible();
    await shot(page, '03-triggers-modal.png');
    await page.getByRole('button', { name: /close triggers/i }).click();

    // 4. Send signed GitHub webhook -> creates run -> observe live SSE & External Effects ledger
    const rawWebhook = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/platform' },
      issue: {
        number: 17,
        title: 'Investigate queue delay',
        state: 'open',
        labels: [{ name: 'critical' }],
      },
      sender: { login: 'octocat' },
    });
    const deliveryId = `e2e-deliv-${Date.now()}`;
    const whIngest = await page.request.post(`${BASE_URL}/api/v1/webhooks/github/${whCredId}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'issues',
        'X-GitHub-Delivery': deliveryId,
        'X-Hub-Signature-256': signGitHub(rawWebhook, webhookSecret),
      },
      data: rawWebhook,
    });
    expect(whIngest.status()).toBe(202);
    const ingestBody = (await whIngest.json()) as { runIds: string[] };
    expect(ingestBody.runIds).toHaveLength(1);
    const webhookRunId = ingestBody.runIds[0]!;

    // Duplicate delivery suppressed
    const dupIngest = await page.request.post(`${BASE_URL}/api/v1/webhooks/github/${whCredId}`, {
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'issues',
        'X-GitHub-Delivery': deliveryId,
        'X-Hub-Signature-256': signGitHub(rawWebhook, webhookSecret),
      },
      data: rawWebhook,
    });
    expect(dupIngest.status()).toBe(200);
    const dupBody = (await dupIngest.json()) as { status: string };
    expect(dupBody.status).toBe('duplicate');

    await page.goto(`/executions/${webhookRunId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('effects-ledger-card')).toBeVisible();
    await expect(page.getByTestId('effects-ledger-card')).toContainText('CONFIRMED');
    await expect(page.getByText('WEBHOOK', { exact: false }).first()).toBeVisible();
    await shot(page, '04-webhook-execution-detail.png');

    // Verify live-write approval gate returns 422 for non-fixture external write credentials
    const liveCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          type: 'GITHUB_TOKEN',
          label: 'Live GH Gate E2E',
          isFixture: false,
          metadata: { allowedRepos: ['acme/platform'] },
          secret: { token: 'flowforge-test-live-gate-e2e-placeholder' },
        },
      },
    );
    expect(liveCredRes.status()).toBe(201);
    const liveCred = (await liveCredRes.json()) as { id: string };

    const gateWfRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          name: 'E2E Live Write Gate',
          draftDefinition: {
            schemaVersion: 1,
            nodes: [
              { id: 'start', type: 'manualTrigger', config: {} },
              {
                id: 'comment',
                type: 'githubAction',
                config: {
                  operation: 'addComment',
                  owner: 'acme',
                  repo: 'platform',
                  issueNumber: 1,
                  commentBody: 'Blocked live write',
                  credentialRef: liveCred.id,
                },
              },
              { id: 'end', type: 'output', config: {} },
            ],
            edges: [
              { from: 'start', to: 'comment', port: 'default' },
              { from: 'comment', to: 'end', port: 'default' },
            ],
          },
        },
      },
    );
    expect(gateWfRes.status()).toBe(201);
    const gateWf = (await gateWfRes.json()) as { id: string; draftRevision: number };
    const gatePubRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${gateWf.id}/publish`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: gateWf.draftRevision },
      },
    );
    expect(gatePubRes.status()).toBe(201);
    const gateRunRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${gateWf.id}/runs`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { input: {} },
      },
    );
    expect(gateRunRes.status()).toBe(422);
    expect(await gateRunRes.text()).toContain('LIVE_WRITE_APPROVAL_REQUIRED');

    // Mobile responsive check on /credentials
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/credentials');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
    await shot(page, '05-credentials-mobile.png');

    // 5. Register VIEWER account and verify credentials management is denied
    const viewerCtx = await browser.newContext();
    const viewerPage = await viewerCtx.newPage();
    await viewerPage.goto(`${BASE_URL}/register`);
    await viewerPage.getByLabel('Email').fill(viewerEmail);
    await viewerPage.getByLabel('Password').fill(TEST_PASSWORD);
    await viewerPage.getByLabel('Initial Workspace Name').fill('Viewer Temp WS');
    await viewerPage.getByRole('button', { name: /create account/i }).click();
    await viewerPage.waitForURL('/');

    await page.request.post(`${BASE_URL}/api/v1/workspaces/${workspaceId}/members`, {
      headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
      data: { email: viewerEmail, role: 'VIEWER' },
    });

    const viewerCredRes = await viewerPage.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
    );
    expect(viewerCredRes.status()).toBe(403);
    await viewerCtx.close();

    // Confirm zero unexpected console errors on OWNER page
    // (Allow the initial unauthenticated /api/v1/auth/me 401 probe on /register.)
    const fatalConsole = consoleErrors.filter((msg) => !msg.includes('401'));
    expect(fatalConsole).toEqual([]);
  });
});
