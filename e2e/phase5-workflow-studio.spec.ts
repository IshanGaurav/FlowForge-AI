import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'phase5-screenshots');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = new URL(BASE_URL).origin;
const TEST_PASSWORD = 'Phase5E2ePassword!2026';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@flowforge-e2e.local`;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

test.describe.serial('Phase 5 Visual Workflow Studio & Real-Time SSE E2E', () => {
  const ownerEmail = uniqueEmail('p5-e2e-owner');
  const viewerEmail = uniqueEmail('p5-e2e-viewer');
  let workspaceId = '';
  let workflowId = '';
  let run1Id = '';
  let consoleErrors: string[] = [];
  let expected409Count = 0;
  let expectedAbortCount = 0;

  test.beforeEach(async ({ page }) => {
    consoleErrors = [];
    expected409Count = 0;
    expectedAbortCount = 0;
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
  });

  test('covers full visual builder, layout persistence, validation, publish, live SSE, historical v1 graph, viewer RBAC, and mobile overflow', async ({
    page,
    browser,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Register dedicated E2E OWNER account through UI
    await page.goto('/register');
    await page.getByLabel('Email').fill(ownerEmail);
    await page.getByLabel('Password').fill(TEST_PASSWORD);
    await page.getByLabel('Initial Workspace Name').fill('Phase 5 Studio E2E');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL('/');
    await expect(page.getByLabel('Workspace', { exact: true })).toContainText('Phase 5 Studio E2E');

    // Capture workspace ID & verify no secrets in localStorage
    const storageKeys = await page.evaluate(() => Object.keys(window.localStorage));
    for (const key of storageKeys) {
      expect(key.toLowerCase()).not.toContain('session');
      expect(key.toLowerCase()).not.toContain('csrf');
      expect(key.toLowerCase()).not.toContain('token');
    }
    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const meData = (await meRes.json()) as {
      csrfToken: string;
      workspaces: Array<{ id: string; name: string }>;
    };
    workspaceId = meData.workspaces[0]!.id;
    const ownerCsrf = meData.csrfToken;

    // 2. Dashboard renders real DB metrics + live infrastructure health + original favicon
    await expect(page.getByText('Infrastructure Health')).toBeVisible();
    await expect(page.getByText('Recent Execution Activity')).toBeVisible();
    const iconRes = await page.request.get(`${BASE_URL}/icon.svg`);
    expect(iconRes.ok()).toBeTruthy();
    await shot(page, '01-dashboard.png');

    // 3. Create workflow from /workflows -> lands directly in Visual Workflow Studio
    await page.goto('/workflows');
    await page.getByLabel('Name').fill('Conditional Severity Pipeline');
    await page.getByLabel('Description (optional)').fill('Phase 5 visual studio E2E workflow');
    await page.getByRole('button', { name: /create workflow/i }).click();
    await page.waitForURL(/\/workflows\/[0-9a-f-]+$/);
    workflowId = page.url().split('/').pop()!;
    await expect(page.getByTestId('workflow-canvas')).toBeVisible();

    // 4. Add nodes from searchable palette & configure via JSON drawer for deterministic branching DAG
    await page.getByLabel('Search node palette').fill('condition');
    await expect(page.getByTestId('palette-add-condition')).toBeVisible();
    await page.getByTestId('palette-add-condition').click();
    await expect(page.getByTestId('unsaved-indicator')).toBeVisible();
    await page.getByLabel('Search node palette').fill('');

    // Open JSON drawer and apply a clean deterministic true/false branching + join DAG
    await page.getByRole('button', { name: /^JSON$/i }).click();
    const branchDefV1 = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: { description: 'Manual start' } },
        {
          id: 'check_sev',
          type: 'condition',
          label: 'Is Critical?',
          config: { field: 'input.severity', operator: 'equals', value: 'high' },
        },
        {
          id: 'high_path',
          type: 'transform',
          label: 'Escalate Payload',
          config: { fields: { route: 'escalate', severity: '$input.severity' } },
        },
        {
          id: 'low_path',
          type: 'transform',
          label: 'Standard Payload',
          config: { fields: { route: 'standard', severity: '$input.severity' } },
        },
        {
          id: 'merge',
          type: 'join',
          label: 'Join Branches',
          config: { strategy: 'waitForAllActive' },
        },
        { id: 'done', type: 'output', label: 'Final Output', config: { label: 'decision' } },
      ],
      edges: [
        { from: 'start', to: 'check_sev', port: 'default' },
        { from: 'check_sev', to: 'high_path', port: 'true' },
        { from: 'check_sev', to: 'low_path', port: 'false' },
        { from: 'high_path', to: 'merge', port: 'default' },
        { from: 'low_path', to: 'merge', port: 'default' },
        { from: 'merge', to: 'done', port: 'default' },
      ],
    };
    await page.getByLabel('Canonical workflow JSON').fill(JSON.stringify(branchDefV1, null, 2));
    await page.getByRole('button', { name: /apply json to canvas/i }).click();
    await page.getByRole('button', { name: /layout/i }).click();
    await expect(page.getByText('Valid Publishable DAG')).toBeVisible();
    await expect(page.getByText('Executable now')).toBeVisible();

    // 5. Save draft and verify persistence after full page reload
    await page.getByTestId('save-draft-btn').click();
    await expect(page.getByText(/Saved draft revision/i)).toBeVisible();
    await shot(page, '02-visual-editor-v1.png');

    await page.reload();
    await expect(page.getByTestId('canvas-node-check_sev')).toBeVisible();
    await expect(page.getByTestId('canvas-node-merge')).toBeVisible();

    // 6. Publish v1
    await page.getByTestId('publish-workflow-btn').click();
    await expect(page.getByText(/Published immutable version v1/i)).toBeVisible();

    // 7. Run v1 with TRUE branch input (`severity: "high"`) and watch live SSE converge to SUCCEEDED
    await page.getByTestId('run-workflow-btn').click();
    await page
      .getByLabel('Execution Input (JSON object)')
      .fill(JSON.stringify({ severity: 'high' }));
    await page.getByRole('button', { name: /start execution/i }).click();
    await page.waitForURL(/\/executions\/[0-9a-f-]+$/);
    run1Id = page.url().split('/').pop()!;
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED', { timeout: 25_000 });
    await expect(page.getByTestId('exec-node-high_path')).toHaveAttribute(
      'data-status',
      'SUCCEEDED',
    );
    await expect(page.getByTestId('exec-node-low_path')).toHaveAttribute('data-status', 'SKIPPED');
    await page.getByTestId('exec-node-high_path').click();
    await expect(page.getByTestId('execution-node-inspector')).toContainText('escalate');
    await shot(page, '03-execution-graph-live.png');

    // 8. Run v1 with FALSE branch input (`severity: "low"`), abort first SSE request to verify
    // automatic reconnection through the actual Next.js proxy with zero duplicates or gaps.
    const runFalseRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/runs`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { input: { severity: 'low' } },
      },
    );
    expect(runFalseRes.status()).toBe(202);
    const runFalseId = ((await runFalseRes.json()) as { run: { id: string } }).run.id;

    let sseAttempts = 0;
    const streamGlob = '**/api/v1/workspaces/*/runs/*/events/stream*';
    await page.route(streamGlob, async (route) => {
      sseAttempts += 1;
      if (sseAttempts === 1) {
        expectedAbortCount += 1;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.goto(`/executions/${runFalseId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED', { timeout: 25_000 });
    await expect(page.getByTestId('sse-status-badge')).toHaveText(/Stream Closed/i, {
      timeout: 15_000,
    });
    await expect(page.getByTestId('exec-node-low_path')).toHaveAttribute(
      'data-status',
      'SUCCEEDED',
    );
    await expect(page.getByTestId('exec-node-high_path')).toHaveAttribute('data-status', 'SKIPPED');
    await page.unroute(streamGlob);

    // Verify rendered event sequence numbers are strictly contiguous [1..N] with zero duplicates
    const seqNumbers = await page.evaluate(() => {
      const graph = document.querySelector('[data-testid="execution-graph"]');
      const spans = Array.from(document.querySelectorAll('span')).filter(
        (s) =>
          (!graph || !graph.contains(s)) &&
          s.classList.contains('text-[#f59e0b]') &&
          /^#\d+$/.test(s.textContent?.trim() ?? ''),
      );
      return spans.map((s) => Number(s.textContent!.trim().slice(1)));
    });
    expect(seqNumbers.length).toBeGreaterThanOrEqual(5);
    const expectedContiguous = Array.from({ length: seqNumbers.length }, (_v, i) => i + 1);
    expect(seqNumbers).toEqual(expectedContiguous);

    // 8b. Verify Next.js same-origin proxy honors Last-Event-ID over afterSeq=0 & returns unbuffered headers
    const state = await page.context().storageState();
    const sessionCookie = state.cookies.find((c) => c.name === 'ff_session');
    expect(sessionCookie).toBeTruthy();
    const proxyRes = await new Promise<{
      statusCode: number;
      cacheControl: string | undefined;
      contentType: string | undefined;
      ids: number[];
    }>((resolve, reject) => {
      const proxyUrl = new URL(
        `/api/v1/workspaces/${workspaceId}/runs/${runFalseId}/events/stream?afterSeq=0`,
        BASE_URL,
      );
      const req = http.request(
        {
          hostname: proxyUrl.hostname,
          port: proxyUrl.port,
          path: proxyUrl.pathname + proxyUrl.search,
          method: 'GET',
          headers: {
            Cookie: `ff_session=${sessionCookie!.value}`,
            'Last-Event-ID': '2',
          },
        },
        (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
          });
          res.on('end', () => {
            const ids = Array.from(buf.matchAll(/^id:\s*(\d+)$/gm)).map((m) => Number(m[1]));
            resolve({
              statusCode: res.statusCode ?? 0,
              cacheControl: res.headers['cache-control'],
              contentType: res.headers['content-type'],
              ids,
            });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(proxyRes.statusCode).toBe(200);
    expect(proxyRes.contentType).toContain('text/event-stream');
    expect(proxyRes.cacheControl).toContain('no-cache');
    expect(proxyRes.ids.length).toBeGreaterThanOrEqual(1);
    expect(proxyRes.ids[0]).toBe(3);

    // 9. Update draft to v2 (different node ID `tx_v2`) and publish v2 -> confirm run1 STILL renders v1 graph!
    const branchDefV2 = {
      schemaVersion: 1,
      nodes: [
        { id: 'start', type: 'manualTrigger', config: { description: 'v2' } },
        { id: 'tx_v2', type: 'transform', label: 'V2 Transform', config: { fields: { ver: '2' } } },
        { id: 'done', type: 'output', label: 'V2 Output', config: {} },
      ],
      edges: [
        { from: 'start', to: 'tx_v2', port: 'default' },
        { from: 'tx_v2', to: 'done', port: 'default' },
      ],
    };
    const wfLatest = (await (
      await page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
    ).json()) as { draftRevision: number };
    await page.request.patch(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: wfLatest.draftRevision, draftDefinition: branchDefV2 },
      },
    );
    const wfAfter = (await (
      await page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
    ).json()) as { draftRevision: number };
    await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: wfAfter.draftRevision },
      },
    );

    await page.goto(`/executions/${run1Id}`);
    await expect(page.getByTestId('exec-node-check_sev')).toBeVisible();
    await expect(page.getByTestId('exec-node-tx_v2')).toHaveCount(0);

    // 10. Version history modal shows v2 & v1 immutable snapshots + Restore-as-Draft immutability
    const versionsBefore = (await (
      await page.request.get(
        `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions`,
      )
    ).json()) as { versions: Array<{ version: number; digest: string; definition: unknown }> };
    const v1Before = versionsBefore.versions.find((v) => v.version === 1)!;
    const v2Before = versionsBefore.versions.find((v) => v.version === 2)!;

    await page.goto(`/workflows/${workflowId}`);
    await page.getByRole('button', { name: /versions \(2\)/i }).click();
    await expect(page.getByRole('dialog', { name: /published version history/i })).toBeVisible();
    await shot(page, '04-version-history-modal.png');
    await page.getByRole('button', { name: /^v1\b/i }).click();
    await page.getByRole('button', { name: /restore as draft/i }).click();
    await expect(page.getByTestId('unsaved-indicator')).toBeVisible();
    await page.getByTestId('save-draft-btn').click();
    await expect(page.getByText(/Saved draft revision/i)).toBeVisible();

    const versionsAfter = (await (
      await page.request.get(
        `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions`,
      )
    ).json()) as { versions: Array<{ version: number; digest: string; definition: unknown }> };
    expect(versionsAfter.versions.find((v) => v.version === 1)).toEqual(v1Before);
    expect(versionsAfter.versions.find((v) => v.version === 2)).toEqual(v2Before);

    // 10b. Editor UI HTTP 409 conflict handling & Reload Latest recovery
    const revBeforeConflict = (await (
      await page.request.get(`${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`)
    ).json()) as { draftRevision: number };
    await page.request.patch(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          expectedDraftRevision: revBeforeConflict.draftRevision,
          description: 'External update',
        },
      },
    );
    await page.getByLabel('Workflow description').fill('Conflicting local update');
    expected409Count += 1;
    await page.getByTestId('save-draft-btn').click();
    await expect(page.getByText(/Conflict detected/i)).toBeVisible();
    await page.getByRole('button', { name: /reload latest/i }).click();
    await expect(page.getByLabel('Workflow description')).toHaveValue('External update');

    // 11. Filtered workflows list & executions list (incl. searchable workflow filter)
    await page.goto('/workflows');
    await page.getByLabel('Status', { exact: true }).selectOption('published');
    await expect(page.getByText('Conditional Severity Pipeline')).toBeVisible();
    await page.goto('/executions');
    await page.getByLabel('Search workflow filter').fill('Conditional Severity');
    await expect(page.getByLabel('Filter executions by workflow')).toContainText(
      'Conditional Severity Pipeline',
    );
    await page.getByLabel('Filter executions by status').selectOption('SUCCEEDED');
    await expect(
      page.getByRole('cell', { name: /Conditional Severity Pipeline/i }).first(),
    ).toBeVisible();
    await shot(page, '05-executions-list.png');

    // 12. Mobile 390x844 overflow check on execution detail
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/executions/${run1Id}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED');
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(1);
    await shot(page, '06-mobile-execution-detail.png');

    // 13. Register separate VIEWER user, add to owner's workspace, verify read-only studio UI
    const viewerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const viewerPage = await viewerCtx.newPage();
    await viewerPage.goto('/register');
    await viewerPage.getByLabel('Email').fill(viewerEmail);
    await viewerPage.getByLabel('Password').fill(TEST_PASSWORD);
    await viewerPage.getByLabel('Initial Workspace Name').fill('Viewer Personal WS');
    await viewerPage.getByRole('button', { name: /create account/i }).click();
    await viewerPage.waitForURL('/');

    const addMemRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/members`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { email: viewerEmail, role: 'VIEWER' },
      },
    );
    expect(addMemRes.status()).toBe(201);

    await viewerPage.reload();
    await viewerPage.getByLabel('Workspace', { exact: true }).selectOption(workspaceId);
    await viewerPage.goto(`/workflows/${workflowId}`);
    await expect(viewerPage.getByText('Read-only view (role: VIEWER).')).toBeVisible();
    await expect(viewerPage.getByTestId('save-draft-btn')).toHaveCount(0);

    // 13b. Promote member to APPROVER and verify read-only studio UI
    const memberInfo = (await addMemRes.json()) as { userId: string };
    const rolePatch = await page.request.patch(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/members/${memberInfo.userId}`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { role: 'APPROVER' },
      },
    );
    expect(rolePatch.status()).toBe(200);
    await viewerPage.reload();
    await expect(viewerPage.getByText('Read-only view (role: APPROVER).')).toBeVisible();
    await expect(viewerPage.getByTestId('save-draft-btn')).toHaveCount(0);
    await viewerCtx.close();

    // 13c. Archive workflow -> verify read-only UI and HTTP 409 on API PATCH
    const archiveRes = await page.request.delete(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
      { headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf } },
    );
    expect(archiveRes.status()).toBe(200);
    await page.goto(`/workflows/${workflowId}`);
    await expect(page.getByText(/archived workflow/i)).toBeVisible();
    await expect(page.getByTestId('save-draft-btn')).toHaveCount(0);
    const archivedPatch = await page.request.patch(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: 1, description: 'Should fail' },
      },
    );
    expect(archivedPatch.status()).toBe(409);

    // 14. Sign out and verify auth guard
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await page.getByRole('button', { name: /sign out/i }).click();
    await page.waitForURL('/login');
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
    await shot(page, '07-signed-out.png');

    // Confirm no unexpected browser console errors occurred during E2E
    // (Allow the 1 intentional aborted SSE stream error and the 1 intentional UI 409 conflict test.)
    let remaining409 = expected409Count;
    let remainingAbort = expectedAbortCount;
    const fatalConsole = consoleErrors.filter((msg) => {
      if (msg.includes('favicon') || msg.includes('401')) return false;
      if (msg.includes('409 (Conflict)') && remaining409 > 0) {
        remaining409 -= 1;
        return false;
      }
      if (msg.includes('ERR_FAILED') && remainingAbort > 0) {
        remainingAbort -= 1;
        return false;
      }
      return true;
    });
    expect(fatalConsole).toEqual([]);
  });
});
