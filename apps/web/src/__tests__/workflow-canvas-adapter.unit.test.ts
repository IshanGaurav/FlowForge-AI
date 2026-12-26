import { describe, expect, it } from 'vitest';
import { NODE_REGISTRY_SPEC, NodeTypeSchema, type WorkflowDefinition } from '@flowforge/contracts';
import {
  canvasToWorkflow,
  computeDeterministicLayout,
  createHistory,
  createNodeForType,
  getDefaultNodeConfig,
  isDraftDirty,
  pushHistory,
  redoHistory,
  serializeDraftFingerprint,
  undoHistory,
  validateCanvasConnection,
  workflowToCanvas,
} from '../lib/workflow-canvas-adapter';

const BRANCHING_DEF: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', label: 'Start', config: { description: 'run' } },
    {
      id: 'check',
      type: 'condition',
      config: { field: 'input.severity', operator: 'equals', value: 'high' },
    },
    { id: 'yes', type: 'transform', config: { fields: { route: 'pager', active: true } } },
    { id: 'no', type: 'transform', config: { fields: { route: 'queue', count: 1 } } },
    { id: 'merge', type: 'join', config: { strategy: 'waitForAllActive' } },
    { id: 'end', type: 'output', config: { label: 'final' } },
  ],
  edges: [
    { from: 'start', to: 'check', port: 'default' },
    { from: 'check', to: 'yes', port: 'true' },
    { from: 'check', to: 'no', port: 'false' },
    { from: 'yes', to: 'merge', port: 'default' },
    { from: 'no', to: 'merge', port: 'default' },
    { from: 'merge', to: 'end', port: 'default' },
  ],
};

describe('workflow-canvas-adapter (unit)', () => {
  it('round-trips canonical definitions without losing semantics or leaking React Flow UI state', () => {
    const layout = computeDeterministicLayout(BRANCHING_DEF);
    const canvas = workflowToCanvas(BRANCHING_DEF, layout);
    const roundTripped = canvasToWorkflow(canvas.nodes, canvas.edges, { x: 10, y: 20, zoom: 1.25 });

    expect(roundTripped.definition).toEqual(BRANCHING_DEF);
    expect(roundTripped.layout.nodes.start).toEqual(layout.nodes.start);
    expect(roundTripped.layout.viewport).toEqual({ x: 10, y: 20, zoom: 1.25 });

    // Confirm temporary React Flow keys never leak into canonical workflow definition.
    for (const node of roundTripped.definition.nodes) {
      expect(
        Object.keys(node)
          .sort()
          .every((k) => ['id', 'type', 'label', 'config'].includes(k)),
      ).toBe(true);
    }
    for (const edge of roundTripped.definition.edges) {
      expect(Object.keys(edge).sort()).toEqual(['from', 'port', 'to']);
    }
  });

  it('validates all 13 node default configs against shared NODE_REGISTRY_SPEC schemas', () => {
    for (const nodeType of NodeTypeSchema.options) {
      const cfg = getDefaultNodeConfig(nodeType);
      const parsed = NODE_REGISTRY_SPEC[nodeType].configSchema.safeParse(cfg);
      expect(parsed.success, `Default config invalid for ${nodeType}`).toBe(true);
    }
  });

  it('rejects self-loops, duplicates, invalid ports, trigger inbound, output outbound, and cycles', () => {
    const { nodes, edges } = workflowToCanvas(BRANCHING_DEF);

    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'yes',
        target: 'yes',
        sourceHandle: 'default',
      }).code,
    ).toBe('SELF_LOOP');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'check',
        target: 'yes',
        sourceHandle: 'true',
      }).code,
    ).toBe('DUPLICATE_EDGE');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'yes',
        target: 'end',
        sourceHandle: 'bogus',
      }).code,
    ).toBe('INVALID_OUTPUT_PORT');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'yes',
        target: 'start',
        sourceHandle: 'default',
      }).code,
    ).toBe('TRIGGER_INBOUND_FORBIDDEN');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'end',
        target: 'yes',
        sourceHandle: 'default',
      }).code,
    ).toBe('OUTPUT_OUTBOUND_FORBIDDEN');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'merge',
        target: 'check',
        sourceHandle: 'default',
      }).code,
    ).toBe('CYCLE_DETECTED');
    expect(
      validateCanvasConnection(nodes, edges, {
        source: 'start',
        target: 'end',
        sourceHandle: 'default',
      }).valid,
    ).toBe(true);
  });

  it('generates unique NodeIdSchema-compatible IDs and supports undo/redo & dirty state', () => {
    const existing = new Set<string>(['transform']);
    const added = createNodeForType('transform', existing, { x: 100, y: 200 });
    expect(added.id).toBe('transform_2');

    const initial = workflowToCanvas(BRANCHING_DEF);
    const h0 = createHistory(initial);
    const h1 = pushHistory(h0, { nodes: [...initial.nodes, added], edges: initial.edges });
    expect(h1.present.nodes).toHaveLength(initial.nodes.length + 1);
    const hUndo = undoHistory(h1);
    expect(hUndo.present.nodes).toHaveLength(initial.nodes.length);
    const hRedo = redoHistory(hUndo);
    expect(hRedo.present.nodes).toHaveLength(initial.nodes.length + 1);

    const layout = computeDeterministicLayout(BRANCHING_DEF);
    const fp1 = serializeDraftFingerprint({
      name: 'WF',
      description: '',
      definition: BRANCHING_DEF,
      layout,
    });
    const fp2 = serializeDraftFingerprint({
      name: 'WF',
      description: '',
      definition: BRANCHING_DEF,
      layout: { ...layout, nodes: { ...layout.nodes, start: { x: 999, y: 999 } } },
    });
    expect(isDraftDirty(fp1, fp1)).toBe(false);
    expect(isDraftDirty(fp1, fp2)).toBe(true);
  });
});
