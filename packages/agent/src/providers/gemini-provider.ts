import {
  SsrfPolicyError,
  executeSsrfProtectedRequest,
  type DnsResolverFn,
} from '@flowforge/connectors';
import type https from 'node:https';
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

export const GEMINI_API_HOST = 'generativelanguage.googleapis.com' as const;

export interface HostedTransportHooks {
  readonly dnsResolver?: DnsResolverFn;
  readonly requestImpl?: typeof https.request;
}

function mapGeminiError(status: number): ProviderError {
  if (status === 429) {
    return new ProviderError({
      category: 'RATE_LIMITED',
      provider: 'gemini',
      message: 'Gemini free-tier rate limit exceeded (HTTP 429).',
      retryable: true,
      statusCode: status,
      retryAfterMs: 5000,
    });
  }
  if (status === 401 || status === 403) {
    return new ProviderError({
      category: 'AUTH_ERROR',
      provider: 'gemini',
      message: `Gemini rejected authentication or permission (HTTP ${status}).`,
      retryable: false,
      statusCode: status,
    });
  }
  if (status >= 500) {
    return new ProviderError({
      category: 'PROVIDER_UNAVAILABLE',
      provider: 'gemini',
      message: `Gemini service returned HTTP ${status}.`,
      retryable: true,
      statusCode: status,
      outcomeUncertain: true,
    });
  }
  return new ProviderError({
    category: 'INVALID_REQUEST',
    provider: 'gemini',
    message: `Gemini request failed with HTTP ${status}.`,
    retryable: false,
    statusCode: status,
  });
}

/**
 * Real Google Gemini REST adapter routed strictly through the Phase 6 SSRF-protected
 * DNS-pinned HTTPS transport. API key is transmitted via `x-goog-api-key` header only
 * (never in URL query parameters). Disabled by default under zero-cost policy.
 */
export class GeminiLlmProvider implements LlmProvider {
  readonly name = 'gemini' as const;
  readonly isMock = false;
  readonly isHosted = true;

  constructor(private readonly transportHooks?: HostedTransportHooks) {}

  getCapabilities(model: string): ModelCapabilities {
    return getModelCapabilities('gemini', model);
  }

  async generate(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse> {
    if (!config.serverEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'gemini',
        message:
          'Gemini hosted provider is disabled by server policy (AI_HOSTED_PROVIDERS_ENABLED=false).',
        retryable: false,
      });
    }
    if (!config.workspaceEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'gemini',
        message: 'Gemini hosted provider is disabled by workspace AI policy.',
        retryable: false,
      });
    }
    if (!config.apiKey || config.apiKey.trim().length === 0) {
      throw new ProviderError({
        category: 'AUTH_ERROR',
        provider: 'gemini',
        message: 'No active GEMINI_API_KEY credential configured in this workspace.',
        retryable: false,
      });
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(request.model)) {
      throw new ProviderError({
        category: 'INVALID_REQUEST',
        provider: 'gemini',
        message: 'Invalid Gemini model identifier.',
        retryable: false,
      });
    }

    const started = Date.now();
    const systemTexts = request.messages.filter((m) => m.role === 'system').map((m) => m.content);
    const contents = request.messages
      .filter((m) => m.role !== 'system')
      .map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: m.toolName ?? 'tool',
                  response: { content: m.content },
                },
              },
            ],
          };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'model',
            parts: m.toolCalls.map((tc) => ({
              functionCall: { name: tc.name, args: tc.arguments },
            })),
          };
        }
        return {
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        };
      });

    const payload: Record<string, unknown> = {
      contents,
      generationConfig: {
        maxOutputTokens: Math.min(request.maxOutputTokens, MAX_OUTPUT_TOKENS_HARD_CAP),
        temperature: request.temperature ?? 0,
        ...(request.structuredOutput ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (systemTexts.length > 0) {
      payload.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
    }
    if (request.tools && request.tools.length > 0) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
          })),
        },
      ];
    }

    const url = `https://${GEMINI_API_HOST}/v1beta/models/${encodeURIComponent(request.model)}:generateContent`;

    try {
      const response = await executeSsrfProtectedRequest({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        authHeaders: { 'x-goog-api-key': config.apiKey },
        body: JSON.stringify(payload),
        signal,
        policy: {
          allowedHosts: [GEMINI_API_HOST],
          allowedPorts: [443],
          allowRedirects: false,
          maxResponseBytes: config.maxResponseBytes ?? MAX_PROVIDER_RESPONSE_BYTES,
          timeoutMs: request.timeoutMs,
          dnsResolver: this.transportHooks?.dnsResolver,
        },
        requestImpl: this.transportHooks?.requestImpl,
      });

      if (response.status < 200 || response.status >= 300) {
        throw mapGeminiError(response.status);
      }

      const data = JSON.parse(response.body.toString('utf8')) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name?: string; args?: Record<string, unknown> };
            }>;
          };
          finishReason?: string;
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };

      const candidate = data.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      const textParts: string[] = [];
      const toolCalls: ToolCall[] = [];
      parts.forEach((p, idx) => {
        if (typeof p.text === 'string') textParts.push(p.text);
        if (p.functionCall?.name) {
          toolCalls.push({
            id: `gemini-call-${idx}`,
            name: p.functionCall.name,
            arguments:
              p.functionCall.args && typeof p.functionCall.args === 'object'
                ? p.functionCall.args
                : {},
          });
        }
      });

      const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
      const completionTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
      const totalTokens = data.usageMetadata?.totalTokenCount ?? promptTokens + completionTokens;

      return {
        provider: 'gemini',
        model: request.model,
        isMock: false,
        content: textParts.join('\n').trim(),
        toolCalls,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          estimated: data.usageMetadata?.totalTokenCount === undefined,
        },
        finishReason:
          toolCalls.length > 0
            ? 'tool_calls'
            : candidate?.finishReason === 'MAX_TOKENS'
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
            provider: 'gemini',
            message: err.message,
            retryable: true,
            outcomeUncertain: true,
          });
        }
        if (err.code === 'REQUEST_ABORTED') {
          throw new ProviderError({
            category: 'CANCELLED',
            provider: 'gemini',
            message: err.message,
            retryable: false,
            outcomeUncertain: true,
          });
        }
        if (err.code === 'RESPONSE_TOO_LARGE') {
          throw new ProviderError({
            category: 'RESPONSE_TOO_LARGE',
            provider: 'gemini',
            message: err.message,
            retryable: false,
            outcomeUncertain: true,
          });
        }
        throw new ProviderError({
          category: 'PROVIDER_UNAVAILABLE',
          provider: 'gemini',
          message: `Gemini outbound transport error (${err.code}).`,
          retryable: true,
          outcomeUncertain: true,
        });
      }
      throw new ProviderError({
        category: 'UNKNOWN',
        provider: 'gemini',
        message: 'Unexpected error invoking Gemini provider.',
        retryable: false,
        outcomeUncertain: true,
      });
    }
  }
}
