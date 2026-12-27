import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
  type AttributeValue,
  type Context,
  type Link,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  ExportResultCode,
  W3CTraceContextPropagator,
  type ExportResult,
} from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { isSensitiveKey, redactSensitiveString } from './redact';

export { InMemorySpanExporter, SpanKind, SpanStatusCode, type ReadableSpan, type SpanExporter };

export const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly raw: string;
}

export interface ActiveTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
}

export interface InitTelemetryOptions {
  readonly serviceName: string;
  readonly serviceVersion?: string;
  readonly enabled?: boolean;
  readonly otlpEndpoint?: string;
  readonly sampleRatio?: number;
  readonly customExporter?: SpanExporter;
  /** Use synchronous SimpleSpanProcessor (intended only for deterministic tests). */
  readonly useSimpleProcessor?: boolean;
}

export interface TelemetryHandle {
  readonly enabled: boolean;
  readonly tracer: Tracer;
  shutdown(): Promise<void>;
}

/**
 * Validates an externally supplied W3C `traceparent` header.
 * Rejects malformed headers and all-zero trace/span IDs.
 * Trace context is strictly for observability and NEVER grants auth/authz.
 */
export function parseValidTraceparent(raw: string | undefined | null): ParsedTraceparent | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  const match = TRACEPARENT_REGEX.exec(trimmed);
  if (!match) return null;
  const traceId = match[1]!;
  const spanId = match[2]!;
  const flagsHex = match[3]!;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flagsHex, 16),
    raw: trimmed,
  };
}

/**
 * Sanitizes OpenTelemetry span attributes before recording so authorization
 * headers, cookies, credentials, prompts, and unbounded payloads never leave the process.
 */
export function sanitizeSpanAttributes(
  attrs: Record<string, unknown> | undefined,
): Record<string, AttributeValue> {
  if (!attrs) return {};
  const safe: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSensitiveKey(key) || value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      if (Number.isFinite(value) || typeof value === 'boolean') {
        safe[key] = value;
      }
      continue;
    }
    if (typeof value === 'string') {
      safe[key] = redactSensitiveString(value, 256);
      continue;
    }
    if (Array.isArray(value)) {
      safe[key] = value
        .slice(0, 16)
        .filter((item): item is string => typeof item === 'string')
        .map((item) => redactSensitiveString(item, 128));
    }
  }
  return safe;
}

/**
 * Wraps any OTel `SpanExporter` so exporter errors, timeouts, or unreachable
 * collectors never throw into or degrade workflow execution.
 */
class FaultIsolatingExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    try {
      this.inner.export(spans, (result) => {
        resultCallback(result);
      });
    } catch {
      resultCallback({ code: ExportResultCode.FAILED });
    }
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown().catch(() => undefined);
  }

  forceFlush(): Promise<void> {
    return typeof this.inner.forceFlush === 'function'
      ? this.inner.forceFlush().catch(() => undefined)
      : Promise.resolve();
  }
}

let activeProvider: TracerProvider | null = null;
let globalContextInitialized = false;

function ensureContextAndPropagator(): void {
  if (globalContextInitialized) return;
  try {
    const contextManager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(contextManager);
  } catch {
    // Ignore if already registered by a host runtime or test harness.
  }
  try {
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  } catch {
    // Ignore if already registered.
  }
  globalContextInitialized = true;
}

