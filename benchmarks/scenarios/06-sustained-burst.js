import http from 'k6/http';
import { check } from 'k6';
import { getValidatedBaseUrl, getAllowedOrigin } from '../lib/config.js';

const BASE_URL = getValidatedBaseUrl();
const ORIGIN = getAllowedOrigin();
const WORKSPACE_ID = __ENV.WORKSPACE_ID;
const WORKFLOW_ID = __ENV.WORKFLOW_ID;
const SESSION_COOKIE = __ENV.SESSION_COOKIE;
const CSRF_TOKEN = __ENV.CSRF_TOKEN;
const BATCH_TAG = __ENV.BATCH_TAG || `burst-${Date.now()}`;

// Sustained baseline (2 req/s for 20s) -> sudden burst (15 req/s for 6s) -> recovery (2 req/s for 14s)
export const options = {
  scenarios: {
    sustained_burst: {
      executor: 'ramping-arrival-rate',
      startRate: 2,
      timeUnit: '1s',
      preAllocatedVUs: 25,
      maxVUs: 60,
      stages: [
        { target: 2, duration: '20s' },
        { target: 15, duration: '6s' },
        { target: 2, duration: '14s' },
      ],
    },
  },
};

export default function () {
  const payload = JSON.stringify({
    input: {
      batchTag: BATCH_TAG,
      tag: `${BATCH_TAG}-${__VU}-${__ITER}`,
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
        'Idempotency-Key': `${BATCH_TAG}-${__VU}-${__ITER}-${Date.now()}`,
      },
      timeout: '15s',
    },
  );
  check(res, {
    'accepted 202': (r) => r.status === 202,
  });
}
