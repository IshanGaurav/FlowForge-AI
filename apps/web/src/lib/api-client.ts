import {
  ApiErrorEnvelopeSchema,
  LivenessResponseSchema,
  ReadinessResponseSchema,
  type AddMemberRequest,
  type AiProvidersStatusResponse,
  type ApiErrorDetail,
  type ApprovalDetail,
  type ApprovalStatus,
  type AuthMeResponse,
  type DecideApprovalRequest,
  type DecideApprovalResponse,
  type ListApprovalsResponse,
  type ListAuditEventsResponse,
  type CreateCredentialRequest,
  type CreateTriggerRequest,
  type CreateWorkflowRequest,
  type CreateWorkflowRunRequest,
  type CreateWorkflowRunResponse,
  type CreateWorkspaceRequest,
  type CredentialReference,
  type CredentialSummary,
  type CredentialTestResult,
  type GraphValidationSummary,
  type ListRunEventsResponse,
  type ListWorkflowRunsResponse,
  type LivenessResponse,
  type LoginRequest,
  type ObservabilityEvaluationResponse,
  type ObservabilityWindow,
  type PaginationMeta,
  type PublishWorkflowResponse,
  type ReadinessResponse,
  type ReconcileEffectResponse,
  type RegisterRequest,
  type RerunWorkflowRunRequest,
  type TriggerSummary,
  type UpdateCredentialRequest,
  type UpdateMemberRoleRequest,
  type UpdateTriggerRequest,
  type UpdateWorkspaceAiPolicyRequest,
  type UpdateWorkflowRequest,
  type UpdateWorkspaceRequest,
  type WebhookDeliverySummary,
  type WorkspaceObservabilitySummary,
  type WorkflowDetail,
  type WorkflowListStatusFilter,
  type WorkflowRunDetail,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
  type WorkflowSummary,
  type WorkflowTemplate,
  type WorkflowVersionSummary,
  type WorkspaceAiPolicyDto,
  type WorkspaceAiUsageSummary,
  type WorkspaceDashboardSummary,
  type WorkspaceDetail,
  type WorkspaceMember,
} from '@flowforge/contracts';

const DEFAULT_API_BASE_URL = 'http://localhost:4000';

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_API_BASE_URL;
  return base.replace(/\/+$/, '');
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details: readonly ApiErrorDetail[];
  readonly retryAfterSeconds: number | null;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    requestId: string | null;
    details?: readonly ApiErrorDetail[];
    retryAfterSeconds?: number | null;
  }) {
    super(options.message);
    this.name = 'ApiClientError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.details = options.details ?? [];
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }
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
  init: RequestInit = {},
  timeoutMs = 8000,
): Promise<{ response: Response; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      credentials: 'include',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
    const body: unknown = await response.json().catch(() => null);
    return { response, body };
  } finally {
    clearTimeout(timer);
  }
}

async function requestSameOrigin<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    csrfToken?: string | null;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...(options.extraHeaders ?? {}) };
  if (options.csrfToken && options.method && options.method !== 'GET') {
    headers['X-CSRF-Token'] = options.csrfToken;
  }

  let response: Response;
  let body: unknown;
  try {
    const result = await fetchJsonWithTimeout(path, {
      method: options.method ?? 'GET',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      headers,
    });
    response = result.response;
    body = result.body;
  } catch (error) {
    throw new ApiClientError({
      status: 0,
      code: 'NETWORK_ERROR',
      message:
        error instanceof Error && error.name === 'AbortError'
          ? 'Request timed out waiting for the FlowForge AI API.'
          : 'Unable to reach the FlowForge AI API. Ensure the backend server is running.',
      requestId: null,
    });
  }

  if (!response.ok) {
    const parsedError = ApiErrorEnvelopeSchema.safeParse(body);
    const retryAfterRaw = response.headers.get('retry-after');
    const retryAfter = retryAfterRaw ? Number(retryAfterRaw) : null;

    throw new ApiClientError({
      status: response.status,
      code: parsedError.success ? parsedError.data.error.code : 'REQUEST_FAILED',
      message: parsedError.success
        ? parsedError.data.error.message
        : `Request failed with HTTP ${response.status}.`,
      requestId: parsedError.success
        ? parsedError.data.error.requestId
        : response.headers.get('x-request-id'),
      details: parsedError.success ? parsedError.data.error.details : undefined,
      retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : null,
    });
  }

  return body as T;
}

