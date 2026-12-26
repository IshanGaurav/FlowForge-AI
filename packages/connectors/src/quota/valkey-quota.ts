import { ExecutionError } from '@flowforge/engine';

export interface EvalRedisClient {
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/**
 * Atomic Lua script enforcing BOTH per-workspace and global fixed-window quotas
 * across independent worker processes. Neither counter increments if either cap
 * would be exceeded.
 */
const ATOMIC_QUOTA_LUA = `
local wsKey = KEYS[1]
local globalKey = KEYS[2]
local wsLimit = tonumber(ARGV[1])
local globalLimit = tonumber(ARGV[2])
local windowSec = tonumber(ARGV[3])

local wsCurrent = tonumber(redis.call('GET', wsKey) or '0')
local globalCurrent = tonumber(redis.call('GET', globalKey) or '0')

if wsCurrent >= wsLimit then
  local ttl = redis.call('TTL', wsKey)
  if ttl < 1 then ttl = windowSec end
  return {0, 1, ttl}
end

if globalCurrent >= globalLimit then
  local ttl = redis.call('TTL', globalKey)
  if ttl < 1 then ttl = windowSec end
  return {0, 2, ttl}
end

local nextWs = redis.call('INCR', wsKey)
if nextWs == 1 then redis.call('EXPIRE', wsKey, windowSec) end
local nextGlobal = redis.call('INCR', globalKey)
if nextGlobal == 1 then redis.call('EXPIRE', globalKey, windowSec) end

return {1, nextWs, nextGlobal}
`;

export interface ConnectorQuotaConfig {
  readonly perWorkspacePerMin: number;
  readonly globalPerMin: number;
  readonly windowSeconds?: number;
}

/**
 * Cluster-wide atomic Valkey connector request quota limiter.
 * Strictly fails closed (`DEPENDENCY_UNAVAILABLE`) if Valkey cannot be reached.
 */
export class ValkeyConnectorQuota {
  private readonly redis: EvalRedisClient;
  private readonly config: ConnectorQuotaConfig;

  constructor(redis: EvalRedisClient, config: ConnectorQuotaConfig) {
    this.redis = redis;
    this.config = config;
  }

  async consumeOrThrow(workspaceId: string, scope = 'connector'): Promise<void> {
    const windowSec = this.config.windowSeconds ?? 60;
    const bucket = Math.floor(Date.now() / (windowSec * 1000));
    const wsKey = `ff:quota:${scope}:ws:${workspaceId}:${bucket}`;
    const globalKey = `ff:quota:${scope}:global:${bucket}`;

    let raw: unknown;
    try {
      raw = await this.redis.eval(
        ATOMIC_QUOTA_LUA,
        2,
        wsKey,
        globalKey,
        this.config.perWorkspacePerMin,
        this.config.globalPerMin,
        windowSec,
      );
    } catch {
      throw new ExecutionError(
        'DEPENDENCY_UNAVAILABLE',
        'QUOTA_SERVICE_UNAVAILABLE',
        'Connector quota service (Valkey) is unavailable; failing closed.',
      );
    }

    if (!Array.isArray(raw) || raw.length < 3) {
      throw new ExecutionError(
        'DEPENDENCY_UNAVAILABLE',
        'QUOTA_SERVICE_ERROR',
        'Unexpected quota limiter response.',
      );
    }

    const allowed = Number(raw[0]) === 1;
    if (!allowed) {
      const reason = Number(raw[1]) === 1 ? 'workspace' : 'global';
      const retryAfterSec = Math.max(1, Number(raw[2]) || windowSec);
      throw new ExecutionError(
        'TRANSIENT',
        reason === 'workspace'
          ? 'WORKSPACE_CONNECTOR_QUOTA_EXCEEDED'
          : 'GLOBAL_CONNECTOR_QUOTA_EXCEEDED',
        `Connector request quota exceeded (${reason} limit). Retry after ${retryAfterSec}s.`,
        { retryAfterMs: retryAfterSec * 1000 },
      );
    }
  }
}
