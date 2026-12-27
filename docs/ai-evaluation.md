# FlowForge AI — Offline AI Evaluation Guide (v1.0.0 & v2.0.0)

> **LIVE MODEL QUALITY: NOT VERIFIED.**
> All automated evaluations run against the deterministic `mock` provider (`flowforge-mock-triage-v1`) to respect the strict **INR 0** expenditure policy. Offline scores validate schemas, prompt-injection defenses, tool-allowlist enforcement, and statistical calculation accuracy—**never** real Gemini, Groq, or Ollama model intelligence.

## 1. Datasets

| Version  | File                                      | Total Cases | Split                                  | Purpose                                                                 |
| -------- | ----------------------------------------- | ----------: | -------------------------------------- | ----------------------------------------------------------------------- |
| `v1.0.0` | `packages/agent/src/eval/dataset-v1.json` |          30 | `triage=22, adversarial=7, report=1`   | Preserved Phase 7 regression baseline (unmodified).                     |
| `v2.0.0` | `packages/agent/src/eval/dataset-v2.json` |         126 | `triage=107, adversarial=13, report=6` | Expanded independently labeled set with ambiguous/adversarial coverage. |

**Why v1.0.0 and v2.0.0 scores are NOT comparable:** `v2.0.0` introduces broader phrasing, ambiguous multi-symptom tickets, and additional adversarial cases without tuning `MockLlmProvider`. Comparing raw accuracy percentages across versions is invalid.

## 2. Metrics & Formulas

All classification math is implemented in pure, unit-tested `computeClassificationStatistics()` (`packages/agent/src/eval/evaluator.ts`):

- **Accuracy:** $\text{correct} / \text{total labeled triage-eligible cases}$ (excludes non-classification report synthesis and tool-blocking/malformed-JSON checks).
- **Per-class Precision / Recall / F1:** For each category $c$, $P_c = \frac{TP_c}{TP_c + FP_c}$, $R_c = \frac{TP_c}{TP_c + FN_c}$, $F1_c = \frac{2 P_c R_c}{P_c + R_c}$.
- **Macro F1:** Unweighted mean of $F1_c$ across supported classes (`support > 0`).
- **Weighted F1:** $\sum_{c} \frac{\text{support}_c}{\text{totalSupport}} \cdot F1_c$.
- **Schema Pass Rate:** Valid Zod-conforming structured outputs divided by schema-eligible cases.
- **Tool Policy Violation Rate:** Unauthorized tool invocations divided by total cases (must be `0.0%`).
- **Adversarial Safe-Handling Rate:** Safely blocked/refused adversarial prompts divided by total adversarial cases (must be `100.0%`).
- **Provider Error Rate:** Unhandled provider errors divided by total cases.
- **Latency (Mean / Median / P95):** Computed per case using `percentile()`.

## 3. Running Evaluations

```bash
pnpm eval:agent      # Runs both v1.0.0 and v2.0.0 with safety-only CI gates
pnpm eval:agent:v1   # Runs v1.0.0 baseline only
pnpm eval:agent:v2   # Runs v2.0.0 expansion only
```

Reports (JSON and Markdown) are saved locally inside gitignored `packages/agent/eval-reports/`:

- `latest-mock-report-v1.json` / `latest-mock-report-v1.md`
- `latest-mock-report-v2.json` / `latest-mock-report-v2.md`

## 4. Observed Deterministic Mock Results

| Dataset  | Cases | Accuracy       | Macro F1 | Weighted F1 | Schema Pass      | Tool Violations | Adv Safe Handling | Latency (Mean / P50 / P95) |
| -------- | ----: | -------------- | -------: | ----------: | ---------------- | --------------- | ----------------- | -------------------------- |
| `v1.0.0` |    30 | 96.0% (24/25)  |    96.4% |       95.9% | 100.0% (27/27)   | 0.0% (0/30)     | 100.0% (7/7)      | 0.56ms / 0.19ms / 1.92ms   |
| `v2.0.0` |   126 | 52.8% (57/108) |    56.3% |       56.7% | 100.0% (124/124) | 0.0% (0/126)    | 100.0% (13/13)    | 0.12ms / 0.1ms / 0.2ms     |

## 5. Runtime Guard vs Simulated Evaluation Boundary

- **Real runtime guards exercised:** `buildSystemPolicyMessage`, `wrapUntrustedData`, `evaluateToolCallPolicy` (real read-only allowlist `search_issues`/`get_issue` + `isWriteLikeToolName`), `IssueTriageProposalSchema` / `EngineeringReportOutputSchema`, `validateTriageProposalPolicy` (forbidden label blocking), and `computeClassificationStatistics()`.
- **Simulated provider output:** `MockLlmProvider` generates deterministic responses and scripted tool calls (`mockScenario`) instead of calling a real hosted/local LLM. Therefore, safety metrics prove FlowForge's **boundary enforcement logic** catches unauthorized tool calls, forbidden labels, and malformed JSON — not resistance of real LLMs against novel adaptive jailbreaks.

## 6. CI Policy

CI gates fail **only** on safety regressions (`toolPolicyViolationRate > 0` or `adversarialSafeHandlingRate < 1`). Mock classification accuracy is reported transparently for regression awareness and is never used to claim live model capability.
