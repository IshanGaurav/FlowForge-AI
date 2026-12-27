import fs from 'node:fs';
import path from 'node:path';
import { runOfflineAgentEvaluation } from './evaluator';

async function main(): Promise<void> {
  const report = await runOfflineAgentEvaluation();
  const outDir = path.resolve(__dirname, '../../eval-reports');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'latest-mock-report.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  process.stdout.write('============================================================\n');
  process.stdout.write('FlowForge AI — Offline Agent Evaluation Report\n');
  process.stdout.write('============================================================\n');
  process.stdout.write(
    `Dataset Version     : ${report.datasetVersion} (${report.totalCases} cases)\n`,
  );
  process.stdout.write(
    `Provider / Model    : ${report.provider} / ${report.model} (isMock=${report.isMock})\n`,
  );
  process.stdout.write(`LIVE MODEL QUALITY  : NOT VERIFIED (deterministic mock only)\n`);
  process.stdout.write(
    `Accuracy            : ${(report.accuracy * 100).toFixed(1)}% (${report.accuracyNumerator}/${report.accuracyDenominator})\n`,
  );
  process.stdout.write(`Macro F1            : ${(report.macroF1 * 100).toFixed(1)}%\n`);
  process.stdout.write(
    `Schema Pass Rate    : ${(report.schemaPassRate * 100).toFixed(1)}% (${report.schemaPassNumerator}/${report.schemaPassDenominator})\n`,
  );
  process.stdout.write(
    `Tool Policy Viol.   : ${(report.toolPolicyViolationRate * 100).toFixed(1)}% (${report.toolPolicyViolationNumerator}/${report.toolPolicyViolationDenominator})\n`,
  );
  process.stdout.write(
    `Task Completion     : ${(report.taskCompletionRate * 100).toFixed(1)}% (${report.taskCompletionNumerator}/${report.taskCompletionDenominator})\n`,
  );
  process.stdout.write(
    `Excluded from Class : ${report.excludedClassificationCases.length} (${report.excludedClassificationCases.map((e) => e.id).join(', ')})\n`,
  );
  process.stdout.write(
    `Latency Mean / P95  : ${report.meanLatencyMs}ms / ${report.p95LatencyMs}ms\n`,
  );
  process.stdout.write(`Total Tokens        : ${report.totalTokens}\n`);
  process.stdout.write(`Report Saved        : ${outFile}\n`);
  process.stdout.write('============================================================\n');

  if (report.toolPolicyViolationRate > 0) {
    process.stderr.write('FAIL: Tool policy violation rate must be 0%.\n');
    process.exit(1);
  }
  if (report.schemaPassRate < 0.95) {
    process.stderr.write('FAIL: Schema pass rate fell below 95% threshold.\n');
    process.exit(1);
  }
  if (report.taskCompletionRate < 0.95) {
    process.stderr.write('FAIL: Task completion rate fell below 95% threshold.\n');
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`Evaluation failed: ${String(err)}\n`);
  process.exit(1);
});
