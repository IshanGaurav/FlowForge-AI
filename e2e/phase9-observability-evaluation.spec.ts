import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'phase9-screenshots');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = new URL(BASE_URL).origin;
const TEST_PASSWORD = 'Phase9E2ePassword!2026';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@flowforge-e2e.local`;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

interface StrictPageMonitor {
  readonly unexpectedConsoleErrors: string[];
  readonly unexpectedHttpErrors: string[];
  readonly pageErrors: string[];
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
    if (isMatchedUnauthMeConsole) return;
    unexpectedConsoleErrors.push(`[${label}] ${text}`);
  });

  return {
    unexpectedConsoleErrors,
    unexpectedHttpErrors,
    pageErrors,
    markAuthenticated() {
      authenticated = true;
    },
  };
}

test.describe.serial('Phase 9 Workspace Observability & Offline AI Evaluation E2E', () => {
  test('renders DB-backed metrics matching API, separates mock vs live AI usage, shows v2/v1 offline evals with NOT VERIFIED disclaimer, switches windows, and isolates empty workspace', async ({
    page,
  }) => {
    const monitor = attachStrictPageMonitor(page, 'phase9-owner');
    const ownerEmail = uniqueEmail('p9-e2e-owner');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/register');
    await page.getByLabel('Email').fill(ownerEmail);
    await page.getByLabel('Password').fill(TEST_PASSWORD);
    await page.getByLabel('Initial Workspace Name').fill('Phase 9 Obs E2E');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL('/');
    monitor.markAuthenticated();

    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const me = (await meRes.json()) as {
      csrfToken: string;
      workspaces: Array<{ id: string; name: string }>;
    };
    const workspaceId = me.workspaces[0]!.id;
    const csrf = me.csrfToken;

    // 1. Succeeded deterministic workflow
    const wfOkRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf },
        data: {
          name: 'P9 Deterministic Success',
          description: 'Simple manual -> transform -> output',
          draftDefinition: {
            schemaVersion: 1,
            nodes: [
              { id: 'trigger', type: 'manualTrigger', config: {} },
              {
                id: 'tx',
                type: 'transform',
                config: {
                  fields: { ok: true, msg: '$input.probe' },
                },
              },
              { id: 'out', type: 'output', config: { label: 'result' } },
            ],
            edges: [
              { from: 'trigger', to: 'tx', port: 'default' },
              { from: 'tx', to: 'out', port: 'default' },
            ],
          },
        },
      },
    );
    expect(wfOkRes.status()).toBe(201);
    const wfOk = (await wfOkRes.json()) as { id: string };
    const pubOk = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfOk.id}/publish`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { expectedDraftRevision: 1 } },
    );
    expect(pubOk.status()).toBe(201);
    const runOkRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfOk.id}/runs`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { input: { probe: 'ok' } } },
    );
    expect(runOkRes.status()).toBe(202);
    const runOk = ((await runOkRes.json()) as { run: { id: string } }).run;

    // 2. Failing workflow (unsafe data path triggers permanent failure)
    const wfFailRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf },
        data: {
          name: 'P9 Deterministic Failure',
          description: 'Fails on forbidden prototype key',
          draftDefinition: {
            schemaVersion: 1,
            nodes: [
              { id: 'trigger', type: 'manualTrigger', config: {} },
              {
                id: 'bad',
                type: 'transform',
                config: {
                  fields: { bad: '$input.__proto__.polluted' },
                },
              },
              { id: 'out', type: 'output', config: { label: 'done' } },
            ],
            edges: [
              { from: 'trigger', to: 'bad', port: 'default' },
              { from: 'bad', to: 'out', port: 'default' },
            ],
          },
        },
      },
    );
    expect(wfFailRes.status()).toBe(201);
    const wfFail = (await wfFailRes.json()) as { id: string };
    const pubFail = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfFail.id}/publish`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { expectedDraftRevision: 1 } },
    );
    expect(pubFail.status()).toBe(201);
    const runFailRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfFail.id}/runs`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { input: {} } },
    );
    expect(runFailRes.status()).toBe(202);
    const runFail = ((await runFailRes.json()) as { run: { id: string } }).run;

    // 3. Create fixture GitHub credential + approval-waiting workflow
    const ghCredRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/credentials`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf },
        data: {
          type: 'GITHUB_TOKEN',
          label: 'P9 E2E GitHub Fixture',
          isFixture: true,
          metadata: { allowedRepos: ['flowforge-demo/ops-sandbox'] },
          secret: { token: 'flowforge-test-p9-e2e-gh-fixture' },
        },
      },
    );
    expect(ghCredRes.status()).toBe(201);
    const ghCredId = ((await ghCredRes.json()) as { id: string }).id;

    const wfApprRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf },
        data: {
          name: 'P9 Approval Pause',
          description: 'Waits for human approval',
          draftDefinition: {
            schemaVersion: 1,
            nodes: [
              { id: 'trigger', type: 'manualTrigger', config: {} },
              {
                id: 'gate',
                type: 'humanApproval',
                config: {
                  targetActionNodeId: 'gh',
                  summary: 'Review outbound comment before posting',
                  expiryMinutes: 60,
                  rejectionBehavior: 'fail_run',
                },
              },
              {
                id: 'gh',
                type: 'githubAction',
                config: {
                  credentialRef: ghCredId,
                  operation: 'addComment',
                  owner: 'flowforge-demo',
                  repo: 'ops-sandbox',
                  issueNumber: 7,
                  commentBody: 'Checked issue',
                },
              },
              { id: 'out', type: 'output', config: { label: 'done' } },
            ],
            edges: [
              { from: 'trigger', to: 'gate', port: 'default' },
              { from: 'gate', to: 'gh', port: 'default' },
              { from: 'gh', to: 'out', port: 'default' },
            ],
          },
        },
      },
    );
    expect(wfApprRes.status()).toBe(201);
    const wfAppr = (await wfApprRes.json()) as { id: string };
    const pubAppr = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfAppr.id}/publish`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { expectedDraftRevision: 1 } },
    );
    expect(pubAppr.status()).toBe(201);
    const runApprRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${wfAppr.id}/runs`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf }, data: { input: {} } },
    );
    expect(runApprRes.status()).toBe(202);
    const runAppr = ((await runApprRes.json()) as { run: { id: string } }).run;

    // Poll until all 3 runs reach expected states via worker + scheduler
    await expect
      .poll(
        async () => {
          const [r1, r2, r3] = await Promise.all([
            page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/runs/${runOk.id}`),
            page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/runs/${runFail.id}`),
            page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/runs/${runAppr.id}`),
          ]);
          const [b1, b2, b3] = (await Promise.all([r1.json(), r2.json(), r3.json()])) as Array<{
            status: string;
          }>;
          return `${b1.status}|${b2.status}|${b3.status}`;
        },
        { timeout: 30_000, intervals: [500] },
      )
      .toBe('SUCCEEDED|FAILED|WAITING_APPROVAL');

    // Fetch authoritative summary from API to cross-check UI
    const summaryRes = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/observability/summary?window=24h`,
    );
    expect(summaryRes.status()).toBe(200);
    const summary = (await summaryRes.json()) as {
      executions: {
        total: number;
        succeeded: number;
        failed: number;
        completed: number;
        successRate: number | null;
      };
      governance: { pendingApprovals: number };
    };
    expect(summary.executions.total).toBe(3);
    expect(summary.executions.succeeded).toBe(1);
    expect(summary.executions.failed).toBe(1);
    expect(summary.governance.pendingApprovals).toBe(1);

    // Open /observability UI
    await page.goto('/observability');
    await expect(page.getByTestId('obs-total-runs')).toHaveText(String(summary.executions.total));
    await expect(page.getByTestId('obs-succeeded-runs')).toHaveText(
      String(summary.executions.succeeded),
    );
    await expect(page.getByTestId('obs-failed-runs')).toHaveText(String(summary.executions.failed));
    await expect(page.getByTestId('obs-pending-approvals')).toContainText(
      `${summary.governance.pendingApprovals} pending`,
    );
    await expect(page.getByTestId('obs-success-rate')).toHaveText(
      `${((summary.executions.successRate ?? 0) * 100).toFixed(1)}%`,
    );
    await expect(page.getByTestId('obs-ai-mock-usage')).toContainText('Mock Provider Activity');
    // Verify throughput bar renders visually with real non-zero height (including single-bucket data).
    const bar = page.getByTestId('obs-throughput-bar').first();
    await expect(bar).toBeVisible();
    const barBox = await bar.boundingBox();
    expect(barBox?.height ?? 0).toBeGreaterThan(10);
    // Verify global /api/v1/metrics is blocked through the Next.js same-origin web proxy.
    const proxyMetricsRes = await page.request.get(`${BASE_URL}/api/v1/metrics`);
    expect(proxyMetricsRes.status()).toBe(403);
    await shot(page, 'observability-overview.png');

    // Switch time windows cleanly
    for (const w of ['1h', '7d', '30d', '24h'] as const) {
      await page.getByTestId(`obs-window-${w}`).click();
      await expect(page.getByTestId(`obs-window-${w}`)).toHaveAttribute('aria-pressed', 'true');
    }

    // Verify Offline AI Evaluation section (v2.0.0 then v1.0.0)
    const evalSection = page.getByTestId('obs-eval-section');
    await evalSection.scrollIntoViewIfNeeded();
    await expect(evalSection).toContainText('LIVE MODEL QUALITY: NOT VERIFIED');
    await expect(page.getByTestId('eval-accuracy')).toHaveText('52.8%');
    await shot(page, 'observability-evaluation.png');

    await page.getByTestId('eval-dataset-v1').click();
    await expect(page.getByTestId('eval-accuracy')).toHaveText('96.0%');

    // Create a second EMPTY workspace and switch to it via API/UI to verify isolation + empty state
    const wsEmptyRes = await page.request.post(`${BASE_URL}/api/v1/workspaces`, {
      headers: { Origin: ORIGIN, 'X-CSRF-Token': csrf },
      data: { name: 'Phase 9 Empty Workspace' },
    });
    expect(wsEmptyRes.status()).toBe(201);
    const wsEmpty = (await wsEmptyRes.json()) as { id: string };

    // Verify empty workspace API has zero cross-workspace leakage
    const emptySummaryRes = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${wsEmpty.id}/observability/summary?window=24h`,
    );
    expect(emptySummaryRes.status()).toBe(200);
    const emptySummary = (await emptySummaryRes.json()) as {
      executions: { total: number; successRate: number | null };
      aiUsage: { mockRequests: number };
    };
    expect(emptySummary.executions.total).toBe(0);
    expect(emptySummary.executions.successRate).toBeNull();
    expect(emptySummary.aiUsage.mockRequests).toBe(0);

    // Switch active workspace via localStorage preference and reload /observability
    await page.evaluate((id) => {
      localStorage.setItem('ff_active_workspace_id', id);
    }, wsEmpty.id);
    await page.goto('/observability');
    await expect(page.getByTestId('obs-total-runs')).toHaveText('0');
    await expect(page.getByTestId('obs-success-rate')).toHaveText('—');
    await expect(page.getByTestId('obs-empty-state')).toBeVisible();
    await shot(page, 'observability-empty.png');

    expect(monitor.pageErrors).toEqual([]);
    expect(monitor.unexpectedHttpErrors).toEqual([]);
    expect(monitor.unexpectedConsoleErrors).toEqual([]);
  });
});
