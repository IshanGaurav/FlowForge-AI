import http from 'k6/http';
import { check } from 'k6';
import { getValidatedBaseUrl, getAllowedOrigin } from '../lib/config.js';

const BASE_URL = getValidatedBaseUrl();
const ORIGIN = getAllowedOrigin();
const WORKSPACE_ID = __ENV.WORKSPACE_ID;
const WORKFLOW_ID = __ENV.WORKFLOW_ID;
const SESSION_COOKIE = __ENV.SESSION_COOKIE;
const CSRF_TOKEN = __ENV.CSRF_TOKEN;
const CONCURRENCY = Number(__ENV.CONCURRENCY || '10');
const BATCH_TAG = __ENV.BATCH_TAG || `batch-${Date.now()}`;

export const options = {
  scenarios: {
    concurrent_submit: {
      executor: 'per-vu-iterations',
      vus: CONCURRENCY,
      iterations: 1,
      maxDuration: '60s',
    },
  },
};

export default function () {
  const payload = JSON.stringify({
    input: {
      batchTag: BATCH_TAG,
      vu: __VU,
      tag: `${BATCH_TAG}-vu${__VU}`,
    },
  });
  const res = http.post(
    `${BASE_URL}/api/v1/workspaces/${WORKSPACE_ID}/workflows/${WORKFLOW_ID}/runs`,
    payload,
    {
      headers: {
        Origin: ORIGIN,
        Cookie: SESSION_COOKIE,
        'X-CSRF-Token': CSRF_TOKEN,
        'Content-Type': 'application/json',
        'Idempotency-Key': `${BATCH_TAG}-vu${__VU}`,
      },
      timeout: '15s',
    },
  );
  check(res, {
    'accepted 202': (r) => r.status === 202,
  });
}
