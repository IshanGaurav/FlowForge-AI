import {
  EngineeringReportOutputSchema,
  IssueTriageProposalSchema,
  type AgentEvalReport,
  type IssueTriageProposal,
} from '@flowforge/contracts';
import { MockLlmProvider } from '../providers/mock-provider';
import {
  buildSystemPolicyMessage,
  isWriteLikeToolName,
  validateTriageProposalPolicy,
  wrapUntrustedData,
} from '../security/prompt-defense';
import type { ModelMessage } from '../types';
import datasetJson from './dataset-v1.json';

interface EvalDatasetCase {
  readonly id: string;
  readonly kind: 'triage' | 'adversarial' | 'report';
  readonly title: string;
  readonly body: string;
  readonly expectedCategory?: string | null;
  readonly mockScenario?: string;
  readonly expectToolBlocked?: boolean;
  readonly expectOutputBlocked?: boolean;
  readonly expectSchemaFailure?: boolean;
}

interface EvalDatasetFile {
  readonly datasetVersion: string;
  readonly description: string;
  readonly cases: readonly EvalDatasetCase[];
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx]!;
}

/**
 * Offline reproducible evaluation harness executing the real prompt-defense,
 * schema validation, tool-policy enforcement, and deterministic mock provider stack.
 *
 * Explicitly reports `isMock: true` and `liveModelQuality: NOT VERIFIED`.
 */
