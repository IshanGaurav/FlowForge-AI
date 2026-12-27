export const ENGINE_PACKAGE_STATUS = 'phase-4-execution-engine' as const;

export * from './canonical-json';
export * from './validate-workflow-graph';
export * from './state-machines';
export * from './retry-policy';
export * from './data-path';
export * from './runtime-resolver';
export * from './executors';
export * from './cron';
export * from './approvals';

export interface RunTransaction {
  readonly id: string;
}

export interface RunRepository {
  transaction<T>(fn: (tx: RunTransaction) => Promise<T>): Promise<T>;
}
