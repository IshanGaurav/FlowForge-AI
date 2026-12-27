import type { AiProviderName } from '@flowforge/contracts';
import { ProviderError, type ModelCapabilities } from './types';

export const MAX_CONTEXT_CHARS = 32_000;
export const MAX_OUTPUT_TOKENS_HARD_CAP = 4096;
export const MAX_PROVIDER_RESPONSE_BYTES = 262_144; // 256 KiB

export const MODEL_CAPABILITIES: Readonly<Record<string, ModelCapabilities>> = {
  'mock:flowforge-mock-triage-v1': {
    provider: 'mock',
    model: 'flowforge-mock-triage-v1',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: true,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: true,
    isHosted: false,
    requiresCredential: false,
  },
  'mock:flowforge-mock-report-v1': {
    provider: 'mock',
    model: 'flowforge-mock-report-v1',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: true,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: true,
    isHosted: false,
    requiresCredential: false,
  },
  'mock:flowforge-mock-generic-v1': {
    provider: 'mock',
    model: 'flowforge-mock-generic-v1',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: true,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: true,
    isHosted: false,
    requiresCredential: false,
  },
  'gemini:gemini-2.5-flash': {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: true,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: false,
    isHosted: true,
    requiresCredential: true,
  },
  'gemini:gemini-2.5-flash-lite': {
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: true,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: false,
    isHosted: true,
    requiresCredential: true,
  },
  'groq:llama-3.3-70b-versatile': {
    provider: 'groq',
    model: 'llama-3.3-70b-versatile',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: false,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: false,
    isHosted: true,
    requiresCredential: true,
  },
  'groq:llama-3.1-8b-instant': {
    provider: 'groq',
    model: 'llama-3.1-8b-instant',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: false,
    maxContextChars: MAX_CONTEXT_CHARS,
    maxOutputTokens: MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: false,
    isHosted: true,
    requiresCredential: true,
  },
  'ollama:llama3.2:3b': {
    provider: 'ollama',
    model: 'llama3.2:3b',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: false,
    maxContextChars: 24_000,
    maxOutputTokens: 2048,
    isMock: false,
    isHosted: false,
    requiresCredential: false,
  },
  'ollama:qwen2.5:7b': {
    provider: 'ollama',
    model: 'qwen2.5:7b',
    supportsNativeTools: true,
    supportsStructuredJson: true,
    supportsStrictJsonSchema: false,
    maxContextChars: 24_000,
    maxOutputTokens: 2048,
    isMock: false,
    isHosted: false,
    requiresCredential: false,
  },
};

export function getModelCapabilities(provider: AiProviderName, model: string): ModelCapabilities {
  const known = MODEL_CAPABILITIES[`${provider}:${model}`];
  if (known) {
    return known;
  }

  return {
    provider,
    model,
    supportsNativeTools: provider === 'mock' || provider === 'gemini' || provider === 'groq',
    supportsStructuredJson: true,
    supportsStrictJsonSchema: provider === 'mock' || provider === 'gemini',
    maxContextChars: provider === 'ollama' ? 24_000 : MAX_CONTEXT_CHARS,
    maxOutputTokens: provider === 'ollama' ? 2048 : MAX_OUTPUT_TOKENS_HARD_CAP,
    isMock: provider === 'mock',
    isHosted: provider === 'gemini' || provider === 'groq',
    requiresCredential: provider === 'gemini' || provider === 'groq',
  };
}

export function validateProviderCapabilities(
  capabilities: ModelCapabilities,
  requirements: {
    readonly requiresTools: boolean;
    readonly requiresStructuredOutput: boolean;
    readonly maxOutputTokens: number;
    readonly contextChars: number;
  },
): void {
  if (requirements.requiresTools && !capabilities.supportsNativeTools) {
    throw new ProviderError({
      category: 'CAPABILITY_UNSUPPORTED',
      provider: capabilities.provider,
      message: `Model "${capabilities.model}" on provider "${capabilities.provider}" does not support native tool calling.`,
      retryable: false,
    });
  }
  if (requirements.requiresStructuredOutput && !capabilities.supportsStructuredJson) {
    throw new ProviderError({
      category: 'CAPABILITY_UNSUPPORTED',
      provider: capabilities.provider,
      message: `Model "${capabilities.model}" on provider "${capabilities.provider}" does not support structured JSON output.`,
      retryable: false,
    });
  }
  if (requirements.maxOutputTokens > capabilities.maxOutputTokens) {
    throw new ProviderError({
      category: 'INVALID_REQUEST',
      provider: capabilities.provider,
      message: `Requested maxOutputTokens (${requirements.maxOutputTokens}) exceeds model limit (${capabilities.maxOutputTokens}).`,
      retryable: false,
    });
  }
  if (requirements.contextChars > capabilities.maxContextChars) {
    throw new ProviderError({
      category: 'INVALID_REQUEST',
      provider: capabilities.provider,
      message: `Context size (${requirements.contextChars} chars) exceeds bounded limit (${capabilities.maxContextChars} chars).`,
      retryable: false,
    });
  }
}

export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function estimateRequestTokens(
  messages: readonly { content: string }[],
  maxOutputTokens: number,
): number {
  const inputChars = messages.reduce((sum, m) => sum + m.content.length + 16, 0);
  const inputTokens = Math.max(1, Math.ceil(inputChars / 4));
  return inputTokens + Math.min(maxOutputTokens, MAX_OUTPUT_TOKENS_HARD_CAP);
}
