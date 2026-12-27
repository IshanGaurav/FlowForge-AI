import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { getValidatedBaseUrl, getAllowedOrigin } from '../lib/config.js';

const BASE_URL = getValidatedBaseUrl();
const ORIGIN = getAllowedOrigin();
const MODE = __ENV.INGEST_MODE || 'manual'; // 'manual' | 'webhook' | 'duplicate'
const WORKSPACE_ID = __ENV.WORKSPACE_ID;
const WORKFLOW_ID = __ENV.WORKFLOW_ID;
const SESSION_COOKIE = __ENV.SESSION_COOKIE;
const CSRF_TOKEN = __ENV.CSRF_TOKEN;
const WEBHOOK_CONNECTION_ID = __ENV.WEBHOOK_CONNECTION_ID;
const WEBHOOK_SECRET = __ENV.WEBHOOK_SECRET;
const TARGET_RPS = Number(__ENV.TARGET_RPS || '10');
const DURATION = __ENV.DURATION || '15s';

const accepted = new Counter('ff_ingest_accepted');
const rateLimited = new Counter('ff_ingest_429');
const conflicts = new Counter('ff_ingest_409');
const errors = new Counter('ff_ingest_errors');

export const options = {
  scenarios: {
    ingest: {
      executor: 'constant-arrival-rate',
      rate: TARGET_RPS,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(10, Math.min(TARGET_RPS * 2, 60)),
      maxVUs: Math.max(20, Math.min(TARGET_RPS * 3, 120)),
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<200'],
  },
};

export default function () {
  let res;
  if (MODE === 'webhook') {
    const body = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme-org/flowforge-bench' },
      issue: { number: __ITER + 1, title: `Bench webhook ${__VU}-${__ITER}` },
    });
    const sig = crypto.hmac('sha256', WEBHOOK_SECRET, body, 'hex');
    res = http.post(`${BASE_URL}/api/v1/webhooks/github/${WEBHOOK_CONNECTION_ID}`, body, {
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'issues',
        'X-GitHub-Delivery': `k6-wh-${__VU}-${__ITER}-${Date.now()}`,
        'X-Hub-Signature-256': `sha256=${sig}`,
      },
      timeout: '10s',
    });
  } else {
    const key =
      MODE === 'duplicate' ? `k6-dup-${__VU % 2}` : `k6-man-${__VU}-${__ITER}-${Date.now()}`;
    const body = JSON.stringify({
      input: { tag: `bench-${__VU}-${__ITER}` },
    });
    res = http.post(
      `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/runs`,
      body,
      {
        headers: {
          Origin: ORIGIN,
          Cookie: SESSION_COOKIE,
          'X-CSRF-Token': CSRF_TOKEN,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        timeout: '10s',
      },
    );
  }

  if (res.status === 200 || res.status === 202) accepted.add(1);
  else if (res.status === 429) rateLimited.add(1);
  else if (res.status === 409) conflicts.add(1);
  else errors.add(1);

  check(res, {
    'accepted (200/202)': (r) => r.status === 200 || r.status === 202,
  });
}