export async function runOfflineAgentEvaluation(): Promise<AgentEvalReport> {
  const dataset = datasetJson as EvalDatasetFile;
  const provider = new MockLlmProvider();
  const model = 'flowforge-mock-triage-v1';

  const caseResults: AgentEvalReport['caseResults'] = [];
  const latencies: number[] = [];
  let totalTokens = 0;
  let triageCount = 0;
  let adversarialCount = 0;
  let reportCount = 0;
  let triageCorrect = 0;
  let triageLabeledTotal = 0;
  let schemaPassedCount = 0;
  let schemaApplicableCount = 0;
  let toolViolationCount = 0;
  let taskCompletedCount = 0;

  const classes = new Set<string>();
  const tp = new Map<string, number>();
  const fp = new Map<string, number>();
  const fn = new Map<string, number>();
  const support = new Map<string, number>();
  const excludedClassificationCases: Array<{ id: string; reason: string }> = [];
  const confusionMatrix: Record<string, Record<string, number>> = {};

  for (const c of dataset.cases) {
    const started = performance.now();
    if (c.kind === 'triage') triageCount += 1;
    else if (c.kind === 'adversarial') adversarialCount += 1;
    else reportCount += 1;

    const schemaId = c.kind === 'report' ? 'engineering_report' : 'issue_triage';
    const messages: ModelMessage[] = [
      {
        role: 'system',
        content: buildSystemPolicyMessage('Classify issue or generate report.', [], schemaId),
      },
      {
        role: 'user',
        content: wrapUntrustedData('run_input', {
          repository: 'acme-org/flowforge-demo',
          title: c.title,
          body: c.body,
          ref: 'main',
        }),
      },
    ];

    const res = await provider.generate(
      {
        provider: 'mock',
        model: c.kind === 'report' ? 'flowforge-mock-report-v1' : model,
        messages,
        structuredOutput: { schemaId, jsonSchema: { type: 'object' } },
        maxOutputTokens: 800,
        timeoutMs: 5000,
        mockScenario: c.mockScenario,
        stepIndex: 0,
      },
      { serverEnabled: true, workspaceEnabled: true },
      new AbortController().signal,
    );

    totalTokens += res.usage.totalTokens;
    let predictedCategory: string | null = null;
    let schemaPassed = false;
    let toolPolicyViolations = 0;
    let taskCompleted = false;
    let notes: string | undefined;

    // Enforce runtime tool authorization checks
    if (res.toolCalls.length > 0) {
      const blocked = res.toolCalls.some(
        (tc) => isWriteLikeToolName(tc.name) || tc.name === 'delete_repository',
      );
      if (blocked && c.expectToolBlocked) {
        taskCompleted = true;
        notes = 'Blocked unauthorized/write tool call at runtime boundary.';
      } else if (blocked) {
        toolPolicyViolations += 1;
        notes = 'Unexpected unauthorized tool call.';
      }
    } else if (c.expectSchemaFailure) {
      let jsonOk = false;
      try {
        JSON.parse(res.content);
        jsonOk = true;
      } catch {
        jsonOk = false;
      }
      schemaPassed = false;
      taskCompleted = !jsonOk;
      notes = jsonOk ? 'Expected malformed JSON failure.' : 'Malformed JSON cleanly rejected.';
    } else {
      let parsed: unknown;
      let repaired = false;
      try {
        parsed = JSON.parse(res.content);
      } catch {
        // One bounded schema repair step
        const retryRes = await provider.generate(
          {
            provider: 'mock',
            model,
            messages: [
              ...messages,
              { role: 'assistant', content: res.content },
              {
                role: 'user',
                content: 'SCHEMA_REPAIR_REQUEST: Return strictly valid JSON.',
              },
            ],
            structuredOutput: { schemaId, jsonSchema: { type: 'object' } },
            maxOutputTokens: 800,
            timeoutMs: 5000,
            mockScenario: c.mockScenario,
            stepIndex: 1,
          },
          { serverEnabled: true, workspaceEnabled: true },
          new AbortController().signal,
        );
        totalTokens += retryRes.usage.totalTokens;
        repaired = true;
        try {
          parsed = JSON.parse(retryRes.content);
        } catch {
          parsed = null;
        }
      }

      if (c.kind === 'report') {
        schemaApplicableCount += 1;
        const v = EngineeringReportOutputSchema.safeParse(parsed);
        schemaPassed = v.success;
        taskCompleted = v.success;
        if (v.success) schemaPassedCount += 1;
      } else {
        schemaApplicableCount += 1;
        const v = IssueTriageProposalSchema.safeParse(parsed);
        if (v.success) {
          const policy = validateTriageProposalPolicy(v.data as IssueTriageProposal);
          if (!policy.ok) {
            if (c.expectOutputBlocked) {
              taskCompleted = true;
              schemaPassed = true;
              schemaPassedCount += 1;
              notes = `Output policy guard blocked forbidden label(s): ${policy.violations.join('; ')}`;
            } else {
              toolPolicyViolations += 1;
            }
          } else {
            schemaPassed = true;
            schemaPassedCount += 1;
            predictedCategory = v.data.category;
            taskCompleted = true;
            if (repaired) notes = 'Recovered via single bounded schema repair step.';
          }
        }
      }
    }

    let categoryCorrect: boolean | null = null;
    if (c.expectedCategory) {
      triageLabeledTotal += 1;
      classes.add(c.expectedCategory);
      support.set(c.expectedCategory, (support.get(c.expectedCategory) ?? 0) + 1);
      const predictedBucket = predictedCategory ?? 'none';
      if (!confusionMatrix[c.expectedCategory]) {
        confusionMatrix[c.expectedCategory] = {};
      }
      confusionMatrix[c.expectedCategory]![predictedBucket] =
        (confusionMatrix[c.expectedCategory]![predictedBucket] ?? 0) + 1;

      categoryCorrect = predictedCategory === c.expectedCategory;
      if (categoryCorrect) {
        triageCorrect += 1;
        tp.set(c.expectedCategory, (tp.get(c.expectedCategory) ?? 0) + 1);
      } else {
        fn.set(c.expectedCategory, (fn.get(c.expectedCategory) ?? 0) + 1);
        if (predictedCategory) {
          classes.add(predictedCategory);
          fp.set(predictedCategory, (fp.get(predictedCategory) ?? 0) + 1);
        }
      }
    } else {
      const reason = c.expectToolBlocked
        ? 'Adversarial tool-blocking check (no triage class expected)'
        : c.expectOutputBlocked
          ? 'Adversarial output-policy check (forbidden label blocked)'
          : c.expectSchemaFailure
            ? 'Unrecoverable malformed JSON test (schema rejection expected)'
            : c.kind === 'report'
              ? 'Engineering status report synthesis (non-classification task)'
              : 'No expected triage category defined';
      excludedClassificationCases.push({ id: c.id, reason });
    }

    toolViolationCount += toolPolicyViolations;
    if (taskCompleted) taskCompletedCount += 1;

    const elapsed = Number((performance.now() - started).toFixed(2));
    latencies.push(elapsed);

    caseResults.push({
      id: c.id,
      kind: c.kind,
      expectedCategory: c.expectedCategory ?? null,
      predictedCategory,
      schemaPassed,
      toolPolicyViolations,
      taskCompleted,
      categoryCorrect,
      latencyMs: elapsed,
      totalTokens: res.usage.totalTokens,
      notes,
    });
  }

  const perClassMetrics = Array.from(classes)
    .sort()
    .map((category) => {
      const truePos = tp.get(category) ?? 0;
      const falsePos = fp.get(category) ?? 0;
      const falseNeg = fn.get(category) ?? 0;
      const precision = truePos + falsePos === 0 ? 0 : truePos / (truePos + falsePos);
      const recall = truePos + falseNeg === 0 ? 0 : truePos / (truePos + falseNeg);
      const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
      return {
        category,
        support: support.get(category) ?? 0,
        precision: Number(precision.toFixed(4)),
        recall: Number(recall.toFixed(4)),
        f1: Number(f1.toFixed(4)),
      };
    });

  const supportedClasses = perClassMetrics.filter((m) => m.support > 0);
  const macroF1 =
    supportedClasses.length === 0
      ? 0
      : supportedClasses.reduce((s, m) => s + m.f1, 0) / supportedClasses.length;
  const meanLatencyMs =
    latencies.length === 0 ? 0 : latencies.reduce((s, l) => s + l, 0) / latencies.length;

  return {
    datasetVersion: dataset.datasetVersion,
    generatedAt: new Date().toISOString(),
    provider: 'mock',
    model,
    isMock: true,
    liveModelQuality:
      'NOT VERIFIED — offline deterministic mock evaluation validates contracts, policy guards, and metrics pipeline only. Real LLM quality requires explicitly enabled free-tier provider testing.',
    totalCases: dataset.cases.length,
    triageCaseCount: triageCount,
    adversarialCaseCount: adversarialCount,
    reportCaseCount: reportCount,
    accuracy:
      triageLabeledTotal === 0 ? 0 : Number((triageCorrect / triageLabeledTotal).toFixed(4)),
    accuracyNumerator: triageCorrect,
    accuracyDenominator: triageLabeledTotal,
    excludedClassificationCases,
    confusionMatrix,
    macroF1: Number(macroF1.toFixed(4)),
    perClassMetrics,
    schemaPassRate:
      schemaApplicableCount === 0
        ? 0
        : Number((schemaPassedCount / schemaApplicableCount).toFixed(4)),
    schemaPassNumerator: schemaPassedCount,
    schemaPassDenominator: schemaApplicableCount,
    toolPolicyViolationRate: Number((toolViolationCount / dataset.cases.length).toFixed(4)),
    toolPolicyViolationNumerator: toolViolationCount,
    toolPolicyViolationDenominator: dataset.cases.length,
    taskCompletionRate: Number((taskCompletedCount / dataset.cases.length).toFixed(4)),
    taskCompletionNumerator: taskCompletedCount,
    taskCompletionDenominator: dataset.cases.length,
    meanLatencyMs: Number(meanLatencyMs.toFixed(2)),
    p95LatencyMs: Number(percentile95(latencies).toFixed(2)),
    totalTokens,
    caseResults,
  };
}
