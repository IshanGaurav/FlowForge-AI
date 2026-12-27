import http from 'k6/http';
import { check } from 'k6';
import { getValidatedBaseUrl } from '../lib/config.js';

const BASE_URL = getValidatedBaseUrl();
const WORKSPACE_ID = __ENV.WORKSPACE_ID;
const SESSION_COOKIE = __ENV.SESSION_COOKIE;
const TARGET_RPS = Number(__ENV.TARGET_RPS || '10');
const DURATION = __ENV.DURATION || '15s';

if (!WORKSPACE_ID || !SESSION_COOKIE) {
  throw new Error('WORKSPACE_ID and SESSION_COOKIE are required.');
}

export const options = {
  scenarios: {
    auth_reads: {
      executor: 'constant-arrival-rate',
      rate: TARGET_RPS,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: Math.max(10, Math.min(TARGET_RPS, 60)),
      maxVUs: Math.max(20, Math.min(TARGET_RPS * 2, 120)),
    },
  },
  discardResponseBodies: true,
};

export default function () {
  const path =
    __ITER % 2 === 0
      ? `/api/v1/workspaces/${WORKSPACE_ID}/workflows?limit=20`
      : `/api/v1/workspaces/${WORKSPACE_ID}/runs?limit=20`;
  const res = http.get(`${BASE_URL}${path}`, {
    headers: { Cookie: SESSION_COOKIE },
    timeout: '10s',
  });
  check(res, {
    'status is 200': (r) => r.status === 200,
    'not rate limited': (r) => r.status !== 429,
  });
}
