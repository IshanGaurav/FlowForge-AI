import { z } from 'zod';
import { NodeTypeSchema } from './enums';
import { NodeIdSchema } from './identifiers';
import { AgentOutputSchemaIdSchema, AiProviderNameSchema, MCP_OPS_SERVER_ID } from './agent';
import type { NodeType } from './enums';

export const WORKFLOW_SCHEMA_VERSION = 1 as const;
export const WORKFLOW_MAX_NODES = 100;
export const WORKFLOW_MAX_EDGES = 200;
export const WORKFLOW_MAX_DEFINITION_BYTES = 262_144; // 256 KiB

export const TRIGGER_NODE_TYPES: readonly NodeType[] = [
  'manualTrigger',
  'webhookTrigger',
  'scheduleTrigger',
];

export const TRIGGER_NODE_TYPE_SET: ReadonlySet<NodeType> = new Set(TRIGGER_NODE_TYPES);

export type NodeExecutionPolicy =
  | 'deterministic'
  | 'trigger_event'
  | 'live_read_connector'
  | 'fixture_write_connector'
  | 'ai_agent'
  | 'human_approval';

/**
 * Node registry metadata aligned with Phase 1 Section 5 & Phase 6/7 policies.
 * - Deterministic nodes (`manualTrigger`, `transform`, `condition`, `join`, `output`) execute directly.
 * - Event triggers (`webhookTrigger`, `scheduleTrigger`) execute via verified trigger contexts.
 * - Read connectors (`githubRead`, `httpRequest` GET) support authorized live & fixture transports.
 * - Write connectors (`githubAction`, `slackNotify`, `httpRequest` write) require the durable external
 *   effect ledger; fixture writes run in fixture mode while live writes remain gated until Phase 8.
 * - `aiAgent` (Phase 7) executes via bounded durable agent loop with atomic quotas and read-only MCP tools.
 * - `humanApproval` (Phase 8) pauses durably with exact-action proposal digest binding until an authorized decision.
 */
export interface NodeRegistryEntry {
  readonly type: NodeType;
  readonly label: string;
  readonly category: 'trigger' | 'logic' | 'connector' | 'ai' | 'approval' | 'output';
  readonly allowedOutputPorts: readonly string[];
  readonly minInboundEdges: number;
  readonly maxInboundEdges: number | null;
  readonly executableInCurrentPhase: boolean;
  readonly executionPolicy: NodeExecutionPolicy;
  readonly configSchema: z.ZodType;
}

const EmptyConfigSchema = z.object({}).strict();

const SafeFieldPathSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.$[\]-]+$/, 'Must be a safe data path without code expressions');

const SafeCronSchema = z
  .string()
  .trim()
  .min(9)
  .max(100)
  .regex(/^[0-9*/,\- ]+$/, 'Cron expression must contain only standard 5-field ASCII characters');

const BaseNodeConfigCommon = {
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
};

