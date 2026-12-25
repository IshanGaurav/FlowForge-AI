import type { WorkspaceId } from '@flowforge/contracts';

export const AGENT_PACKAGE_STATUS = 'planned-future-phase' as const;

export interface ModelRequest {
  readonly provider: 'gemini' | 'groq' | 'ollama' | 'mock';
  readonly model: string;
  readonly prompt: string;
  readonly maxOutputTokens: number;
}

export interface ModelResponse {
  readonly content: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface LlmProvider {
  generate(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse>;
}

export interface ToolRequest {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

export interface ToolResult {
  readonly ok: boolean;
  readonly output: Record<string, unknown>;
}

export interface ToolPolicy {
  isToolAllowed(workspaceId: WorkspaceId, toolName: string): boolean;
}

export interface ToolExecutor {
  invoke(request: ToolRequest, workspaceId: WorkspaceId): Promise<ToolResult>;
}
