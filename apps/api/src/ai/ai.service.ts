import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { AtomicQuotaManager, loadEffectiveWorkspaceAiPolicy } from '@flowforge/agent';
import {
  DEFAULT_ALLOWED_MODELS,
  MCP_TOOL_NAMES,
  hasWorkspacePermission,
  type AiProviderName,
  type AiProviderStatusItem,
  type AiProvidersStatusResponse,
  type McpToolName,
  type MembershipRole,
  type UpdateWorkspaceAiPolicyRequest,
  type WorkspaceAiPolicyDto,
  type WorkspaceAiUsageSummary,
} from '@flowforge/contracts';
import type { Prisma } from '@flowforge/database';
import { AuditService } from '../audit/audit.service';
import { ApiConfigService } from '../config/api-config.service';
import { DatabaseService } from '../infrastructure/database/database.service';

function cloneDefaultAllowedModels(): Record<string, string[]> {
  return {
    mock: [...DEFAULT_ALLOWED_MODELS.mock],
    gemini: [...DEFAULT_ALLOWED_MODELS.gemini],
    groq: [...DEFAULT_ALLOWED_MODELS.groq],
    ollama: [...DEFAULT_ALLOWED_MODELS.ollama],
  };
}

@Injectable()
export class AiService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(ApiConfigService) private readonly config: ApiConfigService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  private getGlobalLimits() {
    return {
      maxRequestsPerHour: this.config.aiGlobalMaxRequestsPerHour,
      maxTokensPerHour: this.config.aiGlobalMaxTokensPerHour,
    };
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
      throw new ForbiddenException('Only workspace OWNER can update AI policy settings.');
    }
  }

  async getPolicy(workspaceId: string): Promise<WorkspaceAiPolicyDto> {
    const policy = await loadEffectiveWorkspaceAiPolicy(this.database.getClient(), workspaceId, {
      maxRequestsPerHour: this.config.aiDefaultWorkspaceMaxRequestsPerHour,
      maxTokensPerHour: this.config.aiDefaultWorkspaceMaxTokensPerHour,
    });
    return {
      workspaceId: policy.workspaceId,
      enabledProviders: policy.enabledProviders,
      allowedModels: policy.allowedModels as Record<string, string[]>,
      allowedMcpTools: policy.allowedMcpTools as McpToolName[],
      maxRequestsPerHour: policy.maxRequestsPerHour,
      maxTokensPerHour: policy.maxTokensPerHour,
      maxTokensPerRun: policy.maxTokensPerRun,
      maxStepsPerAgent: policy.maxStepsPerAgent,
      maxToolCallsPerAgent: policy.maxToolCallsPerAgent,
      allowHostedProviders: policy.allowHostedProviders,
      allowLocalOllama: policy.allowLocalOllama,
      updatedByUserId: policy.updatedByUserId,
      updatedAt: policy.updatedAt.toISOString(),
    };
  }

  async updatePolicy(
    workspaceId: string,
    actorUserId: string,
    input: UpdateWorkspaceAiPolicyRequest,
  ): Promise<WorkspaceAiPolicyDto> {
    const updated = await this.database.getClient().$transaction(async (tx) => {
      await this.assertManagePermissionInTx(tx, workspaceId, actorUserId);

      const current = await tx.workspaceAiPolicy.findUnique({ where: { workspaceId } });
      const nextEnabledProviders = Array.from(
        new Set(
          input.enabledProviders ?? (current?.enabledProviders as AiProviderName[]) ?? ['mock'],
        ),
      );
      const nextAllowedModels =
        input.allowedModels ??
        (current?.allowedModels &&
        typeof current.allowedModels === 'object' &&
        !Array.isArray(current.allowedModels)
          ? (current.allowedModels as Record<string, string[]>)
          : cloneDefaultAllowedModels());
      const nextAllowedTools = Array.from(
        new Set(input.allowedMcpTools ?? current?.allowedMcpTools ?? [...MCP_TOOL_NAMES]),
      );

      const row = await tx.workspaceAiPolicy.upsert({
        where: { workspaceId },
        create: {
          workspaceId,
          enabledProviders: nextEnabledProviders,
          allowedModels: nextAllowedModels as Prisma.InputJsonValue,
          allowedMcpTools: nextAllowedTools,
          maxRequestsPerHour:
            input.maxRequestsPerHour ?? this.config.aiDefaultWorkspaceMaxRequestsPerHour,
          maxTokensPerHour:
            input.maxTokensPerHour ?? this.config.aiDefaultWorkspaceMaxTokensPerHour,
          maxTokensPerRun: input.maxTokensPerRun ?? 12_000,
          maxStepsPerAgent: input.maxStepsPerAgent ?? 6,
          maxToolCallsPerAgent: input.maxToolCallsPerAgent ?? 6,
          allowHostedProviders: input.allowHostedProviders ?? false,
          allowLocalOllama: input.allowLocalOllama ?? false,
          updatedByUserId: actorUserId,
        },
        update: {
          enabledProviders: nextEnabledProviders,
          allowedModels: nextAllowedModels as Prisma.InputJsonValue,
          allowedMcpTools: nextAllowedTools,
          ...(input.maxRequestsPerHour !== undefined
            ? { maxRequestsPerHour: input.maxRequestsPerHour }
            : {}),
          ...(input.maxTokensPerHour !== undefined
            ? { maxTokensPerHour: input.maxTokensPerHour }
            : {}),
          ...(input.maxTokensPerRun !== undefined
            ? { maxTokensPerRun: input.maxTokensPerRun }
            : {}),
          ...(input.maxStepsPerAgent !== undefined
            ? { maxStepsPerAgent: input.maxStepsPerAgent }
            : {}),
          ...(input.maxToolCallsPerAgent !== undefined
            ? { maxToolCallsPerAgent: input.maxToolCallsPerAgent }
            : {}),
          ...(input.allowHostedProviders !== undefined
            ? { allowHostedProviders: input.allowHostedProviders }
            : {}),
          ...(input.allowLocalOllama !== undefined
            ? { allowLocalOllama: input.allowLocalOllama }
            : {}),
          updatedByUserId: actorUserId,
        },
      });

      await this.auditService.record(tx, {
        workspaceId,
        actorUserId,
        action: 'ai_policy.updated',
        resourceType: 'workspace_ai_policy',
        resourceId: workspaceId,
        metadata: {
          enabledProviders: row.enabledProviders,
          allowHostedProviders: row.allowHostedProviders,
          allowLocalOllama: row.allowLocalOllama,
          maxRequestsPerHour: row.maxRequestsPerHour,
          maxTokensPerHour: row.maxTokensPerHour,
          maxTokensPerRun: row.maxTokensPerRun,
          maxStepsPerAgent: row.maxStepsPerAgent,
          maxToolCallsPerAgent: row.maxToolCallsPerAgent,
          allowedMcpTools: row.allowedMcpTools,
        },
      });

      return row;
    });

    return {
      workspaceId: updated.workspaceId,
      enabledProviders: updated.enabledProviders as AiProviderName[],
      allowedModels:
        updated.allowedModels &&
        typeof updated.allowedModels === 'object' &&
        !Array.isArray(updated.allowedModels)
          ? (updated.allowedModels as Record<string, string[]>)
          : cloneDefaultAllowedModels(),
      allowedMcpTools: updated.allowedMcpTools as McpToolName[],
      maxRequestsPerHour: updated.maxRequestsPerHour,
      maxTokensPerHour: updated.maxTokensPerHour,
      maxTokensPerRun: updated.maxTokensPerRun,
      maxStepsPerAgent: updated.maxStepsPerAgent,
      maxToolCallsPerAgent: updated.maxToolCallsPerAgent,
      allowHostedProviders: updated.allowHostedProviders,
      allowLocalOllama: updated.allowLocalOllama,
      updatedByUserId: updated.updatedByUserId,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async getUsage(workspaceId: string): Promise<WorkspaceAiUsageSummary> {
    const manager = new AtomicQuotaManager(this.database.getClient(), this.getGlobalLimits());
    return manager.getWorkspaceUsageSnapshot(workspaceId, this.getGlobalLimits());
  }

  async getProvidersStatus(workspaceId: string): Promise<AiProvidersStatusResponse> {
    const db = this.database.getClient();
    const [policy, activeCreds] = await Promise.all([
      loadEffectiveWorkspaceAiPolicy(db, workspaceId, {
        maxRequestsPerHour: this.config.aiDefaultWorkspaceMaxRequestsPerHour,
        maxTokensPerHour: this.config.aiDefaultWorkspaceMaxTokensPerHour,
      }),
      db.credential.findMany({
        where: {
          workspaceId,
          revokedAt: null,
          type: { in: ['GEMINI_API_KEY', 'GROQ_API_KEY'] },
        },
        select: { type: true },
      }),
    ]);

    const hasGeminiKey = activeCreds.some((c) => c.type === 'GEMINI_API_KEY');
    const hasGroqKey = activeCreds.some((c) => c.type === 'GROQ_API_KEY');

    const computeEffective = (params: {
      isMock: boolean;
      serverEnabled: boolean;
      workspaceEnabled: boolean;
      needsCred: boolean;
      hasCred: boolean;
    }): AiProviderStatusItem['effectiveStatus'] => {
      if (params.isMock) {
        return params.workspaceEnabled ? 'mock_ready' : 'disabled_by_workspace';
      }
      if (!params.serverEnabled) return 'disabled_by_server';
      if (!params.workspaceEnabled) return 'disabled_by_workspace';
      if (params.needsCred && !params.hasCred) return 'missing_credential';
      return 'ready';
    };

    const providers: AiProviderStatusItem[] = [
      {
        provider: 'mock',
        displayName: 'Deterministic Mock (Local)',
        isMock: true,
        isHosted: false,
        serverEnabled: true,
        workspaceEnabled: policy.enabledProviders.includes('mock'),
        credentialPresent: true,
        effectiveStatus: computeEffective({
          isMock: true,
          serverEnabled: true,
          workspaceEnabled: policy.enabledProviders.includes('mock'),
          needsCred: false,
          hasCred: true,
        }),
        models: [...DEFAULT_ALLOWED_MODELS.mock],
        zeroCostNote: 'INR 0 offline deterministic provider for CI, tests, and local demos.',
        privacyNote: 'Never sends data over the network. Always clearly labeled MOCK.',
      },
      {
        provider: 'gemini',
        displayName: 'Google Gemini API (Free Tier Optional)',
        isMock: false,
        isHosted: true,
        serverEnabled: this.config.aiHostedProvidersEnabled,
        workspaceEnabled: policy.enabledProviders.includes('gemini') && policy.allowHostedProviders,
        credentialPresent: hasGeminiKey,
        effectiveStatus: computeEffective({
          isMock: false,
          serverEnabled: this.config.aiHostedProvidersEnabled,
          workspaceEnabled:
            policy.enabledProviders.includes('gemini') && policy.allowHostedProviders,
          needsCred: true,
          hasCred: hasGeminiKey,
        }),
        models: [...DEFAULT_ALLOWED_MODELS.gemini],
        zeroCostNote:
          'Disabled by default. Free tier exists without billing for selected Flash models; consumer Gemini subscriptions do not grant API credits.',
        privacyNote:
          'WARNING: Google may use Free Tier inputs/outputs for model improvement outside EEA/UK/CH. Never send confidential data.',
      },
      {
        provider: 'groq',
        displayName: 'Groq API (Free Tier Optional)',
        isMock: false,
        isHosted: true,
        serverEnabled: this.config.aiHostedProvidersEnabled,
        workspaceEnabled: policy.enabledProviders.includes('groq') && policy.allowHostedProviders,
        credentialPresent: hasGroqKey,
        effectiveStatus: computeEffective({
          isMock: false,
          serverEnabled: this.config.aiHostedProvidersEnabled,
          workspaceEnabled: policy.enabledProviders.includes('groq') && policy.allowHostedProviders,
          needsCred: true,
          hasCred: hasGroqKey,
        }),
        models: [...DEFAULT_ALLOWED_MODELS.groq],
        zeroCostNote:
          'Disabled by default. Free tier requires no credit card; enforces strict org-level RPM/RPD/TPM caps.',
        privacyNote:
          'Does not train on free-tier inputs by default; retains logs briefly for abuse/reliability monitoring.',
      },
      {
        provider: 'ollama',
        displayName: 'Ollama (Optional Local Loopback)',
        isMock: false,
        isHosted: false,
        serverEnabled: this.config.ollamaEnabled,
        workspaceEnabled: policy.enabledProviders.includes('ollama') && policy.allowLocalOllama,
        credentialPresent: true,
        effectiveStatus: computeEffective({
          isMock: false,
          serverEnabled: this.config.ollamaEnabled,
          workspaceEnabled: policy.enabledProviders.includes('ollama') && policy.allowLocalOllama,
          needsCred: false,
          hasCred: true,
        }),
        models: [...DEFAULT_ALLOWED_MODELS.ollama],
        zeroCostNote:
          'Disabled by default. Uses admin-configured loopback endpoint only; FlowForge never auto-downloads model weights.',
        privacyNote: 'Runs strictly on local loopback (127.0.0.1 / localhost).',
      },
    ];

    return {
      providers,
      mcpServerEnabled: this.config.mcpServerEnabled,
      availableMcpTools: [...MCP_TOOL_NAMES],
      liveWritePolicy: 'LIVE_WRITE_APPROVAL_REQUIRED',
    };
  }
}
