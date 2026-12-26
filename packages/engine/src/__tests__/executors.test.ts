import { describe, expect, it } from 'vitest';
import {
  createDefaultNodeExecutorRegistry,
  executeNodeWithGuards,
  type NodeExecutionContext,
} from '../executors';
import { parseSafeDataPath, resolveSafeDataPath } from '../data-path';
import { ExecutionError } from '../retry-policy';

function makeContext(overrides: Partial<NodeExecutionContext> = {}): NodeExecutionContext {
  return {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    runId: '00000000-0000-4000-8000-000000000002',
    nodeId: 'test',
    nodeType: 'transform',
    attemptNo: 1,
    fenceToken: 1n,
    signal: new AbortController().signal,
    runInput: { issue: { severity: 'high', score: 90, tags: ['prod', 'urgent'] } },
    predecessorOutputs: {},
    allNodeOutputs: {},
    activePredecessorIds: [],
    ...overrides,
  };
}

describe('safe data path and deterministic node executors', () => {
  it('resolves nested paths safely and rejects prototype pollution segments', () => {
    expect(parseSafeDataPath('issue.tags[1]')).toEqual(['issue', 'tags', 1]);
    expect(resolveSafeDataPath({ issue: { tags: ['a', 'b'] } }, 'issue.tags[1]')).toEqual({
      found: true,
      value: 'b',
    });
    expect(resolveSafeDataPath({}, 'toString')).toEqual({ found: false, value: undefined });
    expect(() => parseSafeDataPath('__proto__.polluted')).toThrow(ExecutionError);
    expect(() => parseSafeDataPath('constructor.prototype')).toThrow(ExecutionError);
  });

  it('executes manualTrigger, transform, condition, join, and output nodes', async () => {
    const registry = createDefaultNodeExecutorRegistry();

    const triggerRes = await executeNodeWithGuards(
      registry,
      { id: 'start', type: 'manualTrigger', config: { description: 'run' } },
      makeContext({ nodeId: 'start', nodeType: 'manualTrigger' }),
    );
    expect(triggerRes.activePorts).toEqual(['default']);
    expect(triggerRes.output.trigger).toBe('manual');

    const transformRes = await executeNodeWithGuards(
      registry,
      {
        id: 'tx',
        type: 'transform',
        config: { fields: { sev: '$input.issue.severity', label: 'triage' } },
      },
      makeContext({ nodeId: 'tx', nodeType: 'transform' }),
    );
    expect(transformRes.output).toEqual({ sev: 'high', label: 'triage' });

    const condTrue = await executeNodeWithGuards(
      registry,
      {
        id: 'c1',
        type: 'condition',
        config: { field: 'input.issue.score', operator: 'gte', value: 80 },
      },
      makeContext({ nodeId: 'c1', nodeType: 'condition' }),
    );
    expect(condTrue.activePorts).toEqual(['true']);

    const condFalse = await executeNodeWithGuards(
      registry,
      {
        id: 'c2',
        type: 'condition',
        config: { field: 'input.issue.severity', operator: 'equals', value: 'low' },
      },
      makeContext({ nodeId: 'c2', nodeType: 'condition' }),
    );
    expect(condFalse.activePorts).toEqual(['false']);

    const joinRes = await executeNodeWithGuards(
      registry,
      { id: 'j', type: 'join', config: { strategy: 'waitForAllActive' } },
      makeContext({
        nodeId: 'j',
        nodeType: 'join',
        activePredecessorIds: ['b', 'a'],
        predecessorOutputs: { b: { beta: 2 }, a: { alpha: 1 } },
      }),
    );
    expect(joinRes.output.activeBranches).toEqual(['a', 'b']);
    expect(joinRes.output.merged).toEqual({ alpha: 1, beta: 2 });

    const outRes = await executeNodeWithGuards(
      registry,
      { id: 'end', type: 'output', config: { label: 'final' } },
      makeContext({
        nodeId: 'end',
        nodeType: 'output',
        activePredecessorIds: ['j'],
        predecessorOutputs: { j: joinRes.output },
      }),
    );
    expect(outRes.activePorts).toEqual([]);
    expect(outRes.output.label).toBe('final');
  });

  it('rejects unsupported node types and unsafe data references', async () => {
    const registry = createDefaultNodeExecutorRegistry();

    await expect(
      executeNodeWithGuards(
        registry,
        {
          id: 'gh',
          type: 'githubRead',
          config: { operation: 'listIssues', owner: 'org', repo: 'repo' },
        },
        makeContext({ nodeId: 'gh', nodeType: 'githubRead' }),
      ),
    ).rejects.toMatchObject({ errorClass: 'PERMANENT', code: 'UNSUPPORTED_NODE_TYPE' });

    await expect(
      executeNodeWithGuards(
        registry,
        {
          id: 'tx',
          type: 'transform',
          config: { fields: { bad: '$input.__proto__.x' } },
        },
        makeContext({ nodeId: 'tx', nodeType: 'transform' }),
      ),
    ).rejects.toMatchObject({ errorClass: 'PERMANENT', code: 'UNSAFE_DATA_PATH' });
  });

  it('enforces abort signals and output byte limits', async () => {
    const registry = createDefaultNodeExecutorRegistry();
    const controller = new AbortController();
    controller.abort();

    await expect(
      executeNodeWithGuards(
        registry,
        { id: 'start', type: 'manualTrigger', config: {} },
        makeContext({ signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ errorClass: 'CANCELLED', code: 'EXECUTION_ABORTED' });

    await expect(
      executeNodeWithGuards(
        registry,
        { id: 'tx', type: 'transform', config: { fields: { msg: 'hello world' } } },
        makeContext(),
        { maxOutputBytes: 5 },
      ),
    ).rejects.toMatchObject({ errorClass: 'PERMANENT', code: 'OUTPUT_TOO_LARGE' });
  });
});
