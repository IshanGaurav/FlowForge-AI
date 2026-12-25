import type { WorkspaceId } from '@flowforge/contracts';

export const CONNECTORS_PACKAGE_STATUS = 'planned-future-phase' as const;

export interface EffectRequest {
  readonly workspaceId: WorkspaceId;
  readonly logicalEffectKey: string;
  readonly connectorKind: 'github' | 'slack' | 'http';
  readonly action: string;
  readonly payload: Record<string, unknown>;
}

export interface EffectResult {
  readonly status: 'succeeded' | 'failed' | 'uncertain';
  readonly externalRef?: string;
  readonly output?: Record<string, unknown>;
}

export interface ReconciliationResult {
  readonly status: 'confirmed' | 'not_found' | 'uncertain';
  readonly externalRef?: string;
}

export interface EffectAdapter {
  execute(effect: EffectRequest): Promise<EffectResult>;
  reconcile(effect: EffectRequest): Promise<ReconciliationResult>;
}