export async function fetchBackendHealthSnapshot(): Promise<BackendHealthSnapshot> {
  // Use same-origin proxy path so browser requests stay consistent with session origin.
  const apiBaseUrl = getApiBaseUrl();

  const livePromise: Promise<ApiProbeResult<LivenessResponse>> = fetchJsonWithTimeout(
    '/api/v1/health/live',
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
    '/api/v1/health/ready',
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

// --- Auth ---
export const apiAuth = {
  register: (payload: RegisterRequest) =>
    requestSameOrigin<AuthMeResponse>('/api/v1/auth/register', {
      method: 'POST',
      body: payload,
    }),
  login: (payload: LoginRequest) =>
    requestSameOrigin<AuthMeResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: payload,
    }),
  logout: (csrfToken: string) =>
    requestSameOrigin<{ ok: true }>('/api/v1/auth/logout', {
      method: 'POST',
      csrfToken,
    }),
  me: () => requestSameOrigin<AuthMeResponse>('/api/v1/auth/me'),
};

// --- Workspaces & Members ---
export const apiWorkspaces = {
  list: () => requestSameOrigin<{ workspaces: WorkspaceDetail[] }>('/api/v1/workspaces'),
  create: (payload: CreateWorkspaceRequest, csrfToken: string) =>
    requestSameOrigin<WorkspaceDetail>('/api/v1/workspaces', {
      method: 'POST',
      body: payload,
      csrfToken,
    }),
  get: (workspaceId: string) =>
    requestSameOrigin<WorkspaceDetail>(`/api/v1/workspaces/${workspaceId}`),
  dashboard: (workspaceId: string) =>
    requestSameOrigin<WorkspaceDashboardSummary>(`/api/v1/workspaces/${workspaceId}/dashboard`),
  update: (workspaceId: string, payload: UpdateWorkspaceRequest, csrfToken: string) =>
    requestSameOrigin<WorkspaceDetail>(`/api/v1/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: payload,
      csrfToken,
    }),
  listMembers: (workspaceId: string) =>
    requestSameOrigin<{ members: WorkspaceMember[] }>(`/api/v1/workspaces/${workspaceId}/members`),
  addMember: (workspaceId: string, payload: AddMemberRequest, csrfToken: string) =>
    requestSameOrigin<WorkspaceMember>(`/api/v1/workspaces/${workspaceId}/members`, {
      method: 'POST',
      body: payload,
      csrfToken,
    }),
  updateMemberRole: (
    workspaceId: string,
    userId: string,
    payload: UpdateMemberRoleRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<WorkspaceMember>(`/api/v1/workspaces/${workspaceId}/members/${userId}`, {
      method: 'PATCH',
      body: payload,
      csrfToken,
    }),
  removeMember: (workspaceId: string, userId: string, csrfToken: string) =>
    requestSameOrigin<{ ok: true }>(`/api/v1/workspaces/${workspaceId}/members/${userId}`, {
      method: 'DELETE',
      csrfToken,
    }),
};

// --- Workflows ---
export const apiWorkflows = {
  list: (
    workspaceId: string,
    params: {
      cursor?: string;
      limit?: number;
      search?: string;
      status?: WorkflowListStatusFilter;
      includeArchived?: boolean;
    } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.search) qs.set('search', params.search);
    if (params.status) qs.set('status', params.status);
    if (params.includeArchived) qs.set('includeArchived', 'true');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestSameOrigin<{ workflows: WorkflowSummary[]; pagination: PaginationMeta }>(
      `/api/v1/workspaces/${workspaceId}/workflows${suffix}`,
    );
  },
  create: (workspaceId: string, payload: CreateWorkflowRequest, csrfToken: string) =>
    requestSameOrigin<WorkflowDetail>(`/api/v1/workspaces/${workspaceId}/workflows`, {
      method: 'POST',
      body: payload,
      csrfToken,
    }),
  get: (workspaceId: string, workflowId: string) =>
    requestSameOrigin<WorkflowDetail>(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`),
  update: (
    workspaceId: string,
    workflowId: string,
    payload: UpdateWorkflowRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<WorkflowDetail>(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`, {
      method: 'PATCH',
      body: payload,
      csrfToken,
    }),
  archive: (workspaceId: string, workflowId: string, csrfToken: string) =>
    requestSameOrigin<WorkflowDetail>(`/api/v1/workspaces/${workspaceId}/workflows/${workflowId}`, {
      method: 'DELETE',
      csrfToken,
    }),
  duplicate: (workspaceId: string, workflowId: string, csrfToken: string) =>
    requestSameOrigin<WorkflowDetail>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/duplicate`,
      {
        method: 'POST',
        csrfToken,
      },
    ),
  validate: (workspaceId: string, workflowId: string, csrfToken: string, definition?: unknown) =>
    requestSameOrigin<GraphValidationSummary>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/validate`,
      {
        method: 'POST',
        body: definition !== undefined ? { definition } : {},
        csrfToken,
      },
    ),
  publish: (
    workspaceId: string,
    workflowId: string,
    expectedDraftRevision: number,
    csrfToken: string,
  ) =>
    requestSameOrigin<PublishWorkflowResponse>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/publish`,
      {
        method: 'POST',
        body: { expectedDraftRevision },
        csrfToken,
      },
    ),
  listVersions: (workspaceId: string, workflowId: string) =>
    requestSameOrigin<{ versions: WorkflowVersionSummary[] }>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions`,
    ),
  getVersion: (workspaceId: string, workflowId: string, versionId: string) =>
    requestSameOrigin<WorkflowVersionSummary>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/versions/${versionId}`,
    ),
};

