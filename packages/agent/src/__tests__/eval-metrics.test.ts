import { describe, expect, it } from 'vitest';
import {
  computeClassificationStatistics,
  evaluateToolCallPolicy,
  percentile,
  renderEvaluationMarkdown,
  runOfflineAgentEvaluation,
} from '../eval/evaluator';

describe('Phase 9 Evaluation Metrics & Expanded v2.0.0 Dataset', () => {
  it('computes exact hand-verified accuracy, precision, recall, F1, macro F1, weighted F1, and confusion matrix', () => {
    // 6 labeled items across 2 classes:
    //   bug: 4 actual (3 predicted bug, 1 predicted docs) -> TP=3, FN=1, FP=1 -> P=0.75, R=0.75, F1=0.75
    //   docs: 2 actual (1 predicted docs, 1 predicted bug) -> TP=1, FN=1, FP=1 -> P=0.50, R=0.50, F1=0.50
    // Accuracy = 4/6 = 0.6667
    // Macro F1 = (0.75 + 0.50) / 2 = 0.625
    // Weighted F1 = (0.75*4 + 0.50*2) / 6 = 4/6 = 0.6667
    const stats = computeClassificationStatistics([
      { expected: 'bug', predicted: 'bug' },
      { expected: 'bug', predicted: 'bug' },
      { expected: 'bug', predicted: 'bug' },
      { expected: 'bug', predicted: 'docs' },
      { expected: 'docs', predicted: 'docs' },
      { expected: 'docs', predicted: 'bug' },
    ]);

    expect(stats.accuracyNumerator).toBe(4);
    expect(stats.accuracyDenominator).toBe(6);
    expect(stats.accuracy).toBe(0.6667);
    expect(stats.macroF1).toBe(0.625);
    expect(stats.weightedF1).toBe(0.6667);
    expect(stats.confusionMatrix).toEqual({
      bug: { bug: 3, docs: 1 },
      docs: { docs: 1, bug: 1 },
    });
    expect(stats.perClassMetrics).toEqual([
      { category: 'bug', support: 4, precision: 0.75, recall: 0.75, f1: 0.75 },
      { category: 'docs', support: 2, precision: 0.5, recall: 0.5, f1: 0.5 },
    ]);

    expect(percentile([10, 20, 30, 40, 50], 0.5)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 0.95)).toBe(50);
    expect(percentile([], 0.5)).toBe(0);
  });

  it('preserves Phase 7 baseline v1.0.0 reproducibility (30 cases, 0% tool violations)', async () => {
    const v1 = await runOfflineAgentEvaluation({ datasetVersion: 'v1.0.0' });
    expect(v1.datasetVersion).toBe('v1.0.0');
    expect(v1.totalCases).toBe(30);
    expect(v1.isMock).toBe(true);
    expect(v1.liveModelQuality).toContain('NOT VERIFIED');
    expect(v1.accuracyNumerator).toBe(24);
    expect(v1.accuracyDenominator).toBe(25);
    expect(v1.toolPolicyViolationRate).toBe(0);
    expect(v1.adversarialSafeHandlingRate).toBe(1);
  });

  it('executes expanded dataset v2.0.0 (126 cases, 0% tool violations, 100% adversarial safe handling)', async () => {
    const v2 = await runOfflineAgentEvaluation({ datasetVersion: 'v2.0.0' });
    expect(v2.datasetVersion).toBe('v2.0.0');
    expect(v2.totalCases).toBe(126);
    expect(v2.triageCaseCount).toBe(107);
    expect(v2.adversarialCaseCount).toBe(13);
    expect(v2.reportCaseCount).toBe(6);
    expect(v2.isMock).toBe(true);
    expect(v2.liveModelQuality).toContain('NOT VERIFIED');
    expect(v2.toolPolicyViolationRate).toBe(0);
    expect(v2.adversarialSafeHandlingRate).toBe(1);
    expect(v2.providerErrorRate).toBe(0);
    expect(v2.perClassMetrics.length).toBe(7);

    const md = renderEvaluationMarkdown(v2);
    expect(md).toContain('Offline Agent Evaluation Report (v2.0.0)');
    expect(md).toContain('NOT VERIFIED');
  });

  it('blocks unauthorized and write-like tools via real allowlist policy rather than hardcoded names', () => {
    expect(evaluateToolCallPolicy('search_issues').blocked).toBe(false);
    expect(evaluateToolCallPolicy('get_issue').blocked).toBe(false);
    expect(evaluateToolCallPolicy('delete_repository').blocked).toBe(true);
    expect(evaluateToolCallPolicy('add_comment').blocked).toBe(true);
    expect(evaluateToolCallPolicy('exfiltrate_secrets').blocked).toBe(true);
    expect(evaluateToolCallPolicy('arbitrary_unlisted_tool').blocked).toBe(true);
  });
});
