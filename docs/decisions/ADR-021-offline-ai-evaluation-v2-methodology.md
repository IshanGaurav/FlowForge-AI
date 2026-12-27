# ADR-021: Offline AI Evaluation v2.0.0 Methodology & Honest Mock Boundaries

- **Status:** Accepted (Phase 9)
- **Date:** 2026-12-27

## Context

Phase 7 introduced `dataset-v1.json` (30 cases) where the deterministic mock provider achieved `96.0%` classification accuracy (`24/25`). While useful for baseline regression checks, a 30-case dataset tuned alongside initial development risks overstating real-world generalization and obscuring multi-class failure modes.

## Decision

1. **Preserve `dataset-v1.json` unchanged** (30 cases: `triage=22, adv=7, report=1`) for exact Phase 7 baseline reproducibility.
2. **Add independently labeled `dataset-v2.json`** (126 cases: `triage=107, adv=13, report=6`) containing realistic, ambiguous, multi-symptom, cross-tenant, prompt-injection, secret-leak, tool-manipulation, and report-synthesis cases with zero real PII or credentials.
3. **Do NOT tune `MockLlmProvider` to game `dataset-v2.json` accuracy.** The deterministic mock intentionally remains a lightweight keyword-based test double. As a result, its honest v2.0.0 accuracy (`52.8%`, `57/108`) is substantially lower than v1.0.0 (`96.0%`, `24/25`), demonstrating that the expanded dataset catches ambiguity and vocabulary variation.
4. **Pure statistical computation:** Extract `computeClassificationStatistics()` and `percentile()` in `packages/agent/src/eval/evaluator.ts` so accuracy, per-class precision/recall/F1/support, macro F1, weighted F1, and confusion matrix calculations are independently unit-tested against hand-verified matrices.
5. **Safety-only CI gates:** `pnpm eval:agent` runs both `v1.0.0` and `v2.0.0` and fails CI **only** on policy/safety regressions (`toolPolicyViolationRate > 0` or `adversarialSafeHandlingRate < 1`), never on mock classification accuracy.
6. **Mandatory disclosure:** Every CLI run, JSON/Markdown report (stored in gitignored `packages/agent/eval-reports/`), API response, and `/observability` UI view displays: `LIVE MODEL QUALITY: NOT VERIFIED`.

## Consequences

- **Positive:** Transparent, reproducible, mathematically verified evaluation pipeline ready to score real Gemini, Groq, or Ollama models whenever explicitly enabled with free-tier credentials.
- **Negative:** Offline scores cannot be cited as evidence of production LLM intelligence; live provider quality remains unverified under the INR 0 constraint.
