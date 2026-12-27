import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  CredentialMetadataSchema,
  getSecretSchemaForCredentialType,
  hasWorkspacePermission,
  type CreateCredentialRequest,
  type CredentialMetadata,
  type CredentialReference,
  type CredentialSummary,
  type CredentialTestResult,
  type CredentialType,
  type MembershipRole,
  type UpdateCredentialRequest,
} from '@flowforge/contracts';
import {
  CredentialCipher,
  CredentialVaultError,
  ValkeyConnectorQuota,
  createDefaultConnectorRegistry,
} from '@flowforge/connectors';
import { ExecutionError } from '@flowforge/engine';
import { Prisma } from '@flowforge/database';
import { AuditService } from '../audit/audit.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';
import { ValkeyService } from '../infrastructure/queue/valkey.service';

interface CredentialRow {
  id: string;
  workspaceId: string;
  type: CredentialType;
  label: string;
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  authTag: Uint8Array;
  keyVersion: string;
  metadata: Prisma.JsonValue;
  isFixture: boolean;
  lastTestStatus: string | null;
  lastTestedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function toSummary(row: CredentialRow): CredentialSummary {
  const parsedMeta = CredentialMetadataSchema.safeParse(row.metadata ?? {});
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    type: row.type,
    label: row.label,
    keyVersion: row.keyVersion,
    isFixture: row.isFixture,
    metadata: parsedMeta.success ? parsedMeta.data : {},
    lastTestStatus: row.lastTestStatus,
    lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

@Injectable()
export class CredentialsService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(AuditService) private readonly auditService: AuditService,
    @Inject(ValkeyService) private readonly valkey: ValkeyService,
  ) {}

  private getCipher(): CredentialCipher {
    try {
      return CredentialCipher.fromEnv(
        this.config.credentialEncryptionKeyVersion,
        this.config.credentialEncryptionKeys,
      );
    } catch (error) {
      if (error instanceof CredentialVaultError) {
        throw new ServiceUnavailableException(
          'Credential encryption vault is not configured properly on the server.',
        );
      }
      throw error;
    }
  }