export const NODE_REGISTRY_SPEC: Readonly<Record<NodeType, NodeRegistryEntry>> = {
  manualTrigger: {
    type: 'manualTrigger',
    label: 'Manual Trigger',
    category: 'trigger',
    allowedOutputPorts: ['default'],
    minInboundEdges: 0,
    maxInboundEdges: 0,
    executableInCurrentPhase: true,
    executionPolicy: 'deterministic',
    configSchema: z
      .object({
        description: z.string().max(240).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  webhookTrigger: {
    type: 'webhookTrigger',
    label: 'Webhook Trigger',
    category: 'trigger',
    allowedOutputPorts: ['default'],
    minInboundEdges: 0,
    maxInboundEdges: 0,
    executableInCurrentPhase: true,
    executionPolicy: 'trigger_event',
    configSchema: z
      .object({
        source: z.enum(['github']).default('github'),
        credentialRef: z.string().min(1).max(128).optional(),
        event: z.enum(['issues', 'pull_request', 'ping']).optional(),
        actions: z.array(z.string().min(1).max(40)).max(20).optional(),
        repository: z.string().min(3).max(200).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  scheduleTrigger: {
    type: 'scheduleTrigger',
    label: 'Schedule Trigger',
    category: 'trigger',
    allowedOutputPorts: ['default'],
    minInboundEdges: 0,
    maxInboundEdges: 0,
    executableInCurrentPhase: true,
    executionPolicy: 'trigger_event',
    configSchema: z
      .object({
        cron: SafeCronSchema,
        timeZone: z.literal('UTC').default('UTC'),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  transform: {
    type: 'transform',
    label: 'Transform',
    category: 'logic',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'deterministic',
    configSchema: z
      .object({
        fields: z.record(
          z.string().min(1).max(64),
          z.union([z.string().max(1024), z.number(), z.boolean(), z.null()]),
        ),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  condition: {
    type: 'condition',
    label: 'Condition',
    category: 'logic',
    allowedOutputPorts: ['true', 'false'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'deterministic',
    configSchema: z
      .object({
        field: SafeFieldPathSchema,
        operator: z.enum(['equals', 'notEquals', 'contains', 'exists', 'gt', 'gte', 'lt', 'lte']),
        value: z.union([z.string().max(512), z.number(), z.boolean(), z.null()]).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  join: {
    type: 'join',
    label: 'Join',
    category: 'logic',
    allowedOutputPorts: ['default'],
    minInboundEdges: 2,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'deterministic',
    configSchema: z
      .object({
        strategy: z.enum(['waitForAllActive']).default('waitForAllActive'),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  githubRead: {
    type: 'githubRead',
    label: 'GitHub Read',
    category: 'connector',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'live_read_connector',
    configSchema: z
      .object({
        credentialRef: z.string().min(1).max(128).optional(),
        operation: z.enum(['getIssue', 'listIssues', 'listPullRequests', 'getChecks']),
        owner: z.string().min(1).max(100),
        repo: z.string().min(1).max(100),
        issueNumber: z.number().int().positive().max(10_000_000).optional(),
        ref: z.string().min(1).max(200).optional(),
        state: z.enum(['open', 'closed', 'all']).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  githubAction: {
    type: 'githubAction',
    label: 'GitHub Action',
    category: 'connector',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'fixture_write_connector',
    configSchema: z
      .object({
        credentialRef: z.string().min(1).max(128).optional(),
        operation: z.enum(['addComment', 'addLabels']),
        owner: z.string().min(1).max(100),
        repo: z.string().min(1).max(100),
        issueNumber: z.number().int().positive().max(10_000_000).optional(),
        commentBody: z.string().min(1).max(4000).optional(),
        labels: z.array(z.string().trim().min(1).max(50)).min(1).max(10).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  httpRequest: {
    type: 'httpRequest',
    label: 'HTTP Request',
    category: 'connector',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'live_read_connector',
    configSchema: z
      .object({
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
        url: z.string().url().max(2048),
        credentialRef: z.string().min(1).max(128).optional(),
        headers: z.record(z.string().min(1).max(64), z.string().max(1024)).optional(),
        body: z.record(z.string(), z.unknown()).optional(),
        followRedirects: z.boolean().default(false).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  slackNotify: {
    type: 'slackNotify',
    label: 'Slack Notify',
    category: 'connector',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'fixture_write_connector',
    configSchema: z
      .object({
        credentialRef: z.string().min(1).max(128).optional(),
        channel: z.string().min(1).max(80),
        messageTemplate: z.string().min(1).max(2000),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  aiAgent: {
    type: 'aiAgent',
    label: 'AI Agent',
    category: 'ai',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'ai_agent',
    configSchema: z
      .object({
        provider: AiProviderNameSchema.default('mock'),
        model: z.string().min(1).max(120),
        instructions: z.string().min(1).max(4000),
        maxSteps: z.number().int().min(1).max(10).default(3),
        allowedTools: z.array(z.string().min(1).max(80)).max(20).default([]),
        outputSchema: AgentOutputSchemaIdSchema.optional(),
        maxToolCalls: z.number().int().min(0).max(10).optional(),
        maxTokens: z.number().int().min(200).max(64_000).optional(),
        credentialRef: z.string().trim().min(1).max(128).optional(),
        fallbackProvider: AiProviderNameSchema.optional(),
        fallbackModel: z.string().trim().min(1).max(128).optional(),
        mcpServer: z.literal(MCP_OPS_SERVER_ID).optional(),
        mockScenario: z.string().trim().max(64).optional(),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  humanApproval: {
    type: 'humanApproval',
    label: 'Human Approval',
    category: 'approval',
    allowedOutputPorts: ['default'],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'human_approval',
    configSchema: z
      .object({
        summary: z.string().min(1).max(500),
        targetActionNodeId: NodeIdSchema.optional(),
        proposalSourceNodeId: NodeIdSchema.optional(),
        expiryMinutes: z.number().int().min(5).max(10080).default(1440),
        rejectionBehavior: z.enum(['fail_run', 'skip_target']).default('fail_run'),
        ...BaseNodeConfigCommon,
      })
      .strict(),
  },
  output: {
    type: 'output',
    label: 'Output',
    category: 'output',
    allowedOutputPorts: [],
    minInboundEdges: 1,
    maxInboundEdges: null,
    executableInCurrentPhase: true,
    executionPolicy: 'deterministic',
    configSchema: EmptyConfigSchema.extend({
      label: z.string().max(120).optional(),
      ...BaseNodeConfigCommon,
    }),
  },
};

export const WorkflowNodeSchema = z.object({
  id: NodeIdSchema,
  type: NodeTypeSchema,
  label: z.string().min(1).max(120).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const WorkflowEdgeSchema = z.object({
  from: NodeIdSchema,
  to: NodeIdSchema,
  port: z.string().min(1).max(32).default('default'),
});

export const WorkflowDefinitionSchema = z.object({
  schemaVersion: z.literal(WORKFLOW_SCHEMA_VERSION),
  nodes: z.array(WorkflowNodeSchema).max(WORKFLOW_MAX_NODES),
  edges: z.array(WorkflowEdgeSchema).max(WORKFLOW_MAX_EDGES),
});

export const GraphValidationErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  category: z.enum(['structure', 'config', 'limit']),
  nodeId: z.string().optional(),
  edge: z
    .object({
      from: z.string(),
      to: z.string(),
      port: z.string(),
    })
    .optional(),
});

export const GraphValidationSummarySchema = z.object({
  valid: z.boolean(),
  structureValid: z.boolean(),
  configValid: z.boolean(),
  executableInCurrentPhase: z.boolean(),
  unsupportedExecutionNodeTypes: z.array(NodeTypeSchema).default([]),
  nodeCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  topologicalOrder: z.array(z.string()),
  errors: z.array(GraphValidationErrorSchema),
});

export const EXECUTABLE_NODE_TYPES: readonly NodeType[] = [
  'manualTrigger',
  'webhookTrigger',
  'scheduleTrigger',
  'transform',
  'condition',
  'join',
  'githubRead',
  'githubAction',
  'httpRequest',
  'slackNotify',
  'aiAgent',
  'humanApproval',
  'output',
];

export const EXECUTABLE_NODE_TYPE_SET: ReadonlySet<NodeType> = new Set(EXECUTABLE_NODE_TYPES);

export function isNodeTypeExecutable(type: NodeType): boolean {
  return NODE_REGISTRY_SPEC[type].executableInCurrentPhase;
}

export function findUnsupportedExecutionNodeTypes(definition: WorkflowDefinition): NodeType[] {
  const unsupported = new Set<NodeType>();
  for (const node of definition.nodes) {
    if (!isNodeTypeExecutable(node.type)) {
      unsupported.add(node.type);
    }
  }
  return Array.from(unsupported).sort();
}

export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;
export type GraphValidationError = z.infer<typeof GraphValidationErrorSchema>;
export type GraphValidationSummary = z.infer<typeof GraphValidationSummarySchema>;

export const DEFAULT_STARTER_WORKFLOW_DEFINITION: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'manualTrigger', config: { description: 'Manual starter trigger' } },
    { id: 'format', type: 'transform', config: { fields: { status: 'draft' } } },
    { id: 'end', type: 'output', config: {} },
  ],
  edges: [
    { from: 'start', to: 'format', port: 'default' },
    { from: 'format', to: 'end', port: 'default' },
  ],
};
