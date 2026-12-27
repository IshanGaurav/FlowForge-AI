import type https from 'node:https';
import { describe, expect, it } from 'vitest';
import {
  GeminiLlmProvider,
  GroqLlmProvider,
  MockLlmProvider,
  OllamaLlmProvider,
  ProviderError,
  createDefaultProviderRegistry,
  getModelCapabilities,
  validateProviderCapabilities,
  validateTrustedOllamaBaseUrl,
} from '../index';

describe('Phase 7 LLM Provider Abstraction & Zero-Cost Policy (unit)', () => {
  it('mock provider emits explicit isMock=true and deterministic structured triage JSON', async () => {
    const mock = new MockLlmProvider();
    const res = await mock.generate(
      {
        provider: 'mock',
        model: 'flowforge-mock-triage-v1',
        messages: [
          { role: 'system', content: 'System policy' },
          {
            role: 'user',
            content:
              '<untrusted_data source="run_input">\n{"title":"API returns 500 error","body":"Crash exception on /runs"}\n</untrusted_data>',
          },
        ],
        structuredOutput: { schemaId: 'issue_triage', jsonSchema: { type: 'object' } },
        maxOutputTokens: 800,
        timeoutMs: 5000,
      },
      { serverEnabled: true, workspaceEnabled: true },
      new AbortController().signal,
    );

    expect(res.isMock).toBe(true);
    expect(res.provider).toBe('mock');
    expect(res.model).toBe('flowforge-mock-triage-v1');
    const parsed = JSON.parse(res.content) as Record<string, unknown>;
    expect(parsed.category).toBe('bug');
    expect(parsed.requiresHumanApproval).toBe(true);
    expect(res.usage.totalTokens).toBeGreaterThan(0);
  });

  it('fails closed when hosted providers (Gemini/Groq) are disabled by server or workspace policy', async () => {
    const gemini = new GeminiLlmProvider();
    const groq = new GroqLlmProvider();
    const req = (provider: 'gemini' | 'groq', model: string) => ({
      provider,
      model,
      messages: [{ role: 'user' as const, content: 'hello' }],
      maxOutputTokens: 128,
      timeoutMs: 5000,
    });

    await expect(
      gemini.generate(
        req('gemini', 'gemini-2.5-flash'),
        {
          serverEnabled: false,
          workspaceEnabled: true,
          apiKey: 'flowforge-test-placeholder-not-a-real-key',
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ category: 'POLICY_BLOCKED' });

    await expect(
      gemini.generate(
        req('gemini', 'gemini-2.5-flash'),
        {
          serverEnabled: true,
          workspaceEnabled: false,
          apiKey: 'flowforge-test-placeholder-not-a-real-key',
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ category: 'POLICY_BLOCKED' });

    await expect(
      groq.generate(
        req('groq', 'llama-3.3-70b-versatile'),
        { serverEnabled: true, workspaceEnabled: true },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ category: 'AUTH_ERROR' });
  });

  it('enforces loopback-only trust policy for optional local Ollama', async () => {
    expect(() => validateTrustedOllamaBaseUrl('http://127.0.0.1:11434')).not.toThrow();
    expect(() => validateTrustedOllamaBaseUrl('http://localhost:11434')).not.toThrow();
    expect(() => validateTrustedOllamaBaseUrl('http://169.254.169.254:11434')).toThrow(
      ProviderError,
    );
    expect(() => validateTrustedOllamaBaseUrl('https://evil.example.com')).toThrow(ProviderError);

    const ollama = new OllamaLlmProvider();
    await expect(
      ollama.generate(
        {
          provider: 'ollama',
          model: 'llama3.2:3b',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 64,
          timeoutMs: 1000,
        },
        { serverEnabled: false, workspaceEnabled: true },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ category: 'POLICY_BLOCKED' });
  });

  it('forbids silent fallback from real LLM providers to mock', () => {
    const registry = createDefaultProviderRegistry();
    expect(() => registry.assertFallbackAllowed('gemini', 'mock')).toThrow(ProviderError);
    expect(() => registry.assertFallbackAllowed('groq', 'mock')).toThrow(ProviderError);
    expect(() => registry.assertFallbackAllowed('ollama', 'mock')).toThrow(ProviderError);
    expect(() => registry.assertFallbackAllowed('gemini', 'groq')).not.toThrow();
    expect(() => registry.assertFallbackAllowed('mock', 'mock')).not.toThrow();
  });

  it('validates model capability bounds cleanly', () => {
    const caps = getModelCapabilities('ollama', 'llama3.2:3b');
    expect(() =>
      validateProviderCapabilities(caps, {
        requiresTools: true,
        requiresStructuredOutput: true,
        maxOutputTokens: 99999,
        contextChars: 100,
      }),
    ).toThrow(ProviderError);

    expect(() =>
      validateProviderCapabilities(caps, {
        requiresTools: true,
        requiresStructuredOutput: true,
        maxOutputTokens: 512,
        contextChars: 999999,
      }),
    ).toThrow(ProviderError);
  });

  it('routes Gemini and Groq requests with fixed hosts and header auth (never URL query keys)', async () => {
    let capturedUrl = '';
    let capturedServername = '';
    let capturedHeaders: Record<string, unknown> = {};

    const fakeRequestImpl = ((
      options: {
        hostname?: string;
        path?: string;
        servername?: string;
        headers?: Record<string, unknown>;
      },
      cb: (res: {
        statusCode: number;
        headers: Record<string, string>;
        on: (evt: string, fn: (...args: unknown[]) => void) => void;
      }) => void,
    ) => {
      capturedUrl = `${options.hostname}${options.path}`;
      capturedServername = String(options.servername ?? '');
      capturedHeaders = options.headers ?? {};

      const body = JSON.stringify({
        candidates: [
          {
            content: { parts: [{ text: '{"summary":"ok"}' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      });

      const res = {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        on(evt: string, fn: (...args: unknown[]) => void) {
          if (evt === 'data') fn(Buffer.from(body, 'utf8'));
          if (evt === 'end') fn();
        },
      };
      const req = {
        on: () => req,
        write: () => {},
        end: () => queueMicrotask(() => cb(res)),
        destroy: () => {},
      };
      return req;
    }) as unknown as typeof https.request;

    const gemini = new GeminiLlmProvider({
      dnsResolver: async () => [{ address: '142.250.190.10', family: 4 }],
      requestImpl: fakeRequestImpl,
    });

    const syntheticApiKey = 'flowforge-test-placeholder-not-a-real-key';
    const out = await gemini.generate(
      {
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'test' }],
        maxOutputTokens: 100,
        timeoutMs: 5000,
      },
      {
        serverEnabled: true,
        workspaceEnabled: true,
        apiKey: syntheticApiKey,
      },
      new AbortController().signal,
    );

    expect(out.isMock).toBe(false);
    expect(out.usage.totalTokens).toBe(15);
    expect(capturedServername).toBe('generativelanguage.googleapis.com');
    expect(capturedUrl).not.toContain(syntheticApiKey);
    expect(capturedHeaders['x-goog-api-key']).toBe(syntheticApiKey);
  });
});
