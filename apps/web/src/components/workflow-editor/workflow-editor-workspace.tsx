'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  addEdge,
  Background,
  Controls,
  EdgeChangeset,
  MiniMap,
  NodeChangeset,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';
import {
  AlertTriangle,
  ArrowLeft,
  Braces,
  History,
  LayoutGrid,
  PanelLeft,
  PanelRight,
  Play,
  Redo2,
  RefreshCw,
  Rocket,
  Save,
  ShieldAlert,
  Undo2,
  Webhook,
  X,
} from 'lucide-react';
import {
  WORKFLOW_MAX_NODES,
  type GraphValidationError,
  type GraphValidationSummary,
  type NodeType,
  type WorkflowDefinition,
  type WorkflowDetail,
  type WorkflowVersionSummary,
} from '@flowforge/contracts';
import { apiRuns, apiWorkflows, ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import {
  buildStableEdgeId,
  canvasToWorkflow,
  computeDeterministicLayout,
  createHistory,
  createNodeForType,
  generateUniqueNodeId,
  isDraftDirty,
  pushHistory,
  redoHistory,
  serializeDraftFingerprint,
  undoHistory,
  validateCanvasConnection,
  workflowToCanvas,
  type CanvasHistoryState,
  type FlowCanvasEdge,
  type FlowCanvasNode,
} from '@/lib/workflow-canvas-adapter';
import { AppShell } from '@/components/app-shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NodeInspector } from './node-inspector';
import { NodePalette } from './node-palette';
import { TriggersModal } from './triggers-modal';
import { ValidationPanel } from './validation-panel';
import { VersionHistoryModal } from './version-history-modal';
import { WorkflowNodeCard } from './workflow-node';

const NODE_TYPES = { flowforgeNode: WorkflowNodeCard };

interface WorkflowEditorWorkspaceProps {
  workflowId: string;
}

function WorkflowEditorInner({ workflowId }: WorkflowEditorWorkspaceProps) {
  const router = useRouter();
  const reactFlow = useReactFlow<FlowCanvasNode, FlowCanvasEdge>();
  const { user, activeWorkspace, csrfToken, can, handleSessionExpired } = useAuth();

  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionSummary[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [nodes, setNodes] = useState<FlowCanvasNode[]>([]);
  const [edges, setEdges] = useState<FlowCanvasEdge[]>([]);
  const [history, setHistory] = useState<CanvasHistoryState>(() =>
    createHistory({ nodes: [], edges: [] }),
  );
  const [savedFingerprint, setSavedFingerprint] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  const [validation, setValidation] = useState<GraphValidationSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [connectionHint, setConnectionHint] = useState<string | null>(null);
  const [conflictActive, setConflictActive] = useState(false);

  const [showPaletteMobile, setShowPaletteMobile] = useState(false);
  const [showInspectorMobile, setShowInspectorMobile] = useState(false);
  const [showVersionsModal, setShowVersionsModal] = useState(false);
  const [showTriggersModal, setShowTriggersModal] = useState(false);
  const [showJsonDrawer, setShowJsonDrawer] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);

  const [showRunModal, setShowRunModal] = useState(false);
  const [runInputJson, setRunInputJson] = useState('{}');
  const [runIdempotencyKey, setRunIdempotencyKey] = useState('');
  const [runModalError, setRunModalError] = useState<string | null>(null);

  const validationSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const skipNextAutoValidateRef = useRef(true);
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null);

  const readOnly = !workflow || !can('workflows:write') || workflow.archivedAt !== null;

  const hydrateFromWorkflow = useCallback((wf: WorkflowDetail) => {
    const snapshot = workflowToCanvas(wf.draftDefinition as WorkflowDefinition, wf.draftLayout);
    setWorkflow(wf);
    setName(wf.name);
    setDescription(wf.description ?? '');
    setNodes(snapshot.nodes);
    setEdges(snapshot.edges);
    setHistory(createHistory(snapshot));
    setSelectedNodeId(snapshot.nodes[0]?.id ?? null);
    const { definition, layout } = canvasToWorkflow(snapshot.nodes, snapshot.edges);
    setSavedFingerprint(
      serializeDraftFingerprint({
        name: wf.name,
        description: wf.description ?? '',
        definition,
        layout,
      }),
    );
    setJsonText(JSON.stringify(definition, null, 2));
    setConflictActive(false);
    skipNextAutoValidateRef.current = true;
  }, []);

  const loadWorkflow = useCallback(async () => {
    if (!activeWorkspace || !workflowId) {
      setLoading(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [wf, verRes] = await Promise.all([
        apiWorkflows.get(activeWorkspace.id, workflowId),
        apiWorkflows.listVersions(activeWorkspace.id, workflowId),
      ]);
      if (seq !== loadSeqRef.current) return;
      hydrateFromWorkflow(wf);
      setVersions(verRes.versions);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to load workflow.');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeWorkspace, workflowId, hydrateFromWorkflow, handleSessionExpired]);

  useEffect(() => {
    void loadWorkflow();
  }, [loadWorkflow]);

  const currentSerialized = useMemo(() => {
    const { definition, layout } = canvasToWorkflow(nodes, edges);
    return {
      definition,
      layout,
      fingerprint: serializeDraftFingerprint({
        name,
        description,
        definition,
        layout,
      }),
    };
  }, [nodes, edges, name, description]);

  const dirty = useMemo(
    () => (workflow ? isDraftDirty(savedFingerprint, currentSerialized.fingerprint) : false),
    [workflow, savedFingerprint, currentSerialized.fingerprint],
  );

  useEffect(() => {
    if (!dirty || readOnly) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty, readOnly]);

  const runValidation = useCallback(
    async (definitionOverride?: WorkflowDefinition) => {
      if (!activeWorkspace || !workflow || !csrfToken) return;
      const seq = ++validationSeqRef.current;
      try {
        const summary = await apiWorkflows.validate(
          activeWorkspace.id,
          workflow.id,
          csrfToken,
          definitionOverride ?? currentSerialized.definition,
        );
        if (seq !== validationSeqRef.current) return;
        setValidation(summary);
      } catch (err) {
        if (seq !== validationSeqRef.current) return;
        if (err instanceof ApiClientError && err.status === 401) {
          handleSessionExpired();
          return;
        }
        setError(err instanceof ApiClientError ? err.message : 'Validation request failed.');
      }
    },
    [activeWorkspace, workflow, csrfToken, currentSerialized.definition, handleSessionExpired],
  );

  // Debounced validation after graph edits (450ms)
  useEffect(() => {
    if (!workflow || !activeWorkspace || !csrfToken) return;
    if (skipNextAutoValidateRef.current) {
      skipNextAutoValidateRef.current = false;
      void runValidation(currentSerialized.definition);
      return;
    }
    const timer = setTimeout(() => {
      void runValidation(currentSerialized.definition);
    }, 450);
    return () => clearTimeout(timer);
  }, [currentSerialized.definition, workflow?.id, activeWorkspace?.id, csrfToken]);

  const commitCanvasSnapshot = useCallback(
    (nextNodes: FlowCanvasNode[], nextEdges: FlowCanvasEdge[]) => {
      setNodes(nextNodes);
      setEdges(nextEdges);
      setHistory((prev) => pushHistory(prev, { nodes: nextNodes, edges: nextEdges }));
      setConnectionHint(null);
    },
    [],
  );

  const handleNodesChange: OnNodesChange<FlowCanvasNode> = useCallback(
    (changes) => {
      if (readOnly) {
        // Still allow selection and internal measurement changes in read-only mode.
        const allowed = [...changes.getByType('select'), ...changes.getByType('dimensions')];
        if (allowed.length > 0) {
          setNodes((prev) => new NodeChangeset<FlowCanvasNode>(allowed).applyTo(prev));
        }
        return;
      }
      setNodes((prev) => {
        const next = changes.applyTo(prev);
        if (changes.getByType('remove').length > 0) {
          setHistory((h) => pushHistory(h, { nodes: next, edges }));
        }
        return next;
      });
    },
    [readOnly, edges],
  );

  const handleEdgesChange: OnEdgesChange<FlowCanvasEdge> = useCallback(
    (changes) => {
      if (readOnly) {
        const allowed = changes.getByType('select');
        if (allowed.length > 0) {
          setEdges((prev) => new EdgeChangeset<FlowCanvasEdge>(allowed).applyTo(prev));
        }
        return;
      }
      setEdges((prev) => {
        const next = changes.applyTo(prev);
        if (changes.getByType('remove').length > 0) {
          setHistory((h) => pushHistory(h, { nodes, edges: next }));
        }
        return next;
      });
    },
    [readOnly, nodes],
  );

  const handleNodeDragStop = useCallback(() => {
    if (readOnly) return;
    setHistory((prev) => pushHistory(prev, { nodes, edges }));
  }, [readOnly, nodes, edges]);

  const isValidConnection = useCallback(
    (connection: Edge | Connection) => {
      const check = validateCanvasConnection(nodes, edges, connection);
      if (!check.valid && check.message) {
        setConnectionHint(check.message);
      }
      return check.valid;
    },
    [nodes, edges],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (readOnly) return;
      const check = validateCanvasConnection(nodes, edges, connection);
      if (!check.valid) {
        setConnectionHint(check.message ?? 'Invalid connection.');
        return;
      }
      if (!connection.source || !connection.target) return;
      const port = connection.sourceHandle || 'default';
      const newEdge: FlowCanvasEdge = {
        id: buildStableEdgeId(connection.source, connection.target, port),
        source: connection.source,
        sourceHandle: port,
        target: connection.target,
        label: port === 'default' ? undefined : port,
        data: { port },
        type: 'smoothstep',
      };
      const nextEdges = addEdge(newEdge, edges);
      commitCanvasSnapshot(nodes, nextEdges);
    },
    [readOnly, nodes, edges, commitCanvasSnapshot],
  );

  const handleAddNode = useCallback(
    (type: NodeType, position?: { x: number; y: number }) => {
      if (readOnly) return;
      if (nodes.length >= WORKFLOW_MAX_NODES) {
        setError(`Maximum node limit (${WORKFLOW_MAX_NODES}) reached.`);
        return;
      }
      const existingIds = new Set(nodes.map((n) => n.id));
      const targetPos = position ?? {
        x: 120 + (nodes.length % 4) * 60,
        y: 120 + Math.floor(nodes.length / 4) * 140,
      };
      const created = createNodeForType(type, existingIds, targetPos);
      const nextNodes = [...nodes, created];
      commitCanvasSnapshot(nextNodes, edges);
      setSelectedNodeId(created.id);
      setShowPaletteMobile(false);
    },
    [readOnly, nodes, edges, commitCanvasSnapshot],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (readOnly) return;
      const nodeType = event.dataTransfer.getData('application/flowforge-node-type') as NodeType;
      if (!nodeType) return;
      const position = reactFlow.screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });
      handleAddNode(nodeType, position);
    },
    [readOnly, reactFlow, handleAddNode],
  );

  const handleUpdateNode = useCallback(
    (nodeId: string, patch: { label?: string; config?: Record<string, unknown> }) => {
      if (readOnly) return;
      setNodes((prev) => {
        const next = prev.map((n) => {
          if (n.id !== nodeId) return n;
          return {
            ...n,
            data: {
              ...n.data,
              ...(patch.label !== undefined ? { label: patch.label } : {}),
              ...(patch.config !== undefined ? { config: patch.config } : {}),
            },
          };
        });
        setHistory((h) => pushHistory(h, { nodes: next, edges }));
        return next;
      });
    },
    [readOnly, edges],
  );

  const handleDuplicateNode = useCallback(
    (nodeId: string) => {
      if (readOnly) return;
      const source = nodes.find((n) => n.id === nodeId);
      if (!source) return;
      if (nodes.length >= WORKFLOW_MAX_NODES) {
        setError(`Maximum node limit (${WORKFLOW_MAX_NODES}) reached.`);
        return;
      }
      const existingIds = new Set(nodes.map((n) => n.id));
      const newId = generateUniqueNodeId(source.data.nodeType, existingIds);
      const clone: FlowCanvasNode = {
        id: newId,
        type: 'flowforgeNode',
        position: { x: source.position.x + 48, y: source.position.y + 48 },
        data: {
          nodeType: source.data.nodeType,
          label: source.data.label ? `${source.data.label} Copy` : undefined,
          config: structuredClone(source.data.config ?? {}),
        },
      };
      commitCanvasSnapshot([...nodes, clone], edges);
      setSelectedNodeId(newId);
    },
    [readOnly, nodes, edges, commitCanvasSnapshot],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      if (readOnly) return;
      const nextNodes = nodes.filter((n) => n.id !== nodeId);
      const nextEdges = edges.filter((e) => e.source !== nodeId && e.target !== nodeId);
      commitCanvasSnapshot(nextNodes, nextEdges);
      if (selectedNodeId === nodeId) {
        setSelectedNodeId(null);
      }
    },
    [readOnly, nodes, edges, selectedNodeId, commitCanvasSnapshot],
  );

  const handleAutoLayout = useCallback(() => {
    const computed = computeDeterministicLayout(currentSerialized.definition);
    const nextNodes = nodes.map((node) => ({
      ...node,
      position: computed.nodes[node.id] ?? node.position,
    }));
    if (readOnly) {
      setNodes(nextNodes);
    } else {
      commitCanvasSnapshot(nextNodes, edges);
    }
    setTimeout(() => {
      void reactFlow.fitView({ padding: 0.3, duration: 250 });
    }, 60);
  }, [currentSerialized.definition, nodes, edges, readOnly, commitCanvasSnapshot, reactFlow]);

  const handleUndo = useCallback(() => {
    if (readOnly || history.past.length === 0) return;
    const next = undoHistory(history);
    setHistory(next);
    setNodes(next.present.nodes);
    setEdges(next.present.edges);
  }, [readOnly, history]);

  const handleRedo = useCallback(() => {
    if (readOnly || history.future.length === 0) return;
    const next = redoHistory(history);
    setHistory(next);
    setNodes(next.present.nodes);
    setEdges(next.present.edges);
  }, [readOnly, history]);

  const handleSave = useCallback(async () => {
    if (!activeWorkspace || !workflow || !csrfToken || readOnly) return;
    const seq = ++saveSeqRef.current;
    const { definition, layout, fingerprint } = currentSerialized;
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (!trimmedName) {
      setError('Workflow name cannot be empty.');
      return;
    }

    setBusy('save');
    setError(null);
    setNotice(null);
    try {
      const viewport = reactFlow.getViewport();
      const updated = await apiWorkflows.update(
        activeWorkspace.id,
        workflow.id,
        {
          expectedDraftRevision: workflow.draftRevision,
          name: trimmedName,
          description: trimmedDesc || null,
          draftDefinition: definition,
          draftLayout: {
            ...layout,
            viewport: {
              x: Math.round(viewport.x),
              y: Math.round(viewport.y),
              zoom: Math.min(4, Math.max(0.1, Number(viewport.zoom.toFixed(3)))),
            },
          },
        },
        csrfToken,
      );
      if (seq !== saveSeqRef.current) return;
      setWorkflow(updated);
      setSavedFingerprint(fingerprint);
      setConflictActive(false);
      setNotice(`Saved draft revision ${updated.draftRevision}.`);
    } catch (err) {
      if (seq !== saveSeqRef.current) return;
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      if (err instanceof ApiClientError && err.status === 409) {
        setConflictActive(true);
        setError(
          'Draft revision conflict (HTTP 409): another editor saved a newer revision. Reload latest or review your local edits.',
        );
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Failed to save draft.');
    } finally {
      if (seq === saveSeqRef.current) {
        setBusy(null);
      }
    }
  }, [
    activeWorkspace,
    workflow,
    csrfToken,
    readOnly,
    currentSerialized,
    name,
    description,
    reactFlow,
    handleSessionExpired,
  ]);

  const handlePublish = useCallback(async () => {
    if (!activeWorkspace || !workflow || !csrfToken || readOnly) return;
    if (dirty) {
      setError('Save your local draft changes before publishing.');
      return;
    }
    setBusy('publish');
    setError(null);
    setNotice(null);
    try {
      const result = await apiWorkflows.publish(
        activeWorkspace.id,
        workflow.id,
        workflow.draftRevision,
        csrfToken,
      );
      setWorkflow(result.workflow);
      setValidation(result.validation);
      setVersions((prev) => [result.version, ...prev.filter((v) => v.id !== result.version.id)]);
      setNotice(`Published immutable version v${result.version.version}.`);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        handleSessionExpired();
        return;
      }
      if (err instanceof ApiClientError && err.status === 409) {
        setConflictActive(true);
      }
      if (err instanceof ApiClientError) {
        const detailText =
          err.details.length > 0
            ? ` ${err.details.map((d) => `${d.field ?? 'graph'}: ${d.issue}`).join(' | ')}`
            : '';
        setError(`${err.message}${detailText}`);
      } else {
        setError('Publish failed.');
      }
    } finally {
      setBusy(null);
    }
  }, [activeWorkspace, workflow, csrfToken, readOnly, dirty, handleSessionExpired]);

  const handleRestoreVersionAsDraft = useCallback(
    (version: WorkflowVersionSummary) => {
      if (readOnly) return;
      const snapshot = workflowToCanvas(version.definition as WorkflowDefinition, version.layout);
      commitCanvasSnapshot(snapshot.nodes, snapshot.edges);
      setJsonText(JSON.stringify(version.definition, null, 2));
      setNotice(
        `Loaded snapshot v${version.version} into your local draft. Click Save Draft to persist as a new revision.`,
      );
      requestAnimationFrame(() => {
        void reactFlow.fitView({ padding: 0.2, duration: 250 });
      });
    },
    [readOnly, commitCanvasSnapshot, reactFlow],
  );

  const handleApplyJson = useCallback(() => {
    setJsonError(null);
    try {
      const parsed = JSON.parse(jsonText) as WorkflowDefinition;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray(parsed.nodes) ||
        !Array.isArray(parsed.edges)
      ) {
        setJsonError('Definition JSON must contain nodes[] and edges[] arrays.');
        return;
      }
      const { layout } = canvasToWorkflow(nodes, edges);
      const snapshot = workflowToCanvas(parsed, layout);
      commitCanvasSnapshot(snapshot.nodes, snapshot.edges);
      setShowJsonDrawer(false);
      setNotice('Applied JSON definition to the visual canvas.');
      requestAnimationFrame(() => {
        void reactFlow.fitView({ padding: 0.2, duration: 250 });
      });
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax.');
    }
  }, [jsonText, nodes, edges, commitCanvasSnapshot, reactFlow]);

  const handleRunSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeWorkspace || !workflow || !csrfToken || !workflow.activeVersionId) return;
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(runInputJson || '{}') as unknown;
    } catch {
      setRunModalError('Execution input must be valid JSON.');
      return;
    }
    if (parsedInput === null || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
      setRunModalError('Execution input must be a JSON object.');
      return;
    }

    setBusy('run');
    setRunModalError(null);
    try {
      const response = await apiRuns.create(
        activeWorkspace.id,
        workflow.id,
        {
          workflowVersionId: workflow.activeVersionId,
          input: parsedInput as Record<string, unknown>,
        },
        csrfToken,
        runIdempotencyKey || undefined,
      );
      setShowRunModal(false);
      router.push(`/executions/${response.run.id}`);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const detailText =
          err.details.length > 0
            ? ` ${err.details.map((d) => `${d.field ?? 'run'}: ${d.issue}`).join(' | ')}`
            : '';
        setRunModalError(`${err.message}${detailText}`);
      } else {
        setRunModalError('Failed to start workflow run.');
      }
    } finally {
      setBusy(null);
    }
  };

  const handleFocusIssue = useCallback(
    (issue: GraphValidationError) => {
      if (issue.nodeId) {
        const target = nodes.find((n) => n.id === issue.nodeId);
        if (target) {
          setSelectedNodeId(target.id);
          setNodes((prev) => prev.map((n) => ({ ...n, selected: n.id === target.id })));
          void reactFlow.setCenter(target.position.x + 110, target.position.y + 40, {
            zoom: 1,
            duration: 300,
          });
          setShowInspectorMobile(true);
        }
      } else if (issue.edge) {
        const targetEdge = edges.find(
          (e) =>
            e.source === issue.edge?.from &&
            e.target === issue.edge?.to &&
            (e.data?.port ?? e.sourceHandle ?? 'default') === issue.edge?.port,
        );
        if (targetEdge) {
          setEdges((prev) => prev.map((e) => ({ ...e, selected: e.id === targetEdge.id })));
        }
      }
    },
    [nodes, edges, reactFlow],
  );

  // Keyboard shortcuts for Save / Undo / Redo
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!readOnly && dirty && busy === null) {
          void handleSave();
        }
        return;
      }
      if (isInput) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [readOnly, dirty, busy, handleSave, handleUndo, handleRedo]);

  const errorNodeIds = useMemo(() => {
    const set = new Set<string>();
    for (const err of validation?.errors ?? []) {
      if (err.nodeId) set.add(err.nodeId);
    }
    return set;
  }, [validation]);

  const decoratedNodes = useMemo(
    () =>
      nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          hasError: errorNodeIds.has(node.id),
        },
      })),
    [nodes, errorNodeIds],
  );

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );

  if (!user) {
    return (
      <AppShell title="Workflow Studio">
        <Card>
          <CardHeader>
            <CardTitle>Authentication Required</CardTitle>
            <CardDescription>Sign in to open the visual workflow builder.</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/login">
              <Button>Sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </AppShell>
    );
  }

  return (
    <AppShell
      fullBleed
      title={workflow ? workflow.name : 'Workflow Studio'}
      statusBadge={
        workflow ? (
          <div className="hidden items-center gap-1.5 sm:flex">
            <Badge variant="neutral">rev {workflow.draftRevision}</Badge>
            {workflow.activeVersionNumber ? (
              <Badge variant="teal">v{workflow.activeVersionNumber}</Badge>
            ) : (
              <Badge variant="neutral">Unpublished</Badge>
            )}
            {dirty && (
              <Badge variant="amber" data-testid="unsaved-indicator">
                Unsaved
              </Badge>
            )}
            {workflow.archivedAt && <Badge variant="rose">Archived</Badge>}
          </div>
        ) : undefined
      }
    >
      <div className="flex h-[calc(100vh-4rem)] min-h-[580px] flex-col">
        {/* Top Editor Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#263042] bg-[#10141c] px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Link href="/workflows">
              <Button variant="ghost" size="icon" aria-label="Back to workflows">
                <ArrowLeft className="h-4 w-4" />
              </Button>
            </Link>
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setShowPaletteMobile((v) => !v)}
              aria-label="Toggle node palette"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <Input
              aria-label="Workflow name"
              value={name}
              disabled={readOnly}
              onChange={(e) => setName(e.target.value)}
              className="h-8 w-44 text-xs font-semibold sm:w-60"
            />
            <Input
              aria-label="Workflow description"
              value={description}
              disabled={readOnly}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional description"
              className="hidden h-8 w-52 text-xs xl:block"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={handleUndo}
              disabled={readOnly || history.past.length === 0}
              aria-label="Undo"
              title="Undo (Ctrl+Z)"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={handleRedo}
              disabled={readOnly || history.future.length === 0}
              aria-label="Redo"
              title="Redo (Ctrl+Y)"
            >
              <Redo2 className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleAutoLayout}
              title="Deterministic DAG auto-layout"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Layout</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setJsonText(JSON.stringify(currentSerialized.definition, null, 2));
                setJsonError(null);
                setShowJsonDrawer(true);
              }}
            >
              <Braces className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">JSON</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowVersionsModal(true)}
            >
              <History className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Versions ({versions.length})</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowTriggersModal(true)}
              data-testid="triggers-btn"
            >
              <Webhook className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Triggers</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void runValidation()}
              disabled={busy !== null}
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Validate</span>
            </Button>
            {!readOnly && (
              <Button
                type="button"
                size="sm"
                onClick={() => void handleSave()}
                disabled={busy !== null}
                data-testid="save-draft-btn"
              >
                <Save className="h-3.5 w-3.5" />
                {busy === 'save' ? 'Saving...' : 'Save Draft'}
              </Button>
            )}
            {can('workflows:publish') && workflow && !workflow.archivedAt && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handlePublish()}
                disabled={busy !== null || dirty || Boolean(validation && !validation.valid)}
                title={dirty ? 'Save draft changes before publishing' : 'Publish saved draft'}
                data-testid="publish-workflow-btn"
              >
                <Rocket className="h-3.5 w-3.5" />
                {busy === 'publish' ? 'Publishing...' : 'Publish'}
              </Button>
            )}
            {can('workflows:execute') && workflow?.activeVersionId && !workflow.archivedAt && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="border border-[#14b8a6]/40 text-[#5eead4] hover:bg-[#14b8a6]/15"
                onClick={() => {
                  setRunModalError(null);
                  setShowRunModal(true);
                }}
                data-testid="run-workflow-btn"
              >
                <Play className="h-3.5 w-3.5" />
                Run v{workflow.activeVersionNumber}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setShowInspectorMobile((v) => !v)}
              aria-label="Toggle node inspector"
            >
              <PanelRight className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Status Banners */}
        {(error || notice || connectionHint || conflictActive || (readOnly && workflow)) && (
          <div className="space-y-1 border-b border-[#263042] bg-[#0c0f14] px-3 py-1.5 text-xs">
            {readOnly && workflow && (
              <p className="text-[#94a3b8]">
                Read-only view (
                {workflow.archivedAt
                  ? 'archived workflow'
                  : `role: ${activeWorkspace?.role ?? 'VIEWER'}`}
                ).
              </p>
            )}
            {connectionHint && (
              <div className="flex items-center justify-between gap-2 rounded border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-2.5 py-1 text-[#fde68a]">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {connectionHint}
                </span>
                <button
                  type="button"
                  onClick={() => setConnectionHint(null)}
                  className="text-[#fde68a] hover:text-white cursor-pointer"
                  aria-label="Dismiss connection warning"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {conflictActive && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#f43f5e]/50 bg-[#f43f5e]/15 px-2.5 py-1.5 text-[#fecdd3]"
              >
                <span>
                  Conflict detected: this workflow was updated elsewhere. Reload the latest saved
                  revision or keep editing locally before reviewing.
                </span>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" onClick={() => void loadWorkflow()}>
                    <RefreshCw className="h-3 w-3" />
                    Reload Latest
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConflictActive(false)}>
                    Keep Local Edits
                  </Button>
                </div>
              </div>
            )}
            {error && !conflictActive && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-2.5 py-1 text-[#fecdd3]"
              >
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  aria-label="Dismiss error"
                  className="cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {notice && (
              <div
                role="status"
                className="flex items-center justify-between gap-2 rounded border border-[#14b8a6]/40 bg-[#14b8a6]/10 px-2.5 py-1 text-[#99f6e4]"
              >
                <span>{notice}</span>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  aria-label="Dismiss notice"
                  className="cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Main 3-Panel Visual Canvas Workspace */}
        {loading || !workflow ? (
          <div className="flex flex-1 items-center justify-center text-sm text-[#94a3b8]">
            {loading ? 'Loading workflow studio...' : 'Workflow not found.'}
          </div>
        ) : (
          <div className="relative grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[248px_1fr_300px]">
            {/* Left Node Palette */}
            <aside
              className={`${
                showPaletteMobile ? 'fixed inset-y-16 left-0 z-40 w-64 shadow-2xl' : 'hidden'
              } overflow-hidden border-r border-[#263042] lg:static lg:block lg:w-auto`}
            >
              <NodePalette disabled={readOnly} onAddNode={(type) => handleAddNode(type)} />
            </aside>

            {/* Center React Flow Canvas */}
            <div
              ref={canvasWrapperRef}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
              }}
              onDrop={handleDrop}
              className="relative min-h-[360px] min-w-0 bg-[#0b0e13]"
              data-testid="workflow-canvas"
            >
              <ReactFlow
                nodes={decoratedNodes}
                edges={edges}
                nodeTypes={NODE_TYPES}
                onNodesChange={handleNodesChange}
                onEdgesChange={handleEdgesChange}
                onNodeDragStop={handleNodeDragStop}
                onConnect={handleConnect}
                isValidConnection={isValidConnection}
                onNodeClick={(_event, node) => {
                  setSelectedNodeId(node.id);
                  setShowInspectorMobile(true);
                }}
                onPaneClick={() => setSelectedNodeId(null)}
                deleteKeyCode={readOnly ? null : ['Delete', 'Backspace']}
                fitView
                fitViewOptions={{ padding: 0.25 }}
                nodesDraggable={!readOnly}
                nodesConnectable={!readOnly}
              >
                <Background color="#1e293b" gap={24} size={1} />
                <Controls showInteractive={false} />
                <MiniMap pannable zoomable nodeColor="#334155" maskColor="rgba(12, 15, 20, 0.72)" />
              </ReactFlow>
            </div>

            {/* Right Node Inspector */}
            <aside
              className={`${
                showInspectorMobile ? 'fixed inset-y-16 right-0 z-40 w-72 shadow-2xl' : 'hidden'
              } overflow-hidden border-l border-[#263042] lg:static lg:block lg:w-auto`}
            >
              <NodeInspector
                workspaceId={activeWorkspace?.id ?? null}
                node={selectedNode}
                allNodes={nodes}
                errors={validation?.errors ?? []}
                readOnly={readOnly}
                onUpdateNode={handleUpdateNode}
                onDuplicateNode={handleDuplicateNode}
                onDeleteNode={handleDeleteNode}
              />
            </aside>
          </div>
        )}

        {/* Bottom Validation Panel */}
        <ValidationPanel validation={validation} onFocusIssue={handleFocusIssue} />
      </div>

      {/* Published Version History Modal */}
      {showVersionsModal && (
        <VersionHistoryModal
          versions={versions}
          activeVersionId={workflow?.activeVersionId ?? null}
          canRestore={!readOnly}
          onRestore={handleRestoreVersionAsDraft}
          onClose={() => setShowVersionsModal(false)}
        />
      )}

      {/* Webhook & Schedule Triggers Modal */}
      {showTriggersModal && activeWorkspace && workflow && (
        <TriggersModal
          workspaceId={activeWorkspace.id}
          workflowId={workflow.id}
          activeVersionId={workflow.activeVersionId}
          versions={versions}
          csrfToken={csrfToken}
          canWrite={can('workflows:write') && workflow.archivedAt === null}
          onClose={() => setShowTriggersModal(false)}
        />
      )}

      {/* Advanced JSON Drawer */}
      {showJsonDrawer && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Advanced workflow JSON editor"
          className="fixed inset-0 z-50 flex justify-end bg-black/70"
        >
          <div className="flex h-full w-full max-w-xl flex-col border-l border-[#263042] bg-[#10141c] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#263042] px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold text-[#eef2f7]">Canonical Definition JSON</h2>
                <p className="text-[11px] text-[#64748b]">
                  Executable schemaVersion: 1 graph (layout metadata stored separately).
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close JSON drawer"
                onClick={() => setShowJsonDrawer(false)}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="flex-1 p-4">
              <textarea
                aria-label="Canonical workflow JSON"
                value={jsonText}
                disabled={readOnly}
                onChange={(e) => setJsonText(e.target.value)}
                spellCheck={false}
                className="font-mono-tech h-full w-full resize-none rounded-md border border-[#263042] bg-[#0c0f14] p-3 text-xs leading-relaxed text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
              />
            </div>
            {jsonError && (
              <p role="alert" className="px-4 pb-2 text-xs text-[#fda4af]">
                {jsonError}
              </p>
            )}
            <div className="flex justify-end gap-2 border-t border-[#263042] px-4 py-3">
              <Button variant="secondary" onClick={() => setShowJsonDrawer(false)}>
                Close
              </Button>
              {!readOnly && <Button onClick={handleApplyJson}>Apply JSON to Canvas</Button>}
            </div>
          </div>
        </div>
      )}

      {/* Run Published Version Modal */}
      {showRunModal && workflow?.activeVersionId && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Run published workflow version"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
        >
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>Run Published v{workflow.activeVersionNumber}</CardTitle>
              <CardDescription>
                Executes the immutable published snapshot v{workflow.activeVersionNumber}. Local
                unsaved draft edits are never executed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={(e) => void handleRunSubmit(e)} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="modal-run-input">Execution Input (JSON object)</Label>
                  <textarea
                    id="modal-run-input"
                    value={runInputJson}
                    onChange={(e) => setRunInputJson(e.target.value)}
                    rows={5}
                    spellCheck={false}
                    className="font-mono-tech w-full rounded-md border border-[#263042] bg-[#0c0f14] p-2.5 text-xs text-[#eef2f7] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f59e0b]/70"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="modal-run-idem">Idempotency-Key (optional)</Label>
                  <Input
                    id="modal-run-idem"
                    value={runIdempotencyKey}
                    onChange={(e) => setRunIdempotencyKey(e.target.value)}
                    placeholder="e.g. studio-run-001"
                    maxLength={128}
                  />
                </div>
                {runModalError && (
                  <p role="alert" className="text-xs text-[#fda4af]">
                    {runModalError}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="secondary" onClick={() => setShowRunModal(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={busy !== null}>
                    <Play className="h-3.5 w-3.5" />
                    {busy === 'run' ? 'Starting...' : 'Start Execution'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}
    </AppShell>
  );
}

export function WorkflowEditorWorkspace({ workflowId }: WorkflowEditorWorkspaceProps) {
  return (
    <ReactFlowProvider>
      <WorkflowEditorInner workflowId={workflowId} />
    </ReactFlowProvider>
  );
}
