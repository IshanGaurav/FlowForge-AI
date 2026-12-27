-- Phase 9: Observability trace correlation fields and bounded aggregation indexes.
-- Strictly additive and non-destructive.

ALTER TABLE "workflow_runs"
  ADD COLUMN "trace_id" VARCHAR(32),
  ADD COLUMN "traceparent" VARCHAR(128);

CREATE INDEX "idx_workflow_runs_ws_status_created"
  ON "workflow_runs" ("workspace_id", "status", "created_at" DESC);

CREATE INDEX "idx_node_attempts_ws_started"
  ON "node_attempts" ("workspace_id", "started_at" DESC);
