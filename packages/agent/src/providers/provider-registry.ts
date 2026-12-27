import type { AiProviderName } from '@flowforge/contracts';
import { validateProviderCapabilities } from '../capabilities';
import {
  ProviderError,
  type LlmProvider,
  type ModelRequest,
  type ModelResponse,
  type ProviderConfiguration,
} from '../types';
import { GeminiLlmProvider, type HostedTransportHooks } from './gemini-provider';
import { GroqLlmProvider } from './groq-provider';
import { MockLlmProvider } from './mock-provider';
import { OllamaLlmProvider } from './ollama-provider';

export class ProviderRegistry {
  private readonly providers = new Map<AiProviderName, LlmProvider>();

  register(provider: LlmProvider): void {
    this.providers.set(provider.name, provider);
  }

  get(name: AiProviderName): LlmProvider | undefined {
    return this.providers.get(name);
  }

  require(name: AiProviderName): LlmProvider {
    const found = this.providers.get(name);
    if (!found) {
      throw new ProviderError({
        category: 'INVALID_REQUEST',
        provider: name,
        message: `Provider "${name}" is not registered.`,
        retryable: false,
      });
    }
    return found;
  }

  /**
   * Explicitly validates that a fallback target never silently downgrades a real
   * provider request to the deterministic mock provider.
   */
  assertFallbackAllowed(primary: AiProviderName, fallback: AiProviderName): void {
    if (primary !== 'mock' && fallback === 'mock') {
      throw new ProviderError({
        category: 'POLICY_BLOCKED',
        provider: primary,
        message:
          'Silent fallback from a real LLM provider to mock is strictly forbidden by FlowForge policy.',
        retryable: false,
      });
    }
  }

  async invokeWithValidation(
    request: ModelRequest,
    config: ProviderConfiguration,
    signal: AbortSignal,
  ): Promise<ModelResponse> {
    const provider = this.require(request.provider);
    const caps = provider.getCapabilities(request.model);
    const contextChars = request.messages.reduce((sum, m) => sum + m.content.length, 0);

    validateProviderCapabilities(caps, {
      requiresTools: (request.tools?.length ?? 0) > 0,
      requiresStructuredOutput: request.structuredOutput !== undefined,
      maxOutputTokens: request.maxOutputTokens,
      contextChars,
    });

    return provider.generate(request, config, signal);
  }
}

export function createDefaultProviderRegistry(
  transportHooks?: HostedTransportHooks,
): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(new MockLlmProvider());
  registry.register(new GeminiLlmProvider(transportHooks));
  registry.register(new GroqLlmProvider(transportHooks));
  registry.register(new OllamaLlmProvider());
  return registry;
}
