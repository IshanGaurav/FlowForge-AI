'use client';

import { Cpu, ShieldAlert, Wrench } from 'lucide-react';
import type { AgentStepSummary } from '@flowforge/contracts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

function stepBadgeVariant(
  status: AgentStepSummary['status'],
): 'teal' | 'amber' | 'rose' | 'neutral' {
  if (status === 'COMPLETED') return 'teal';
  if (status === 'FAILED' || status === 'UNCERTAIN') return 'rose';
  if (status === 'CANCELLED') return 'neutral';
  return 'amber';
}

export function AgentStepsPanel({ steps }: { steps: readonly AgentStepSummary[] }) {
  if (!steps || steps.length === 0) {
    return null;
  }

  const totalTokens = steps.reduce((sum, s) => sum + s.totalTokens, 0);
  const promptTokens = steps.reduce((sum, s) => sum + s.promptTokens, 0);
  const completionTokens = steps.reduce((sum, s) => sum + s.completionTokens, 0);
  const toolSteps = steps.filter((s) => s.kind === 'TOOL_CALL');
  const firstStep = steps[0]!;
  const isMock = steps.some((s) => s.isMock);
  const finalStep = [...steps].reverse().find((s) => s.kind === 'FINAL_OUTPUT');

  return (
    <Card className="min-w-0" data-testid="agent-steps-panel">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-[#f59e0b]" />
            <CardTitle>Agent Execution Inspector ({steps.length} steps)</CardTitle>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={isMock ? 'amber' : 'teal'}>
              {isMock ? 'MOCK PROVIDER' : firstStep.provider}
            </Badge>
            <Badge variant="neutral">{firstStep.model}</Badge>
          </div>
        </div>
        <CardDescription>
          Durable PostgreSQL checkpoints · Tokens: {totalTokens} total ({promptTokens} prompt /{' '}
          {completionTokens} completion) · MCP tool calls: {toolSteps.length}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {isMock && (
          <div className="flex items-start gap-2 rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-2.5 text-[11px] text-[#fde68a]">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <p>
              Executed with the deterministic local <strong>MOCK</strong> provider (INR 0). All
              proposed external actions remain read-only proposals requiring Phase 8 approval.
            </p>
          </div>
        )}

        {finalStep?.sanitizedOutput !== null && finalStep?.sanitizedOutput !== undefined && (
          <div className="rounded-md border border-[#14b8a6]/30 bg-[#0c0f14] p-3 text-xs">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-semibold text-[#eef2f7]">Structured Final Output</span>
              <Badge variant="teal">Proposal Only · No Live Write</Badge>
            </div>
            <pre className="font-mono-tech max-h-60 overflow-auto whitespace-pre-wrap break-all text-[11px] text-[#cbd5e1]">
              {JSON.stringify(finalStep.sanitizedOutput, null, 2)}
            </pre>
          </div>
        )}

        <div className="space-y-2">
          {steps.map((step) => (
            <div
              key={step.id}
              className="rounded-md border border-[#263042] bg-[#121720] p-3 text-xs space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-tech text-[11px] font-semibold text-[#f59e0b]">
                    #{step.stepIndex}
                  </span>
                  <span className="font-mono-tech text-[11px] font-semibold text-[#eef2f7]">
                    {step.kind}
                  </span>
                  <Badge variant={stepBadgeVariant(step.status)}>{step.status}</Badge>
                  {step.toolName && (
                    <span className="inline-flex items-center gap-1 rounded border border-[#263042] bg-[#0c0f14] px-1.5 py-0.5 font-mono-tech text-[10px] text-[#cbd5e1]">
                      <Wrench className="h-3 w-3 text-[#14b8a6]" />
                      {step.toolServer ?? 'mcp'}.{step.toolName}
                    </span>
                  )}
                </div>
                <span className="font-mono-tech text-[10px] text-[#94a3b8]">
                  {step.totalTokens > 0 ? `${step.totalTokens} tok · ` : ''}
                  {step.durationMs !== null ? `${step.durationMs}ms · ` : ''}
                  fence={step.fenceToken}
                </span>
              </div>

              {step.errorMessage && (
                <p className="text-[11px] text-[#fecdd3] break-words">
                  [{step.errorCategory ?? 'ERROR'}] {step.errorMessage}
                </p>
              )}

              {step.sanitizedInput !== null && step.sanitizedInput !== undefined && (
                <details className="text-[11px]">
                  <summary className="cursor-pointer text-[#94a3b8] hover:text-[#eef2f7]">
                    Sanitized Input
                  </summary>
                  <pre className="font-mono-tech mt-1 max-h-40 overflow-auto rounded bg-[#0c0f14] p-2 text-[10px] text-[#cbd5e1] break-all whitespace-pre-wrap">
                    {JSON.stringify(step.sanitizedInput, null, 2)}
                  </pre>
                </details>
              )}

              {step.sanitizedOutput !== null && step.sanitizedOutput !== undefined && (
                <details className="text-[11px]">
                  <summary className="cursor-pointer text-[#94a3b8] hover:text-[#eef2f7]">
                    Sanitized Output
                  </summary>
                  <pre className="font-mono-tech mt-1 max-h-48 overflow-auto rounded bg-[#0c0f14] p-2 text-[10px] text-[#cbd5e1] break-all whitespace-pre-wrap">
                    {JSON.stringify(step.sanitizedOutput, null, 2)}
                  </pre>
                </details>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
