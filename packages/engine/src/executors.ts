import {
  NODE_OUTPUT_MAX_BYTES,
  NODE_REGISTRY_SPEC,
  RUN_INPUT_MAX_BYTES,
  type NodeId,
  type NodeType,
  type WorkflowNode,
  type WorkflowRunId,
  type WorkspaceId,
} from '@flowforge/contracts';
import {
  assertNoForbiddenKeys,
  resolveSafeDataPath,
  resolveValueReference,
  type DataReferenceContext,
} from './data-path';
import { ExecutionError } from './retry-policy';

export interface NodeExecutionContext {
  readonly workspaceId: WorkspaceId;
  readonly runId: WorkflowRunId;
  readonly nodeId: NodeId;
  readonly nodeType: NodeType;
  readonly attemptNo: number;
  readonly fenceToken: bigint;
  readonly signal: AbortSignal;
  readonly runInput: Record<string, unknown>;
  readonly predecessorOutputs: Record<string, Record<string, unknown>>;
  readonly allNodeOutputs: Record<string, Record<string, unknown>>;
  readonly activePredecessorIds: readonly string[];
}

export interface NodeResult {
  readonly output: Record<string, unknown>;
  readonly activePorts: readonly string[];
}

export interface NodeExecutor {
  readonly kind: NodeType;
  execute(ctx: NodeExecutionContext, config: unknown): Promise<NodeResult>;
}

function buildReferenceContext(ctx: NodeExecutionContext): DataReferenceContext {
  const sortedIds = [...ctx.activePredecessorIds].sort();
  let prev: Record<string, unknown> = {};

  if (sortedIds.length === 1) {
    prev = ctx.predecessorOutputs[sortedIds[0]!] ?? {};
  } else if (sortedIds.length > 1) {
    const merged: Record<string, unknown> = {};
    for (const id of sortedIds) {
      const branch = ctx.predecessorOutputs[id];
      if (branch && typeof branch === 'object') {
        Object.assign(merged, branch);
      }
    }
    prev = merged;
  }

  return {
    input: ctx.runInput,
    prev,
    nodes: ctx.allNodeOutputs,
  };
}

function assertBoundedJson(
  value: unknown,
  maxBytes: number,
  errorCode: string,
  label: string,
): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new ExecutionError('PERMANENT', errorCode, `${label} must be valid JSON.`);
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > maxBytes) {
    throw new ExecutionError(
      'PERMANENT',
      errorCode,
      `${label} size (${bytes} bytes) exceeds limit of ${maxBytes} bytes.`,
    );
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ExecutionError('CANCELLED', 'EXECUTION_ABORTED', 'Node execution was aborted.');
  }
}

const manualTriggerExecutor: NodeExecutor = {
  kind: 'manualTrigger',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { description?: string };
    return {
      output: {
        trigger: 'manual',
        description: config.description ?? null,
        input: ctx.runInput,
      },
      activePorts: ['default'],
    };
  },
};

const webhookTriggerExecutor: NodeExecutor = {
  kind: 'webhookTrigger',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { source?: string; event?: string };
    return {
      output: {
        trigger: 'webhook',
        source: config.source ?? 'github',
        event: config.event ?? null,
        input: ctx.runInput,
      },
      activePorts: ['default'],
    };
  },
};

const scheduleTriggerExecutor: NodeExecutor = {
  kind: 'scheduleTrigger',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { cron?: string; timeZone?: string };
    return {
      output: {
        trigger: 'schedule',
        cron: config.cron ?? null,
        timeZone: config.timeZone ?? 'UTC',
        input: ctx.runInput,
      },
      activePorts: ['default'],
    };
  },
};

/**
 * Safe template interpolation replacing `{{path.to.value}}` placeholders using
 * `resolveSafeDataPath` with strict prototype-pollution rejection and NO `eval`.
 */
export function interpolateSafeTemplate(
  template: string,
  context: DataReferenceContext,
  maxLength = 4000,
): string {
  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_.$[\]-]{1,128})\s*\}\}/g, (_m, raw) => {
    const path = String(raw).startsWith('$') ? String(raw).slice(1) : String(raw);
    const resolved = resolveSafeDataPath(context, path);
    if (!resolved.found || resolved.value === null || resolved.value === undefined) {
      return '';
    }
    if (typeof resolved.value === 'object') {
      try {
        return JSON.stringify(resolved.value).slice(0, 512);
      } catch {
        return '';
      }
    }
    return String(resolved.value);
  });
  return rendered.length > maxLength ? rendered.slice(0, maxLength) : rendered;
}

