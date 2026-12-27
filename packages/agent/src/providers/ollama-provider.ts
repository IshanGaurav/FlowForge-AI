import http from 'node:http';
import { MAX_PROVIDER_RESPONSE_BYTES, getModelCapabilities } from '../capabilities';
import {
  ProviderError,
  type LlmProvider,
  type ModelCapabilities,
  type ModelRequest,
  type ModelResponse,
  type ProviderConfiguration,
  type ToolCall,
} from '../types';

export function validateTrustedOllamaBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderError({
      category: 'POLICY_BLOCKED',
      provider: 'ollama',
      message: 'Configured OLLAMA_BASE_URL is invalid.',
      retryable: false,
    });
  }
  if (
    parsed.protocol !== 'http:' ||
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
  ) {
    throw new ProviderError({
      category: 'POLICY_BLOCKED',
      provider: 'ollama',
      message:
        'Ollama trust policy permits strictly admin-configured http://127.0.0.1 or http://localhost endpoints.',
      retryable: false,
    });
  }
  if (parsed.username || parsed.password) {
    throw new ProviderError({
      category: 'POLICY_BLOCKED',
      provider: 'ollama',
      message: 'Ollama URL must not contain embedded credentials.',
      retryable: false,
    });
  }
  return parsed;
}

/**
 * Optional local Ollama adapter with a dedicated loopback-only trust policy,
 * strictly separated from general HTTP connectors. Never downloads models and
 * never proxies arbitrary network addresses. Disabled by default (`OLLAMA_ENABLED=false`).
 */
export class OllamaLlmProvider implements LlmProvider {
  readonly name = 'ollama' as const;
  readonly isMock = false;
  readonly isHosted = false;

  getCapabilities(model: string): ModelCapabilities {
    return getModelCapabilities('ollama', model);
  }

  async generate(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse> {
    if (!config.serverEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'ollama',
        message: 'Local Ollama provider is disabled by server policy (OLLAMA_ENABLED=false).',
        retryable: false,
      });
    }
    if (!config.workspaceEnabled) {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: 'ollama',
        message: 'Local Ollama provider is disabled by workspace AI policy.',
        retryable: false,
      });
    }

    const baseUrl = validateTrustedOllamaBaseUrl(config.baseUrl ?? 'http://127.0.0.1:11434');
    const maxBytes = config.maxResponseBytes ?? MAX_PROVIDER_RESPONSE_BYTES;
    const started = Date.now();

    const bodyJson = JSON.stringify({
      model: request.model,
      stream: false,
      messages: request.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      ...(request.structuredOutput ? { format: 'json' } : {}),
      options: {
        temperature: request.temperature ?? 0,
        num_predict: Math.min(request.maxOutputTokens, 2048),
      },
      ...(request.tools && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.inputSchema,
              },
            })),
          }
        : {}),
    });

    const bodyBuf = Buffer.from(bodyJson, 'utf8');

    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(
          new ProviderError({
            category: 'CANCELLED',
            provider: 'ollama',
            message: 'Ollama request aborted before send.',
            retryable: false,
          }),
        );
        return;
      }

      const req = http.request(
        {
          hostname: baseUrl.hostname,
          port: baseUrl.port ? Number(baseUrl.port) : 11434,
          path: '/api/chat',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(bodyBuf.length),
          },
          agent: false,
          timeout: request.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              reject(
                new ProviderError({
                  category: 'RESPONSE_TOO_LARGE',
                  provider: 'ollama',
                  message: `Ollama response exceeded ${maxBytes} bytes.`,
                  retryable: false,
                  outcomeUncertain: true,
                }),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              reject(
                new ProviderError({
                  category: status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'INVALID_REQUEST',
                  provider: 'ollama',
                  message: `Local Ollama endpoint returned HTTP ${status}.`,
                  retryable: status >= 500,
                  statusCode: status,
                  outcomeUncertain: status >= 500,
                }),
              );
              return;
            }
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                message?: {
                  content?: string;
                  tool_calls?: Array<{
                    function?: { name?: string; arguments?: Record<string, unknown> };
                  }>;
                };
                prompt_eval_count?: number;
                eval_count?: number;
                done_reason?: string;
              };
              const toolCalls: ToolCall[] = (data.message?.tool_calls ?? [])
                .filter((tc) => typeof tc.function?.name === 'string')
                .map((tc, idx) => ({
                  id: `ollama-call-${idx}`,
                  name: tc.function!.name!,
                  arguments: tc.function?.arguments ?? {},
                }));
              const promptTokens = data.prompt_eval_count ?? 0;
              const completionTokens = data.eval_count ?? 0;
              resolve({
                provider: 'ollama',
                model: request.model,
                isMock: false,
                content: (data.message?.content ?? '').trim(),
                toolCalls,
                usage: {
                  promptTokens,
                  completionTokens,
                  totalTokens: promptTokens + completionTokens,
                  estimated: data.prompt_eval_count === undefined || data.eval_count === undefined,
                },
                finishReason:
                  toolCalls.length > 0
                    ? 'tool_calls'
                    : data.done_reason === 'length'
                      ? 'length'
                      : 'stop',
                latencyMs: Math.max(1, Date.now() - started),
              });
            } catch {
              reject(
                new ProviderError({
                  category: 'INVALID_REQUEST',
                  provider: 'ollama',
                  message: 'Local Ollama returned invalid JSON.',
                  retryable: false,
                  outcomeUncertain: true,
                }),
              );
            }
          });
        },
      );

      const onAbort = () => {
        req.destroy();
        reject(
          new ProviderError({
            category: 'CANCELLED',
            provider: 'ollama',
            message: 'Ollama request aborted.',
            retryable: false,
            outcomeUncertain: true,
          }),
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy();
        reject(
          new ProviderError({
            category: 'TIMEOUT',
            provider: 'ollama',
            message: `Ollama request timed out after ${request.timeoutMs}ms.`,
            retryable: true,
            outcomeUncertain: true,
          }),
        );
      });

      req.on('error', () => {
        signal.removeEventListener('abort', onAbort);
        reject(
          new ProviderError({
            category: 'PROVIDER_UNAVAILABLE',
            provider: 'ollama',
            message: 'Unable to reach local Ollama endpoint.',
            retryable: true,
            outcomeUncertain: false,
          }),
        );
      });

      req.on('close', () => {
        signal.removeEventListener('abort', onAbort);
      });

      req.write(bodyBuf);
      req.end();
    });
  }
}
