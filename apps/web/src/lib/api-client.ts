import {
  LivenessResponseSchema,
  ReadinessResponseSchema,
  type LivenessResponse,
  type ReadinessResponse,
} from '@flowforge/contracts';

const DEFAULT_API_BASE_URL = 'http://localhost:4000';

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_API_BASE_URL;
  return base.replace(/\/+$/, '');
}

export interface ApiProbeResult<T> {
  readonly ok: boolean;
  readonly httpStatus: number;
  readonly data: T | null;
  readonly requestId: string | null;
  readonly errorMessage: string | null;
}

export interface BackendHealthSnapshot {
  readonly apiBaseUrl: string;
  readonly checkedAt: string;
  readonly live: ApiProbeResult<LivenessResponse>;
  readonly ready: ApiProbeResult<ReadinessResponse>;
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs = 5000,
): Promise<{ response: Response; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    return { response, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBackendHealthSnapshot(): Promise<BackendHealthSnapshot> {
  const apiBaseUrl = getApiBaseUrl();

  const livePromise: Promise<ApiProbeResult<LivenessResponse>> = fetchJsonWithTimeout(
    `${apiBaseUrl}/api/v1/health/live`,
  )
    .then(({ response, body }) => {
      const requestId = response.headers.get('x-request-id');
      const parsed = LivenessResponseSchema.safeParse(body);
      if (!parsed.success) {
        return {
          ok: false,
          httpStatus: response.status,
          data: null,
          requestId,
          errorMessage: 'API returned an unexpected liveness response format.',
        };
      }
      return {
        ok: response.ok,
        httpStatus: response.status,
        data: parsed.data,
        requestId,
        errorMessage: null,
      };
    })
    .catch((error: unknown) => ({
      ok: false,
      httpStatus: 0,
      data: null,
      requestId: null,
      errorMessage:
        error instanceof Error && error.name === 'AbortError'
          ? 'Timed out waiting for the API liveness endpoint.'
          : 'Unable to reach the FlowForge AI backend API.',
    }));

  const readyPromise: Promise<ApiProbeResult<ReadinessResponse>> = fetchJsonWithTimeout(
    `${apiBaseUrl}/api/v1/health/ready`,
  )
    .then(({ response, body }) => {
      const requestId = response.headers.get('x-request-id');
      const parsed = ReadinessResponseSchema.safeParse(body);
      if (!parsed.success) {
        return {
          ok: false,
          httpStatus: response.status,
          data: null,
          requestId,
          errorMessage: 'API returned an unexpected readiness response format.',
        };
      }
      return {
        ok: response.ok && parsed.data.status === 'ready',
        httpStatus: response.status,
        data: parsed.data,
        requestId,
        errorMessage:
          parsed.data.status === 'ready'
            ? null
            : 'One or more required dependencies reported unavailable.',
      };
    })
    .catch((error: unknown) => ({
      ok: false,
      httpStatus: 0,
      data: null,
      requestId: null,
      errorMessage:
        error instanceof Error && error.name === 'AbortError'
          ? 'Timed out waiting for the API readiness endpoint.'
          : 'Unable to reach the FlowForge AI readiness endpoint.',
    }));

  const [live, ready] = await Promise.all([livePromise, readyPromise]);

  return {
    apiBaseUrl,
    checkedAt: new Date().toISOString(),
    live,
    ready,
  };
}