export function initTelemetry(options: InitTelemetryOptions): TelemetryHandle {
  const noopTracer = trace.getTracer(options.serviceName, options.serviceVersion ?? '0.9.0');
  if (!options.enabled) {
    return {
      enabled: false,
      tracer: noopTracer,
      shutdown: async () => undefined,
    };
  }

  ensureContextAndPropagator();

  const ratio =
    typeof options.sampleRatio === 'number' && Number.isFinite(options.sampleRatio)
      ? Math.max(0, Math.min(1, options.sampleRatio))
      : 1;

  let exporter: SpanExporter;
  if (options.customExporter) {
    exporter = new FaultIsolatingExporter(options.customExporter);
  } else {
    const rawEndpoint = options.otlpEndpoint ?? 'http://127.0.0.1:4318/v1/traces';
    let safeEndpoint = 'http://127.0.0.1:4318/v1/traces';
    try {
      const parsed = new URL(rawEndpoint);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        safeEndpoint = parsed.toString();
      }
    } catch {
      safeEndpoint = 'http://127.0.0.1:4318/v1/traces';
    }
    exporter = new FaultIsolatingExporter(
      new OTLPTraceExporter({
        url: safeEndpoint,
        timeoutMillis: 3000,
      }),
    );
  }

  const processor = options.useSimpleProcessor
    ? new SimpleSpanProcessor({ exporter })
    : new BatchSpanProcessor({
        exporter,
        maxQueueSize: 512,
        maxExportBatchSize: 128,
        scheduledDelayMillis: 1000,
        exportTimeoutMillis: 3000,
      });

  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      [ATTR_SERVICE_VERSION]: options.serviceVersion ?? '0.9.0',
    }),
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(ratio),
    }),
    spanLimits: {
      attributeValueLengthLimit: 256,
      attributeCountLimit: 32,
      linkCountLimit: 8,
    },
    spanProcessors: [processor],
  });

  trace.setGlobalTracerProvider(provider);
  activeProvider = provider;

  const tracer = trace.getTracer(options.serviceName, options.serviceVersion ?? '0.9.0');

  return {
    enabled: true,
    tracer,
    async shutdown(): Promise<void> {
      try {
        await provider.forceFlush();
      } catch {
        // Never fail shutdown due to unreachable collector.
      }
      try {
        await provider.shutdown();
      } catch {
        // Ignore exporter shutdown failure.
      }
      if (activeProvider === provider) {
        activeProvider = null;
      }
    },
  };
}

export function getActiveTraceContext(): ActiveTraceContext | null {
  const span = trace.getActiveSpan();
  if (!span) return null;
  const sc = span.spanContext();
  if (!sc || sc.traceId === ZERO_TRACE_ID || sc.spanId === ZERO_SPAN_ID) {
    return null;
  }
  const flags = sc.traceFlags.toString(16).padStart(2, '0');
  return {
    traceId: sc.traceId,
    spanId: sc.spanId,
    traceparent: `00-${sc.traceId}-${sc.spanId}-${flags}`,
  };
}

export function extractContextFromTraceparent(
  raw: string | undefined | null,
  baseContext: Context = ROOT_CONTEXT,
): Context {
  const parsed = parseValidTraceparent(raw);
  if (!parsed) return baseContext;
  return propagation.extract(baseContext, { traceparent: parsed.raw });
}

/**
 * Builds an OpenTelemetry Span Link from a persisted W3C `traceparent` so async
 * continuations (retries, lease recovery, post-approval resume) correlate back
 * to the originating workflow run WITHOUT keeping spans open across waits.
 */
export function createSpanLinkFromTraceparent(raw: string | undefined | null): Link | null {
  const parsed = parseValidTraceparent(raw);
  if (!parsed) return null;
  return {
    context: {
      traceId: parsed.traceId,
      spanId: parsed.spanId,
      traceFlags: parsed.traceFlags,
      isRemote: true,
    },
  };
}

export interface WithSpanOptions {
  readonly kind?: SpanKind;
  readonly attributes?: Record<string, unknown>;
  readonly parentContext?: Context;
  readonly links?: Link[];
  readonly tracerName?: string;
}

export async function withSpan<T>(
  name: string,
  options: WithSpanOptions,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer(options.tracerName ?? 'flowforge', '0.9.0');
  const parentCtx = options.parentContext ?? context.active();
  const safeAttrs = sanitizeSpanAttributes(options.attributes);
  const validLinks = (options.links ?? []).filter(Boolean);

  return tracer.startActiveSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      attributes: safeAttrs,
      links: validLinks,
    },
    parentCtx,
    async (span) => {
      try {
        return await fn(span);
      } catch (error) {
        const errName = error instanceof Error ? error.name : 'Error';
        const errCode = (error as { code?: unknown } | null)?.code;
        const errClass = (error as { errorClass?: unknown } | null)?.errorClass;
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: redactSensitiveString(
            error instanceof Error ? error.message : 'Operation failed',
            200,
          ),
        });
        span.setAttributes(
          sanitizeSpanAttributes({
            'error.type': errName,
            ...(typeof errCode === 'string' ? { 'error.code': errCode } : {}),
            ...(typeof errClass === 'string' ? { 'error.class': errClass } : {}),
          }),
        );
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