const transformExecutor: NodeExecutor = {
  kind: 'transform',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { fields: Record<string, string | number | boolean | null> };
    const refContext = buildReferenceContext(ctx);
    const output: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(config.fields)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new ExecutionError(
          'PERMANENT',
          'UNSAFE_OUTPUT_KEY',
          `Transform output field "${key}" is forbidden.`,
        );
      }
      output[key] = resolveValueReference(value, refContext);
    }

    return {
      output,
      activePorts: ['default'],
    };
  },
};

const conditionExecutor: NodeExecutor = {
  kind: 'condition',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as {
      field: string;
      operator: 'equals' | 'notEquals' | 'contains' | 'exists' | 'gt' | 'gte' | 'lt' | 'lte';
      value?: string | number | boolean | null;
    };

    const refContext = buildReferenceContext(ctx);
    const fieldPath = config.field.startsWith('$') ? config.field.slice(1) : config.field;

    let resolved: { found: boolean; value: unknown };
    if (
      fieldPath.startsWith('input.') ||
      fieldPath.startsWith('prev.') ||
      fieldPath.startsWith('nodes.')
    ) {
      resolved = resolveSafeDataPath(refContext, fieldPath);
    } else {
      const fromPrev = resolveSafeDataPath(refContext.prev, fieldPath);
      resolved = fromPrev.found ? fromPrev : resolveSafeDataPath(refContext.input, fieldPath);
    }

    let matched = false;
    const actual = resolved.value;
    const expected = config.value;

    switch (config.operator) {
      case 'exists':
        matched = resolved.found && actual !== null && actual !== undefined;
        break;
      case 'equals':
        matched = resolved.found && actual === expected;
        break;
      case 'notEquals':
        matched = !resolved.found || actual !== expected;
        break;
      case 'contains':
        if (!resolved.found || actual === null || actual === undefined) {
          matched = false;
        } else if (typeof actual === 'string' && typeof expected === 'string') {
          matched = actual.includes(expected);
        } else if (Array.isArray(actual)) {
          matched = actual.includes(expected);
        } else {
          throw new ExecutionError(
            'PERMANENT',
            'CONDITION_TYPE_ERROR',
            `Operator "contains" requires a string or array at field "${config.field}".`,
          );
        }
        break;
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        if (typeof actual !== 'number' || typeof expected !== 'number') {
          if (!resolved.found) {
            matched = false;
            break;
          }
          throw new ExecutionError(
            'PERMANENT',
            'CONDITION_TYPE_ERROR',
            `Operator "${config.operator}" requires numeric operands at field "${config.field}".`,
          );
        }
        if (config.operator === 'gt') matched = actual > expected;
        else if (config.operator === 'gte') matched = actual >= expected;
        else if (config.operator === 'lt') matched = actual < expected;
        else matched = actual <= expected;
        break;
      }
    }

    const selectedPort = matched ? 'true' : 'false';
    return {
      output: {
        matched,
        field: config.field,
        operator: config.operator,
        actualValue: resolved.found ? actual : null,
        selectedPort,
      },
      activePorts: [selectedPort],
    };
  },
};

const joinExecutor: NodeExecutor = {
  kind: 'join',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { strategy?: 'waitForAllActive' };
    const activeBranches = [...ctx.activePredecessorIds].sort();
    const branches: Record<string, Record<string, unknown>> = {};
    const merged: Record<string, unknown> = {};

    for (const branchId of activeBranches) {
      const branchOutput = ctx.predecessorOutputs[branchId] ?? {};
      branches[branchId] = branchOutput;
      Object.assign(merged, branchOutput);
    }

    return {
      output: {
        strategy: config.strategy ?? 'waitForAllActive',
        activeBranches,
        branches,
        merged,
      },
      activePorts: ['default'],
    };
  },
};

const outputExecutor: NodeExecutor = {
  kind: 'output',
  async execute(ctx, rawConfig) {
    throwIfAborted(ctx.signal);
    const config = rawConfig as { label?: string };
    const sources = [...ctx.activePredecessorIds].sort();
    const branches: Record<string, Record<string, unknown>> = {};

    for (const id of sources) {
      branches[id] = ctx.predecessorOutputs[id] ?? {};
    }

    const result = sources.length === 1 ? (ctx.predecessorOutputs[sources[0]!] ?? {}) : branches;

    return {
      output: {
        label: config.label ?? null,
        sources,
        result,
      },
      activePorts: [],
    };
  },
};

/**
 * Extensible registry mapping node types to genuine runtime executors.
 * Never fabricates success for unimplemented connector/AI/approval node types.
 */
export class NodeExecutorRegistry {
  private readonly executors = new Map<NodeType, NodeExecutor>();