// --- Workflow Executions (Phase 4) ---
export const apiRuns = {
  create: (
    workspaceId: string,
    workflowId: string,
    payload: CreateWorkflowRunRequest,
    csrfToken: string,
    idempotencyKey?: string,
  ) =>
    requestSameOrigin<CreateWorkflowRunResponse>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/runs`,
      {
        method: 'POST',
        body: payload,
        csrfToken,
        extraHeaders:
          idempotencyKey && idempotencyKey.trim().length > 0
            ? { 'Idempotency-Key': idempotencyKey.trim() }
            : undefined,
      },
    ),
  list: (
    workspaceId: string,
    params: {
      cursor?: string;
      limit?: number;
      workflowId?: string;
      status?: WorkflowRunStatus;
      createdAfter?: string;
      createdBefore?: string;
    } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.workflowId) qs.set('workflowId', params.workflowId);
    if (params.status) qs.set('status', params.status);
    if (params.createdAfter) qs.set('createdAfter', params.createdAfter);
    if (params.createdBefore) qs.set('createdBefore', params.createdBefore);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestSameOrigin<ListWorkflowRunsResponse>(
      `/api/v1/workspaces/${workspaceId}/runs${suffix}`,
    );
  },
  get: (workspaceId: string, runId: string) =>
    requestSameOrigin<WorkflowRunDetail>(`/api/v1/workspaces/${workspaceId}/runs/${runId}`),
  events: (workspaceId: string, runId: string, afterSeq = 0, limit = 100) =>
    requestSameOrigin<ListRunEventsResponse>(
      `/api/v1/workspaces/${workspaceId}/runs/${runId}/events?afterSeq=${afterSeq}&limit=${limit}`,
    ),
  cancel: (workspaceId: string, runId: string, csrfToken: string) =>
    requestSameOrigin<WorkflowRunSummary>(
      `/api/v1/workspaces/${workspaceId}/runs/${runId}/cancel`,
      {
        method: 'POST',
        csrfToken,
      },
    ),
  rerun: (
    workspaceId: string,
    runId: string,
    payload: RerunWorkflowRunRequest,
    csrfToken: string,
    idempotencyKey?: string,
  ) =>
    requestSameOrigin<CreateWorkflowRunResponse>(
      `/api/v1/workspaces/${workspaceId}/runs/${runId}/rerun`,
      {
        method: 'POST',
        body: payload,
        csrfToken,
        extraHeaders:
          idempotencyKey && idempotencyKey.trim().length > 0
            ? { 'Idempotency-Key': idempotencyKey.trim() }
            : undefined,
      },
    ),
  reconcileEffect: (workspaceId: string, runId: string, effectId: string, csrfToken: string) =>
    requestSameOrigin<ReconcileEffectResponse>(
      `/api/v1/workspaces/${workspaceId}/runs/${runId}/effects/${effectId}/reconcile`,
      {
        method: 'POST',
        csrfToken,
      },
    ),
};

// --- Credentials (Phase 6, OWNER write-only vault) ---
export const apiCredentials = {
  list: (workspaceId: string) =>
    requestSameOrigin<{ credentials: CredentialSummary[] }>(
      `/api/v1/workspaces/${workspaceId}/credentials`,
    ),
  listReferences: (workspaceId: string) =>
    requestSameOrigin<{ references: CredentialReference[] }>(
      `/api/v1/workspaces/${workspaceId}/credentials/references`,
    ),
  create: (workspaceId: string, payload: CreateCredentialRequest, csrfToken: string) =>
    requestSameOrigin<CredentialSummary>(`/api/v1/workspaces/${workspaceId}/credentials`, {
      method: 'POST',
      body: payload,
      csrfToken,
    }),
  update: (
    workspaceId: string,
    credentialId: string,
    payload: UpdateCredentialRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<CredentialSummary>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}`,
      {
        method: 'PATCH',
        body: payload,
        csrfToken,
      },
    ),
  test: (workspaceId: string, credentialId: string, csrfToken: string) =>
    requestSameOrigin<CredentialTestResult>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}/test`,
      {
        method: 'POST',
        csrfToken,
      },
    ),
  revoke: (workspaceId: string, credentialId: string, csrfToken: string) =>
    requestSameOrigin<CredentialSummary>(
      `/api/v1/workspaces/${workspaceId}/credentials/${credentialId}`,
      {
        method: 'DELETE',
        csrfToken,
      },
    ),
};

// --- Triggers & Webhook Deliveries (Phase 6) ---
export const apiTriggers = {
  list: (workspaceId: string, workflowId: string) =>
    requestSameOrigin<{ triggers: TriggerSummary[] }>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/triggers`,
    ),
  create: (
    workspaceId: string,
    workflowId: string,
    payload: CreateTriggerRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<TriggerSummary>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/triggers`,
      {
        method: 'POST',
        body: payload,
        csrfToken,
      },
    ),
  update: (
    workspaceId: string,
    workflowId: string,
    triggerId: string,
    payload: UpdateTriggerRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<TriggerSummary>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/triggers/${triggerId}`,
      {
        method: 'PATCH',
        body: payload,
        csrfToken,
      },
    ),
  remove: (workspaceId: string, workflowId: string, triggerId: string, csrfToken: string) =>
    requestSameOrigin<{ ok: true }>(
      `/api/v1/workspaces/${workspaceId}/workflows/${workflowId}/triggers/${triggerId}`,
      {
        method: 'DELETE',
        csrfToken,
      },
    ),
  listDeliveries: (workspaceId: string, triggerId: string) =>
    requestSameOrigin<{ deliveries: WebhookDeliverySummary[] }>(
      `/api/v1/workspaces/${workspaceId}/triggers/${triggerId}/deliveries`,
    ),
};

