import type { AiProviderName } from '@flowforge/contracts';

export type ProviderErrorCategory =
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'AUTH_ERROR'
  | 'PROVIDER_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'CAPABILITY_UNSUPPORTED'
  | 'RESPONSE_TOO_LARGE'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'CANCELLED'
  | 'POLICY_BLOCKED'
  | 'QUOTA_EXCEEDED'
  | 'UNKNOWN';

export class ProviderError extends Error {
  readonly category: ProviderErrorCategory;
  readonly provider: AiProviderName;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly outcomeUncertain: boolean;

  constructor(params: {
    category: ProviderErrorCategory;
    provider: AiProviderName;
    message: string;
    retryable?: boolean;
    statusCode?: number;
    retryAfterMs?: number;
    outcomeUncertain?: boolean;
  }) {
    super(params.message);
    this.name = 'ProviderError';
    this.category = params.category;
    this.provider = params.provider;
    this.retryable = params.retryable ?? false;
    this.statusCode = params.statusCode;
    this.retryAfterMs = params.retryAfterMs;
    this.outcomeUncertain = params.outcomeUncertain ?? false;
  }
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ToolResult {
  readonly toolCallId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly output: Record<string, unknown>;
  readonly error?: string;
}

export interface ModelMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
}

export interface StructuredOutputRequest {
  readonly schemaId: string;
  readonly jsonSchema: Record<string, unknown>;
}

export interface StructuredOutputResult {
  readonly rawText: string;
  readonly parsed?: Record<string, unknown>;
  readonly valid: boolean;
  readonly errors?: readonly string[];
}

export interface ModelUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimated: boolean;
}

export interface ModelCapabilities {
  readonly provider: AiProviderName;
  readonly model: string;
  readonly supportsNativeTools: boolean;
  readonly supportsStructuredJson: boolean;
  readonly supportsStrictJsonSchema: boolean;
  readonly maxContextChars: number;
  readonly maxOutputTokens: number;
  readonly isMock: boolean;
  readonly isHosted: boolean;
  readonly requiresCredential: boolean;
}

export interface ProviderConfiguration {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly serverEnabled: boolean;
  readonly workspaceEnabled: boolean;
  readonly maxResponseBytes?: number;
}

export interface ModelRequest {
  readonly provider: AiProviderName;
  readonly model: string;
  readonly messages: readonly ModelMessage[];
  readonly tools?: readonly ToolDefinition[];
  readonly structuredOutput?: StructuredOutputRequest;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly temperature?: number;
  readonly mockScenario?: string;
  readonly stepIndex?: number;
}

export interface ModelResponse {
  readonly provider: AiProviderName;
  readonly model: string;
  readonly isMock: boolean;
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: ModelUsage;
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'error' | 'unknown';
  readonly latencyMs: number;
}

export interface LlmProvider {
  readonly name: AiProviderName;
  readonly isMock: boolean;
  readonly isHosted: boolean;
  getCapabilities(model: string): ModelCapabilities;
  generate(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse>;
}