  register(executor: NodeExecutor): this {
    this.executors.set(executor.kind, executor);
    return this;
  }

  has(kind: NodeType): boolean {
    return this.executors.has(kind);
  }

  get(kind: NodeType): NodeExecutor | undefined {
    return this.executors.get(kind);
  }

  listExecutableKinds(): NodeType[] {
    return Array.from(this.executors.keys()).sort();
  }
}

export function createDefaultNodeExecutorRegistry(): NodeExecutorRegistry {
  return new NodeExecutorRegistry()
    .register(manualTriggerExecutor)
    .register(webhookTriggerExecutor)
    .register(scheduleTriggerExecutor)
    .register(transformExecutor)
    .register(conditionExecutor)
    .register(joinExecutor)
    .register(outputExecutor);
}

export interface ExecuteNodeGuardsOptions {
  readonly defaultTimeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

/**
 * Executes a registered node with:
 * - Runtime config validation against `NODE_REGISTRY_SPEC`
 * - Input/output byte-size bounds
 * - Prototype-pollution key rejection
 * - Cooperative `AbortSignal` and bounded per-node timeout
 */
export async function executeNodeWithGuards(
  registry: NodeExecutorRegistry,
  node: WorkflowNode,
  ctx: NodeExecutionContext,
  options: ExecuteNodeGuardsOptions = {},
): Promise<NodeResult> {
  const executor = registry.get(node.type);
  if (!executor) {
    throw new ExecutionError(
      'PERMANENT',
      'UNSUPPORTED_NODE_TYPE',
      `Node type "${node.type}" is not executable in the current runtime.`,
    );
  }

  const spec = NODE_REGISTRY_SPEC[node.type];
  const parsedConfig = spec.configSchema.safeParse(node.config);
  if (!parsedConfig.success) {
    throw new ExecutionError(
      'PERMANENT',
      'INVALID_NODE_CONFIG',
      `Node "${node.id}" (${node.type}) configuration is invalid: ${parsedConfig.error.issues[0]?.message ?? 'schema mismatch'}.`,
    );
  }

  const maxInputBytes = options.maxInputBytes ?? RUN_INPUT_MAX_BYTES;
  const maxOutputBytes = options.maxOutputBytes ?? NODE_OUTPUT_MAX_BYTES;
  assertBoundedJson(ctx.runInput, maxInputBytes, 'INPUT_TOO_LARGE', 'Workflow input');
  assertNoForbiddenKeys(parsedConfig.data, `node.${node.id}.config`);

  const configRecord = parsedConfig.data as { timeoutMs?: number };
  const timeoutMs = configRecord.timeoutMs ?? options.defaultTimeoutMs ?? 15_000;

  const nodeAbortController = new AbortController();
  let timedOut = false;

  const onParentAbort = () => nodeAbortController.abort();
  if (ctx.signal.aborted) {
    throw new ExecutionError('CANCELLED', 'EXECUTION_ABORTED', 'Node execution was aborted.');
  }
  ctx.signal.addEventListener('abort', onParentAbort, { once: true });

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    nodeAbortController.abort();
  }, timeoutMs);
  timeoutHandle.unref?.();

  const guardedCtx: NodeExecutionContext = {
    ...ctx,
    signal: nodeAbortController.signal,
  };

  let abortListener: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortListener = () => {
      reject(
        timedOut
          ? new ExecutionError(
              'TIMEOUT',
              'NODE_EXECUTION_TIMEOUT',
              `Node "${node.id}" exceeded timeout of ${timeoutMs}ms.`,
            )
          : new ExecutionError('CANCELLED', 'EXECUTION_ABORTED', 'Node execution was aborted.'),
      );
    };
    nodeAbortController.signal.addEventListener('abort', abortListener, { once: true });
  });

  try {
    const result = await Promise.race([
      executor.execute(guardedCtx, parsedConfig.data),
      abortPromise,
    ]);

    assertNoForbiddenKeys(result.output, `node.${node.id}.output`);
    assertBoundedJson(result.output, maxOutputBytes, 'OUTPUT_TOO_LARGE', 'Node output');

    // Validate emitted ports against the registry spec.
    for (const port of result.activePorts) {
      if (!spec.allowedOutputPorts.includes(port)) {
        throw new ExecutionError(
          'PERMANENT',
          'INVALID_OUTPUT_PORT',
          `Node "${node.id}" emitted disallowed port "${port}".`,
        );
      }
    }

    return result;
  } finally {
    clearTimeout(timeoutHandle);
    ctx.signal.removeEventListener('abort', onParentAbort);
    if (abortListener) {
      nodeAbortController.signal.removeEventListener('abort', abortListener);
    }
  }
}