// --- Templates (Phase 6) ---
export const apiTemplates = {
  list: (workspaceId: string) =>
    requestSameOrigin<{ templates: WorkflowTemplate[] }>(
      `/api/v1/workspaces/${workspaceId}/templates`,
    ),
};

// --- AI Policy, Providers & Quotas (Phase 7) ---
export const apiAi = {
  getPolicy: (workspaceId: string) =>
    requestSameOrigin<WorkspaceAiPolicyDto>(`/api/v1/workspaces/${workspaceId}/ai/policy`),
  updatePolicy: (workspaceId: string, payload: UpdateWorkspaceAiPolicyRequest, csrfToken: string) =>
    requestSameOrigin<WorkspaceAiPolicyDto>(`/api/v1/workspaces/${workspaceId}/ai/policy`, {
      method: 'PATCH',
      body: payload,
      csrfToken,
    }),
  getUsage: (workspaceId: string) =>
    requestSameOrigin<WorkspaceAiUsageSummary>(`/api/v1/workspaces/${workspaceId}/ai/usage`),
  getProviders: (workspaceId: string) =>
    requestSameOrigin<AiProvidersStatusResponse>(`/api/v1/workspaces/${workspaceId}/ai/providers`),
};

// --- Approvals & Governance (Phase 8) ---
export const apiApprovals = {
  list: (
    workspaceId: string,
    params: { status?: ApprovalStatus; runId?: string; cursor?: string; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.runId) qs.set('runId', params.runId);
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestSameOrigin<ListApprovalsResponse>(
      `/api/v1/workspaces/${workspaceId}/approvals${suffix}`,
    );
  },
  get: (workspaceId: string, approvalId: string) =>
    requestSameOrigin<ApprovalDetail>(`/api/v1/workspaces/${workspaceId}/approvals/${approvalId}`),
  decide: (
    workspaceId: string,
    approvalId: string,
    payload: DecideApprovalRequest,
    csrfToken: string,
  ) =>
    requestSameOrigin<DecideApprovalResponse>(
      `/api/v1/workspaces/${workspaceId}/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        body: payload,
        csrfToken,
      },
    ),
};

// --- Append-only Audit Trail (Phase 8) ---
export const apiAudit = {
  list: (
    workspaceId: string,
    params: {
      action?: string;
      resourceType?: string;
      runId?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.action) qs.set('action', params.action);
    if (params.resourceType) qs.set('resourceType', params.resourceType);
    if (params.runId) qs.set('runId', params.runId);
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestSameOrigin<ListAuditEventsResponse>(
      `/api/v1/workspaces/${workspaceId}/audit-events${suffix}`,
    );
  },
};

// --- Workspace Observability & AI Evaluation (Phase 9) ---
export const apiObservability = {
  getSummary: (workspaceId: string, window: ObservabilityWindow = '24h') =>
    requestSameOrigin<WorkspaceObservabilitySummary>(
      `/api/v1/workspaces/${workspaceId}/observability/summary?window=${encodeURIComponent(window)}`,
    ),
  getEvaluation: (workspaceId: string, dataset: 'v2.0.0' | 'v1.0.0' = 'v2.0.0') =>
    requestSameOrigin<ObservabilityEvaluationResponse>(
      `/api/v1/workspaces/${workspaceId}/observability/evaluation?dataset=${encodeURIComponent(dataset)}`,
    ),
};
