import { SsrfPolicyError, executeSsrfProtectedRequest } from '@flowforge/connectors';
import {
  MAX_OUTPUT_TOKENS_HARD_CAP,
  MAX_PROVIDER_RESPONSE_BYTES,
  getModelCapabilities,
} from '../capabilities';
import {
  ProviderError,
  type LlmProvider,
  type ModelCapabilities,
  type ModelRequest,
  type ModelResponse,
  type ProviderConfiguration,
  type ToolCall,
} from '../types';
import type { HostedTransportHooks } from './gemini-provider';

export const GROQ_API_HOST = 'api.groq.com' as const;

function mapGroqError(status: number, retryAfterHeader?: string): ProviderError {
  if (status === 429) {
    const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
    const retryAfterMs =
      Number.isFinite(parsedSec) && parsedSec > 0 ? Math.min(30_000, parsedSec * 1000) : 5000;
    return new ProviderError({
      category: 'RATE_LIMITED',
      provider: 'groq',
      message: 'Groq free-tier rate limit exceeded (HTTP 429).',
      retryable: true,
      statusCode: status,
      retryAfterMs,
    });
  }
  if (status === 401 || status === 403) {
    return new ProviderError({
      category: 'AUTH_ERROR',
      provider: 'groq',
      message: `Groq rejected authentication or permission (HTTP ${status}).`,
      retryable: false,
      statusCode: status,
    });
  }
  if (status >= 500) {
    return new ProviderError({
      category: 'PROVIDER_UNAVAILABLE',
      provider: 'groq',
      message: `Groq service returned HTTP ${status}.`,
      retryable: true,
      statusCode: status,
      outcomeUncertain: true,
    });
  }
  return new ProviderError({
    category: 'INVALID_REQUEST',
    provider: 'groq',
    message: `Groq request failed with HTTP ${status}.`,
    retryable: false,
    statusCode: status,
  });
}

/**
 * Real Groq OpenAI-compatible REST adapter routed strictly through the Phase 6 SSRF-protected
 * DNS-pinned HTTPS transport. Disabled by default under zero-cost policy.
 */
export class GroqLlmProvider implements LlmProvider {
  readonly name = 'groq' as const;
  readonly isMock = false;
  readonly isHosted = true;

  constructor(private readonly transportHooks?: HostedTransportHooks) {}

  getCapabilities(model: string): ModelCapabilities {
    return getModelCapabilities('groq', model);
  }

  async generate(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse> {
    if (!config.serverEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'groq',
        message:
          'Groq hosted provider is disabled by server policy (AI_HOSTED_PROVIDERS_ENABLED=false).',
        retryable: false,
      });
    }
    if (!config.workspaceEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'groq',
        message: 'Groq hosted provider is disabled by workspace AI policy.',
        retryable: false,
      });
    }
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new ProviderError({
        category: 'AUTH_ERROR',
        provider: 'groq',
        message: 'No active GROQ_API_KEY credential configured in this workspace.',
        retryable: false,
      });
    }

    const started = Date.now();
    const messages = request.messages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'tool',
          tool_call_id: m.toolCallId ?? 'tool-call',
          content: m.content,
        };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const payload: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: Math.min(request.maxOutputTokens, MAX_OUTPUT_TOKENS_HARD_CAP),
      temperature: request.temperature ?? 0,
    };
    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    } else if (request.structuredOutput) {
      payload.response_format = { type: 'json_object' };
    }

    try {
      const response = await executeSsrfProtectedRequest({
        method: 'POST',
        url: `https://${GROQ_API_HOST}/openai/v1/chat/completions`,
        headers: { 'content-type': 'application/json' },
        authHeaders: { authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify(payload),
        signal,
        policy: {
          allowedHosts: [GROQ_API_HOST],
          allowedPorts: [443],
          allowRedirects: false,
          maxResponseBytes: config.maxResponseBytes ?? MAX_PROVIDER_RESPONSE_BYTES,
          timeoutMs: request.timeoutMs,
          dnsResolver: this.transportHooks?.dnsResolver,
        },
        requestImpl: this.transportHooks?.requestImpl,
      });

      if (response.status < 200 || response.status >= 300) {
        throw mapGroqError(response.status, response.headers['retry-after']);
      }

      const data = JSON.parse(response.body.toString('utf8')) as {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string;
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const choice = data.choices?.[0];
      const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? [])
        .filter((tc) => typeof tc.function?.name === 'string')
        .map((tc, idx) => {
          let parsedArgs: Record<string, unknown> = {};
          if (typeof tc.function?.arguments === 'string') {
            try {
              const raw = JSON.parse(tc.function.arguments);
              if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                parsedArgs = raw as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          }
          return {
            id: tc.id ?? `groq-call-${idx}`,
            name: tc.function!.name!,
            arguments: parsedArgs,
          };
        });

      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;
      const totalTokens = data.usage?.total_tokens ?? promptTokens + completionTokens;

      return {
        provider: 'groq',
        model: request.model,
        isMock: false,
        content: (choice?.message?.content ?? '').trim(),
        toolCalls,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          estimated: data.usage?.total_tokens === undefined,
        },
        finishReason:
          toolCalls.length > 0
            ? 'tool_calls'
            : choice?.finish_reason === 'length'
              ? 'length'
              : 'stop',
        latencyMs: Math.max(1, Date.now() - started),
      };
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof SsrfPolicyError) {
        if (err.code === 'REQUEST_TIMEOUT') {
          throw new ProviderError({
            category: 'TIMEOUT',
            provider: 'groq',
            message: err.message,
            retryable: true,
            outcomeUncertain: true,
          });
        }
        if (err.code === 'REQUEST_ABORTED') {
          throw new ProviderError({
            category: 'CANCELLED',
            provider: 'groq',
            message: err.message,
            retryable: false,
            outcomeUncertain: true,
          });
        }
        if (err.code === 'RESPONSE_TOO_LARGE') {
          throw new ProviderError({
            category: 'RESPONSE_TOO_LARGE',
            provider: 'groq',
            message: err.message,
            retryable: false,
            outcomeUncertain: true,
          });
        }
        throw new ProviderError({
          category: 'PROVIDER_UNAVAILABLE',
          provider: 'groq',
          message: `Groq outbound transport error (${err.code}).`,
          retryable: true,
          outcomeUncertain: true,
        });
      }
      throw new ProviderError({
        category: 'UNKNOWN',
        provider: 'groq',
        message: 'Unexpected error invoking Groq provider.',
        retryable: false,
        outcomeUncertain: true,
      });
    }
  }
}