  private async assertManagePermissionInTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    actorUserId: string,
  ): Promise<void> {
    const membership = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: actorUserId } },
      select: { role: true },
    });
    if (
      !membership ||
      !hasWorkspacePermission(membership.role as MembershipRole, 'credentials:manage')
    ) {
      throw new ForbiddenException('Only workspace OWNER can manage credentials.');
    }
  }

  async list(workspaceId: string): Promise<{ credentials: CredentialSummary[] }> {
    const rows = await this.database.getClient().credential.findMany({
      where: { workspaceId },
      orderBy: [{ revokedAt: 'asc' }, { updatedAt: 'desc' }],
    });
    return { credentials: rows.map(toSummary) };
  }

  async listReferences(workspaceId: string): Promise<{ references: CredentialReference[] }> {
    const rows = await this.database.getClient().credential.findMany({
      where: { workspaceId, revokedAt: null },
      select: { id: true, type: true, label: true, isFixture: true, revokedAt: true },
      orderBy: { label: 'asc' },
    });
    return {
      references: rows.map((row) => ({
        id: row.id,
        type: row.type,
        label: row.label,
        isFixture: row.isFixture,
        revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
      })),
    };
  }

  async create(
    workspaceId: string,
    actorUserId: string,
    input: CreateCredentialRequest,
  ): Promise<CredentialSummary> {
    const secretSchema = getSecretSchemaForCredentialType(input.type);
    const parsedSecret = secretSchema.safeParse(input.secret);
    if (!parsedSecret.success) {
      throw new UnprocessableEntityException({
        message: `Invalid secret fields for credential type ${input.type}.`,
        details: parsedSecret.error.issues.map((issue) => ({
          field: issue.path.join('.') || 'secret',
          issue: issue.message,
        })),
      });
    }

    const cipher = this.getCipher();
    const credentialId = randomUUID();
    const envelope = cipher.encryptSecret(parsedSecret.data as Record<string, unknown>, {
      workspaceId,
      credentialId,
      type: input.type,
    });

    try {
      const created = await this.database.getClient().$transaction(async (tx) => {
        await this.assertManagePermissionInTx(tx, workspaceId, actorUserId);

        const row = await tx.credential.create({
          data: {
            id: credentialId,
            workspaceId,
            type: input.type,
            label: input.label,
            ciphertext: new Uint8Array(envelope.ciphertext),
            nonce: new Uint8Array(envelope.nonce),
            authTag: new Uint8Array(envelope.authTag),
            keyVersion: envelope.keyVersion,
            metadata: input.metadata as Prisma.InputJsonValue,
            isFixture: input.isFixture,
            createdByUserId: actorUserId,
          },
        });

        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'credential.created',
          resourceType: 'credential',
          resourceId: row.id,
          metadata: {
            type: row.type,
            label: row.label,
            keyVersion: row.keyVersion,
            isFixture: row.isFixture,
          },
        });

        return row;
      });
      return toSummary(created);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException(
          `An active credential named "${input.label}" already exists in this workspace.`,
        );
      }
      throw error;
    }
  }

  async updateOrRotate(
    workspaceId: string,
    credentialId: string,
    actorUserId: string,
    input: UpdateCredentialRequest,
  ): Promise<CredentialSummary> {
    const cipher =
      input.secret !== undefined || input.reEncryptWithActiveKey ? this.getCipher() : null;

    try {
      const updated = await this.database.getClient().$transaction(async (tx) => {
        await this.assertManagePermissionInTx(tx, workspaceId, actorUserId);

        const existing = await tx.credential.findFirst({
          where: { id: credentialId, workspaceId },
        });
        if (!existing) {
          throw new NotFoundException('Credential not found.');
        }
        if (existing.revokedAt !== null) {
          throw new ConflictException('Revoked credentials cannot be modified or rotated.');
        }

        const data: Prisma.CredentialUpdateInput = {};
        if (input.label !== undefined) data.label = input.label;
        if (input.metadata !== undefined) {
          data.metadata = input.metadata as Prisma.InputJsonValue;
          data.secretVersion = { increment: 1 };
        }

        let rotated = false;
        let reEncrypted = false;

        if (input.secret !== undefined) {
          const schema = getSecretSchemaForCredentialType(existing.type);
          const parsedSecret = schema.safeParse(input.secret);
          if (!parsedSecret.success) {
            throw new UnprocessableEntityException({
              message: `Invalid secret payload for ${existing.type}.`,
              details: parsedSecret.error.issues.map((issue) => ({
                field: issue.path.join('.') || 'secret',
                issue: issue.message,
              })),
            });
          }
          const env = cipher!.encryptSecret(parsedSecret.data as Record<string, unknown>, {
            workspaceId,
            credentialId: existing.id,
            type: existing.type,
          });
          data.ciphertext = new Uint8Array(env.ciphertext);
          data.nonce = new Uint8Array(env.nonce);
          data.authTag = new Uint8Array(env.authTag);
          data.keyVersion = env.keyVersion;
          data.secretVersion = { increment: 1 };
          rotated = true;
        } else if (input.reEncryptWithActiveKey) {
          const env = cipher!.rotateEnvelope(
            {
              ciphertext: Buffer.from(existing.ciphertext),
              nonce: Buffer.from(existing.nonce),
              authTag: Buffer.from(existing.authTag),
              keyVersion: existing.keyVersion,
            },
            {
              workspaceId,
              credentialId: existing.id,
              type: existing.type,
            },
          );
          data.ciphertext = new Uint8Array(env.ciphertext);
          data.nonce = new Uint8Array(env.nonce);
          data.authTag = new Uint8Array(env.authTag);
          data.keyVersion = env.keyVersion;
          reEncrypted = true;
        }

        const row = await tx.credential.update({
          where: { id: existing.id },
          data,
        });

        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: rotated
            ? 'credential.rotated'
            : reEncrypted
              ? 'credential.reencrypted'
              : 'credential.updated',
          resourceType: 'credential',
          resourceId: row.id,
          metadata: {
            type: row.type,
            keyVersion: row.keyVersion,
            label: row.label,
          },
        });

        return row;
      });
      return toSummary(updated);
    } catch (error) {
      if (error instanceof CredentialVaultError) {
        throw new ServiceUnavailableException('Failed to rotate credential envelope.');
      }
      if (isUniqueConstraintError(error)) {
        throw new ConflictException(`An active credential with that label already exists.`);
      }
      throw error;
    }
  }

  async revoke(
    workspaceId: string,
    credentialId: string,
    actorUserId: string,
  ): Promise<CredentialSummary> {
    const revoked = await this.database.getClient().$transaction(async (tx) => {
      await this.assertManagePermissionInTx(tx, workspaceId, actorUserId);

      const existing = await tx.credential.findFirst({
        where: { id: credentialId, workspaceId },
      });
      if (!existing) {
        throw new NotFoundException('Credential not found.');
      }

      const now = new Date();
      const row =
        existing.revokedAt !== null
          ? existing
          : await tx.credential.update({
              where: { id: existing.id },
              data: { revokedAt: now },
            });

      // Automatically disable triggers referencing this revoked credential.
      await tx.trigger.updateMany({
        where: { workspaceId, credentialId: existing.id, enabled: true },
        data: { enabled: false },
      });

      if (existing.revokedAt === null) {
        await this.auditService.record(tx, {
          workspaceId,
          actorUserId,
          action: 'credential.revoked',
          resourceType: 'credential',
          resourceId: row.id,
          metadata: { type: row.type, label: row.label },
        });
      }

      return row;
    });

    return toSummary(revoked);
  }

  async testConnection(
    workspaceId: string,
    credentialId: string,
    actorUserId: string,
  ): Promise<CredentialTestResult> {
    // Enforce fail-closed Valkey quota for connection tests.
    let redisClient;
    try {
      redisClient = await this.valkey.ensureConnected();
    } catch {
      throw new ServiceUnavailableException(
        'Rate-limit service (Valkey) is unavailable; failing closed.',
      );
    }
    const quota = new ValkeyConnectorQuota(redisClient, {
      perWorkspacePerMin: 20,
      globalPerMin: 100,
    });
    try {
      await quota.consumeOrThrow(workspaceId, 'cred_test');
    } catch (error) {
      if (error instanceof ExecutionError) {
        if (error.errorClass === 'DEPENDENCY_UNAVAILABLE') {
          throw new ServiceUnavailableException(error.message);
        }
        throw new HttpException(error.message, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw error;
    }

    const row = await this.database.getClient().credential.findFirst({
      where: { id: credentialId, workspaceId },
    });
    if (!row) {
      throw new NotFoundException('Credential not found.');
    }
    if (row.revokedAt !== null) {
      throw new ConflictException('Revoked credentials cannot be tested.');
    }

    const cipher = this.getCipher();
    let secret: Record<string, unknown>;
    try {
      secret = cipher.decryptSecret(
        {
          ciphertext: Buffer.from(row.ciphertext),
          nonce: Buffer.from(row.nonce),
          authTag: Buffer.from(row.authTag),
          keyVersion: row.keyVersion,
        },
        { workspaceId, credentialId: row.id, type: row.type },
      );
    } catch {
      await this.database.getClient().credential.update({
        where: { id: row.id },
        data: { lastTestStatus: 'failed', lastTestedAt: new Date() },
      });
      return {
        ok: false,
        mode: row.isFixture ? 'fixture' : 'live',
        status: 'failed',
        message: 'Vault integrity check failed (key mismatch or tampered envelope).',
        testedAt: new Date().toISOString(),
      };
    }

    const parsedMeta = CredentialMetadataSchema.safeParse(row.metadata ?? {});
    const metadata: CredentialMetadata = parsedMeta.success ? parsedMeta.data : {};
    const testedAt = new Date();
    let result: CredentialTestResult;

    if (row.isFixture) {
      result = {
        ok: true,
        mode: 'fixture',
        status: 'connected',
        message: `Fixture credential decrypted & schema-validated (${row.type}). No external provider was contacted.`,
        testedAt: testedAt.toISOString(),
      };
    } else if (row.type === 'GITHUB_TOKEN' || row.type === 'GITHUB_APP_INSTALLATION') {
      const repos = metadata.allowedRepos;
      if (!repos || repos.length === 0) {
        result = {
          ok: true,
          mode: 'live',
          status: 'unsupported_live_check',
          message:
            'Vault decryption succeeded. Configure allowedRepos to run a scoped live GitHub read check.',
          testedAt: testedAt.toISOString(),
        };
      } else {
        const [owner, repo] = repos[0]!.split('/');
        const registry = createDefaultConnectorRegistry();
        try {
          await registry.get('githubRead')!.execute(
            { operation: 'listIssues', owner, repo, limit: 1 },
            {
              workspaceId,
              runId: 'cred-test',
              nodeId: 'cred-test',
              logicalEffectKey: 'cred-test',
              transportMode: 'live',
              policy: {
                fixtureModeEnabled: this.config.connectorFixtureModeEnabled,
                allowLiveWrites: false,
                httpAllowedHosts: this.config.httpConnectorAllowedHosts,
                httpAllowedPorts: this.config.httpConnectorAllowedPorts,
                requestTimeoutMs: 5000,
              },
              signal: AbortSignal.timeout(5000),
              refContext: { input: {}, prev: {}, nodes: {} },
              credential: {
                id: row.id,
                workspaceId,
                type: row.type,
                label: row.label,
                isFixture: false,
                metadata,
                secret,
              },
            },
          );
          result = {
            ok: true,
            mode: 'live',
            status: 'connected',
            message: `Verified live read-only GitHub access for ${owner}/${repo}.`,
            testedAt: testedAt.toISOString(),
          };
        } catch (err) {
          result = {
            ok: false,
            mode: 'live',
            status: 'failed',
            message: err instanceof Error ? err.message.slice(0, 200) : 'Live GitHub check failed.',
            testedAt: testedAt.toISOString(),
          };
        }
      }
    } else if (row.type === 'GEMINI_API_KEY' || row.type === 'GROQ_API_KEY') {
      result = {
        ok: true,
        mode: 'live',
        status: 'unsupported_live_check',
        message: this.config.aiHostedProvidersEnabled
          ? `Decrypted & validated ${row.type} envelope. Live LLM probes are skipped during credential checks to preserve free-tier request quotas.`
          : `Decrypted & validated ${row.type} envelope. Hosted providers are disabled by default (AI_HOSTED_PROVIDERS_ENABLED=false).`,
        testedAt: testedAt.toISOString(),
      };
    } else {
      result = {
        ok: true,
        mode: 'live',
        status: 'unsupported_live_check',
        message: `Decrypted & validated ${row.type} envelope. Live outbound probe is not performed for this credential type without an explicit action.`,
        testedAt: testedAt.toISOString(),
      };
    }

    await this.database.getClient().$transaction(async (tx) => {
      await tx.credential.update({
        where: { id: row.id },
        data: { lastTestStatus: result.status, lastTestedAt: testedAt },
      });
      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'credential.tested',
        resourceType: 'credential',
        resourceId: row.id,
        metadata: { type: row.type, mode: result.mode, status: result.status },
      });
    });

    return result;
  }
}
