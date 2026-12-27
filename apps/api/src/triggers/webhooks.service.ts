import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  GitHubWebhookTriggerConfigSchema,
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
} from '@flowforge/contracts';
import { CredentialCipher, ValkeyConnectorQuota } from '@flowforge/connectors';
import { Prisma, createWorkflowRunInTx } from '@flowforge/database';
import { ExecutionError, initializeRunGraph, validateWorkflowGraph } from '@flowforge/engine';
import { getActiveTraceContext } from '@flowforge/telemetry';
import { AuditService } from '../audit/audit.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';
import { MetricsService } from '../metrics/metrics.service';

export const WEBHOOK_MAX_BODY_BYTES = 262_144; // 256 KiB
const SUPPORTED_GITHUB_EVENTS = new Set(['issues', 'pull_request', 'ping']);
const SIGNATURE_REGEX = /^sha256=([0-9a-f]{64})$/i;

function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const match = SIGNATURE_REGEX.exec(signatureHeader.trim());
  if (!match) return false;

  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(match[1]!.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function sanitizeGitHubPayload(
  eventName: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const repoObj = payload.repository as { full_name?: unknown } | undefined;
  const installObj = payload.installation as { id?: unknown } | undefined;
  const senderObj = payload.sender as { login?: unknown } | undefined;
  const issueObj = payload.issue as
    | { number?: unknown; title?: unknown; state?: unknown; html_url?: unknown; labels?: unknown }
    | undefined;
  const prObj = payload.pull_request as
    { number?: unknown; title?: unknown; state?: unknown; html_url?: unknown } | undefined;

  const labels = Array.isArray(issueObj?.labels)
    ? issueObj.labels
        .map((l) => (typeof l === 'string' ? l : (l as { name?: unknown })?.name))
        .filter((l): l is string => typeof l === 'string')
        .slice(0, 20)
    : [];

  const severity = labels.some((l) =>
    ['critical', 'urgent', 'sev1', 'high', 'p0'].includes(l.toLowerCase()),
  )
    ? 'high'
    : 'normal';

  return {
    source: 'github',
    event: eventName,
    action: typeof payload.action === 'string' ? payload.action : null,
    repository: typeof repoObj?.full_name === 'string' ? repoObj.full_name : null,
    installationId:
      installObj?.id !== undefined && installObj?.id !== null ? String(installObj.id) : null,
    sender: typeof senderObj?.login === 'string' ? senderObj.login : null,
    severity,
    ...(issueObj
      ? {
          issue: {
            number: typeof issueObj.number === 'number' ? issueObj.number : null,
            title: typeof issueObj.title === 'string' ? issueObj.title.slice(0, 240) : '',
            state: typeof issueObj.state === 'string' ? issueObj.state : '',
            labels,
            url: typeof issueObj.html_url === 'string' ? issueObj.html_url : null,
          },
        }
      : {}),
    ...(prObj
      ? {
          pullRequest: {
            number: typeof prObj.number === 'number' ? prObj.number : null,
            title: typeof prObj.title === 'string' ? prObj.title.slice(0, 240) : '',
            state: typeof prObj.state === 'string' ? prObj.state : '',
            url: typeof prObj.html_url === 'string' ? prObj.html_url : null,
          },
        }
      : {}),
  };
}

export interface GitHubWebhookIngestResult {
  readonly status: 'accepted' | 'duplicate' | 'ping';
  readonly deliveryId: string;
  readonly runIds: string[];
  readonly matchedTriggerCount: number;
}

@Injectable()
export class WebhooksService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
    @Inject(MetricsService) private readonly metricsService?: MetricsService,
  ) {}

  async handleGitHubWebhook(params: {
    connectionId: string;
    rawBody: Buffer | undefined;
    signatureHeader: string | undefined;
    eventHeader: string | undefined;
    deliveryHeader: string | undefined;
  }): Promise<{ httpStatus: number; body: GitHubWebhookIngestResult }> {
    const { connectionId, rawBody, signatureHeader, eventHeader, deliveryHeader } = params;

    if (!rawBody || rawBody.length === 0) {
      throw new BadRequestException('Raw webhook request body is required.');
    }
    if (rawBody.length > WEBHOOK_MAX_BODY_BYTES) {
      throw new PayloadTooLargeException(
        `Webhook payload exceeds maximum allowed size (${WEBHOOK_MAX_BODY_BYTES} bytes).`,
      );
    }

    const eventName = (eventHeader ?? '').trim().toLowerCase();
    const deliveryId = (deliveryHeader ?? '').trim();
    if (!eventName || !SUPPORTED_GITHUB_EVENTS.has(eventName)) {
      throw new UnprocessableEntityException(
        `Unsupported or missing X-GitHub-Event header "${eventName}".`,
      );
    }
    if (!deliveryId || deliveryId.length > 128) {
      throw new BadRequestException('Missing or invalid X-GitHub-Delivery header.');
    }

    const db = this.database.getClient();
    const connection = await db.credential.findUnique({
      where: { id: connectionId },
    });
    if (!connection) {
      throw new NotFoundException('Webhook connection not found.');
    }
    if (connection.revokedAt !== null) {
      throw new ForbiddenException('Webhook connection has been revoked.');
    }
    if (connection.type !== 'GITHUB_WEBHOOK_SECRET') {
      throw new UnprocessableEntityException(
        'Connection credential is not a GITHUB_WEBHOOK_SECRET.',
      );
    }

    // Fail-closed per-workspace + global webhook rate limit.
    let redisClient;
    try {
      redisClient = await this.valkey.ensureConnected();
    } catch {
      throw new ServiceUnavailableException(
        'Rate-limit service (Valkey) is unavailable; failing closed.',
      );
    }
    const quota = new ValkeyConnectorQuota(redisClient, {
      perWorkspacePerMin: this.config.webhookRateLimitMaxPerMin,
      globalPerMin: this.config.webhookRateLimitMaxPerMin * 5,
    });
    try {
      await quota.consumeOrThrow(connection.workspaceId, 'webhook');
    } catch (error) {
      if (error instanceof ExecutionError) {
        if (error.errorClass === 'DEPENDENCY_UNAVAILABLE') {
          throw new ServiceUnavailableException(error.message);
        }
        throw new HttpException(error.message, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw error;
    }

    // Decrypt the webhook secret JUST in time for constant-time signature verification.
    let secretValue: string;
    try {
      const cipher = CredentialCipher.fromEnv(
        this.config.credentialEncryptionKeyVersion,
        this.config.credentialEncryptionKeys,
      );
      const decrypted = cipher.decryptSecret(
        {
          ciphertext: Buffer.from(connection.ciphertext),
          nonce: Buffer.from(connection.nonce),
          authTag: Buffer.from(connection.authTag),
          keyVersion: connection.keyVersion,
        },
        {
          workspaceId: connection.workspaceId,
          credentialId: connection.id,
          type: connection.type,
        },
      );
      if (typeof decrypted.secret !== 'string' || decrypted.secret.length < 16) {
        throw new Error('Invalid stored webhook secret');
      }
      secretValue = decrypted.secret;
    } catch {
      throw new ServiceUnavailableException('Unable to decrypt webhook connection secret.');
    }

    if (!verifyGitHubSignature(rawBody, signatureHeader, secretValue)) {
      this.metricsService?.metrics.webhooksTotal.labels('github', 'rejected').inc();
      throw new UnauthorizedException('Invalid or missing X-Hub-Signature-256 signature.');
    }

    let parsedPayload: Record<string, unknown>;
    try {
      const candidate = JSON.parse(rawBody.toString('utf8')) as unknown;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('Payload must be a JSON object');
      }
      parsedPayload = candidate as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Webhook payload must be valid JSON.');
    }

    const payloadDigest = createHash('sha256').update(rawBody).digest('hex');
    const sanitized = sanitizeGitHubPayload(eventName, parsedPayload);
    const repository = typeof sanitized.repository === 'string' ? sanitized.repository : null;
    const installationId =
      typeof sanitized.installationId === 'string' ? sanitized.installationId : null;
    const eventAction = typeof sanitized.action === 'string' ? sanitized.action : null;

    // Validate repository against connection metadata allowlist when configured.
    const meta = (connection.metadata ?? {}) as {
      allowedRepos?: string[];
      installationId?: string;
    };
    if (meta.allowedRepos && meta.allowedRepos.length > 0 && eventName !== 'ping') {
      if (!repository) {
        this.metricsService?.metrics.webhooksTotal.labels('github', 'rejected').inc();
        throw new ForbiddenException(
          'Webhook payload is missing repository information required by connection policy.',
        );
      }
      if (!meta.allowedRepos.some((r) => r.toLowerCase() === repository.toLowerCase())) {
        this.metricsService?.metrics.webhooksTotal.labels('github', 'rejected').inc();
        throw new ForbiddenException(
          `Repository "${repository}" is not authorized on this connection.`,
        );
      }
    }
    if (meta.installationId && eventName !== 'ping') {
      if (!installationId || meta.installationId !== installationId) {
        this.metricsService?.metrics.webhooksTotal.labels('github', 'rejected').inc();
        throw new ForbiddenException(
          'GitHub installation ID is missing or does not match connection policy.',
        );
      }
    }

    if (eventName === 'ping') {
      return {
        httpStatus: HttpStatus.OK,
        body: { status: 'ping', deliveryId, runIds: [], matchedTriggerCount: 0 },
      };
    }

    try {
      const txResult = await db.$transaction(async (tx) => {
        const delivery = await tx.webhookDelivery.create({
          data: {
            workspaceId: connection.workspaceId,
            source: 'github',
            connectionId: connection.id,
            externalDeliveryId: deliveryId,
            eventName,
            eventAction,
            repository,
            installationId,
            payloadDigest,
            sanitizedPayload: sanitized as Prisma.InputJsonValue,
            status: 'ACCEPTED',
          },
        });

        const triggers = await tx.trigger.findMany({
          where: {
            workspaceId: connection.workspaceId,
            credentialId: connection.id,
            type: 'WEBHOOK',
            enabled: true,
          },
          include: {
            workflow: { select: { id: true, archivedAt: true } },
            workflowVersion: { select: { id: true, version: true, definition: true } },
          },
        });

        const runIds: string[] = [];
        for (const trigger of triggers) {
          if (trigger.workflow.archivedAt !== null) continue;
          const cfg = GitHubWebhookTriggerConfigSchema.safeParse(trigger.config);
          if (!cfg.success) continue;
          if (!cfg.data.events.includes(eventName as 'issues' | 'pull_request' | 'ping')) continue;
          if (
            cfg.data.actions &&
            cfg.data.actions.length > 0 &&
            (!eventAction || !cfg.data.actions.includes(eventAction))
          ) {
            continue;
          }
          if (
            cfg.data.repository &&
            (!repository || cfg.data.repository.toLowerCase() !== repository.toLowerCase())
          ) {
            continue;
          }
          if (cfg.data.installationId && cfg.data.installationId !== installationId) {
            continue;
          }

          const defParsed = WorkflowDefinitionSchema.safeParse(trigger.workflowVersion.definition);
          if (!defParsed.success) continue;
          const def = defParsed.data as WorkflowDefinition;
          const validation = validateWorkflowGraph(def);
          if (!validation.valid) continue;

          const graphInit = initializeRunGraph(def);
          const triggerNode = graphInit.nodes.find((n) => n.nodeId === graphInit.triggerNodeId);
          if (triggerNode?.nodeType !== 'webhookTrigger') continue;

          const occurrenceKey = `gh:${connection.id}:${deliveryId}`;
          const { createdRun, now } = await createWorkflowRunInTx(tx, {
            workspaceId: connection.workspaceId,
            workflowId: trigger.workflowId,
            workflowVersionId: trigger.workflowVersion.id,
            workflowVersionNumber: trigger.workflowVersion.version,
            triggerType: 'WEBHOOK',
            triggerId: trigger.id,
            triggerOccurrenceKey: occurrenceKey,
            webhookDeliveryId: delivery.id,
            actorType: 'SYSTEM_WEBHOOK',
            input: {
              ...sanitized,
              deliveryId,
            },
            triggerNodeId: graphInit.triggerNodeId,
            nodes: graphInit.nodes,
            edges: graphInit.edges,
            traceId: getActiveTraceContext()?.traceId ?? null,
            traceparent: getActiveTraceContext()?.traceparent ?? null,
            eventExtra: { deliveryId, eventName, eventAction, repository },
          });
          this.metricsService?.metrics.workflowRunsStartedTotal.labels('WEBHOOK').inc();

          await tx.trigger.update({
            where: { id: trigger.id },
            data: { lastTriggeredAt: now },
          });
          runIds.push(createdRun.id);
        }

        if (runIds.length === 0) {
          await tx.webhookDelivery.update({
            where: { id: delivery.id },
            data: { status: 'IGNORED' },
          });
        }

        await this.auditService.record(tx, {
          workspaceId: connection.workspaceId,
          actorUserId: null,
          action: 'webhook.received',
          resourceType: 'webhook_delivery',
          resourceId: delivery.id,
          metadata: {
            source: 'github',
            connectionId: connection.id,
            eventName,
            eventAction,
            repository,
            matchedRuns: runIds.length,
          },
        });

        return { deliveryId: delivery.id, runIds };
      });

      this.metricsService?.metrics.webhooksTotal.labels('github', 'accepted').inc();
      return {
        httpStatus: HttpStatus.ACCEPTED,
        body: {
          status: 'accepted',
          deliveryId: txResult.deliveryId,
          runIds: txResult.runIds,
          matchedTriggerCount: txResult.runIds.length,
        },
      };
    } catch (error) {
      const isUnique =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as { code?: unknown }).code === 'P2002';

      if (isUnique) {
        const existing = await db.webhookDelivery.findUnique({
          where: {
            workspaceId_source_connectionId_externalDeliveryId: {
              workspaceId: connection.workspaceId,
              source: 'github',
              connectionId: connection.id,
              externalDeliveryId: deliveryId,
            },
          },
          select: { id: true, payloadDigest: true },
        });
        if (existing && existing.payloadDigest !== payloadDigest) {
          await this.auditService.record(db, {
            workspaceId: connection.workspaceId,
            actorUserId: null,
            action: 'webhook.conflict',
            resourceType: 'webhook_delivery',
            resourceId: existing.id,
            metadata: { source: 'github', connectionId: connection.id, eventName },
          });
          this.metricsService?.metrics.webhooksTotal.labels('github', 'rejected').inc();
          throw new ConflictException(
            'Duplicate X-GitHub-Delivery received with conflicting payload content.',
          );
        }
        this.metricsService?.metrics.webhooksTotal.labels('github', 'duplicate').inc();
        return {
          httpStatus: HttpStatus.OK,
          body: {
            status: 'duplicate',
            deliveryId: existing?.id ?? deliveryId,
            runIds: [],
            matchedTriggerCount: 0,
          },
        };
      }
      throw error;
    }
  }
}
