import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'phase7-screenshots');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const ORIGIN = new URL(BASE_URL).origin;
const TEST_PASSWORD = 'Phase7E2ePassword!2026';

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@flowforge-e2e.local`;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

test.describe.serial('Phase 7 Agentic AI Runtime, MCP, Policy & Usage E2E', () => {
  const ownerEmail = uniqueEmail('p7-e2e-owner');

  test('verifies /usage policy page, AI template in Visual Studio, live SSE execution, Agent Inspector, MCP steps, and quota consumption', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Register isolated OWNER account & workspace
    await page.goto('/register');
    await page.getByLabel('Email').fill(ownerEmail);
    await page.getByLabel('Password').fill(TEST_PASSWORD);
    await page.getByLabel('Initial Workspace Name').fill('Phase 7 Agentic AI E2E');
    await page.getByRole('button', { name: /create account/i }).click();
    await page.waitForURL('/');

    const meRes = await page.request.get(`${BASE_URL}/api/v1/auth/me`);
    const meData = (await meRes.json()) as {
      csrfToken: string;
      workspaces: Array<{ id: string }>;
    };
    const workspaceId = meData.workspaces[0]!.id;
    const ownerCsrf = meData.csrfToken;

    // 2. Open /usage — verify provider availability matrix & save policy
    await page.goto('/usage');
    await expect(
      page.getByRole('heading', { name: 'AI Policy, Providers & Quotas' }),
    ).toBeVisible();
    await expect(page.getByText('mock_ready')).toBeVisible();
    await expect(page.getByText('disabled_by_server').first()).toBeVisible();
    await expect(page.getByText('flowforge-ops')).toBeVisible();

    await page.getByLabel('Req / Hour').fill('40');
    await page.getByRole('button', { name: /save ai policy/i }).click();
    await expect(page.getByText('Workspace AI policy saved.')).toBeVisible();
    await shot(page, '01-ai-usage-policy.png');

    // 3. Create AI Issue Triage workflow from template
    await page.goto('/workflows');
    await expect(page.getByText('Create from Template')).toBeVisible();
    await page.getByTestId('template-ai-github-issue-triage').click();
    await page.waitForURL(/\/workflows\/[0-9a-f-]+$/);
    const workflowId = page.url().split('/').pop()!;

    // Select the AI Agent node in the canvas and inspect config panel
    await expect(page.getByText('AI Triage Agent').first()).toBeVisible({ timeout: 10_000 });
    await page.getByText('AI Triage Agent').first().click();
    await expect(page.getByLabel('AI provider')).toHaveValue('mock');
    await expect(page.getByText(/MOCK PROVIDER:/i)).toBeVisible();
    await expect(page.getByLabel('Output schema')).toHaveValue('issue_triage');
    await shot(page, '02-studio-ai-agent.png');

    // Publish workflow & execute with real issue payload
    const wfGet = await page.request.get(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`,
    );
    const wfData = (await wfGet.json()) as { draftRevision: number };
    const pubRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: { expectedDraftRevision: wfData.draftRevision },
      },
    );
    expect(pubRes.ok()).toBeTruthy();

    const runRes = await page.request.post(
      `${BASE_URL}/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/runs`,
      {
        headers: { Origin: ORIGIN, 'X-CSRF-Token': ownerCsrf },
        data: {
          input: {
            repository: 'acme-org/flowforge-demo',
            issueNumber: 101,
            title: 'Worker lease timeout investigation',
            body: '500 crash error when heartbeat expires.',
          },
        },
      },
    );
    expect(runRes.status()).toBe(202);
    const runBody = (await runRes.json()) as { run: { id: string } };
    const runId = runBody.run.id;

    // 4. Open Execution Detail — observe live SSE until SUCCEEDED & verify AgentStepsPanel
    await page.goto(`/executions/${runId}`);
    await expect(page.getByTestId('run-status-badge')).toHaveText('SUCCEEDED', {
      timeout: 20_000,
    });
    const agentPanel = page.getByTestId('agent-steps-panel');
    await expect(agentPanel).toBeVisible();
    await expect(agentPanel).toContainText('MOCK PROVIDER');
    await expect(agentPanel).toContainText('Proposal Only · No Live Write');
    await expect(agentPanel).toContainText('search_issues');
    await expect(agentPanel).toContainText('get_issue');
    await shot(page, '03-execution-agent-inspector.png');

    // 5. Return to /usage and confirm real non-zero usage reservations recorded
    await page.goto('/usage');
    await expect(page.getByText('SETTLED').first()).toBeVisible();
    await expect(page.getByText('flowforge-mock-triage-v1').first()).toBeVisible();
    await shot(page, '04-usage-after-run.png');

    // Allow initial unauthenticated 401 probe on /register
    const fatalConsole = consoleErrors.filter((m) => !m.includes('401'));
    expect(fatalConsole).toEqual([]);
  });
});
