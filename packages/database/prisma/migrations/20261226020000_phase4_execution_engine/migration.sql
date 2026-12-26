-- Phase 4: Custom Durable Workflow Execution Engine
-- Incremental, non-destructive migration preserving all Phase 2 and Phase 3 data and constraints.

-- CreateEnum
CREATE TYPE "WorkflowRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'CANCEL_REQUESTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW');

-- CreateEnum
CREATE TYPE "NodeRunStatus" AS ENUM ('PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING_APPROVAL', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'NEEDS_REVIEW');

-- CreateEnum
CREATE TYPE "EdgeRunState" AS ENUM ('UNRESOLVED', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "NodeAttemptStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'LEASE_LOST', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'CLAIMED', 'DISPATCHED', 'FAILED');

-- CreateEnum
CREATE TYPE "TriggerKind" AS ENUM ('MANUAL', 'WEBHOOK', 'SCHEDULE');

-- CreateEnum
CREATE TYPE "ExecutionErrorClass" AS ENUM ('TRANSIENT', 'PERMANENT', 'DEPENDENCY_UNAVAILABLE', 'TIMEOUT', 'LEASE_LOST', 'CANCELLED', 'UNKNOWN_UNSAFE');

-- CreateTable
CREATE TABLE "workflow_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "workflow_id" UUID NOT NULL,
    "workflow_version_id" UUID NOT NULL,
    "initiated_by_user_id" UUID,
    "trigger_type" "TriggerKind" NOT NULL DEFAULT 'MANUAL',
    "input" JSONB NOT NULL DEFAULT '{}',
    "status" "WorkflowRunStatus" NOT NULL DEFAULT 'QUEUED',
    "idempotency_key" VARCHAR(128),
    "request_fingerprint" VARCHAR(64),
    "parent_run_id" UUID,
    "stop_reason" VARCHAR(64),
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(512),
    "cancel_requested_at" TIMESTAMPTZ(6),
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "workflow_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "node_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_id" VARCHAR(64) NOT NULL,
    "node_type" VARCHAR(64) NOT NULL,
    "status" "NodeRunStatus" NOT NULL DEFAULT 'PENDING',
    "dispatch_generation" INTEGER NOT NULL DEFAULT 1,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "fence_token" BIGINT NOT NULL DEFAULT 0,
    "lease_owner" VARCHAR(128),
    "lease_until" TIMESTAMPTZ(6),
    "next_attempt_at" TIMESTAMPTZ(6),
    "output" JSONB,
    "error_class" "ExecutionErrorClass",
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(512),
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "node_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "edge_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "from_node_id" VARCHAR(64) NOT NULL,
    "to_node_id" VARCHAR(64) NOT NULL,
    "port" VARCHAR(32) NOT NULL DEFAULT 'default',
    "state" "EdgeRunState" NOT NULL DEFAULT 'UNRESOLVED',
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "edge_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "node_attempts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_run_id" UUID NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "dispatch_generation" INTEGER NOT NULL,
    "fence_token" BIGINT NOT NULL,
    "worker_id" VARCHAR(128) NOT NULL,
    "status" "NodeAttemptStatus" NOT NULL DEFAULT 'RUNNING',
    "error_class" "ExecutionErrorClass",
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(512),
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "node_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "node_run_id" UUID NOT NULL,
    "kind" VARCHAR(32) NOT NULL DEFAULT 'DISPATCH_NODE',
    "dispatch_generation" INTEGER NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "available_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claim_owner" VARCHAR(128),
    "claim_until" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(512),
    "dispatched_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_events" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_workflow_runs_ws_created_id" ON "workflow_runs"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "idx_workflow_runs_ws_wf_created" ON "workflow_runs"("workspace_id", "workflow_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_workflow_runs_ws_status" ON "workflow_runs"("workspace_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "uq_workflow_runs_workspace_id" ON "workflow_runs"("workspace_id", "id");

-- Scoped idempotency uniqueness (partial index allows multiple runs without an Idempotency-Key).
CREATE UNIQUE INDEX "uq_workflow_runs_ws_wf_idem"
    ON "workflow_runs"("workspace_id", "workflow_id", "idempotency_key")
    WHERE "idempotency_key" IS NOT NULL;

-- CreateIndex
CREATE INDEX "idx_node_runs_status_lease_until" ON "node_runs"("status", "lease_until");

-- CreateIndex
CREATE INDEX "idx_node_runs_status_next_attempt" ON "node_runs"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "idx_node_runs_ws_status" ON "node_runs"("workspace_id", "status");

-- CreateIndex
CREATE INDEX "idx_node_runs_run_status" ON "node_runs"("run_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "uq_node_runs_run_node" ON "node_runs"("run_id", "node_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_node_runs_workspace_id" ON "node_runs"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_node_runs_ws_run_id" ON "node_runs"("workspace_id", "run_id", "id");

-- CreateIndex
CREATE INDEX "idx_edge_runs_run_to" ON "edge_runs"("run_id", "to_node_id");

-- CreateIndex
CREATE INDEX "idx_edge_runs_run_from" ON "edge_runs"("run_id", "from_node_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_edge_runs_run_edge" ON "edge_runs"("run_id", "from_node_id", "to_node_id", "port");

-- CreateIndex
CREATE INDEX "idx_node_attempts_run_started" ON "node_attempts"("run_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_node_attempts_node_attempt_no" ON "node_attempts"("node_run_id", "attempt_no");

-- CreateIndex
CREATE UNIQUE INDEX "uq_node_attempts_node_fence_token" ON "node_attempts"("node_run_id", "fence_token");

-- CreateIndex
CREATE INDEX "idx_outbox_status_available" ON "outbox"("status", "available_at");

-- CreateIndex
CREATE INDEX "idx_outbox_status_claim_until" ON "outbox"("status", "claim_until");

-- CreateIndex
CREATE INDEX "idx_outbox_node_gen" ON "outbox"("node_run_id", "dispatch_generation");

-- CreateIndex
CREATE UNIQUE INDEX "uq_outbox_kind_node_gen" ON "outbox"("kind", "node_run_id", "dispatch_generation");

-- CreateIndex
CREATE INDEX "idx_execution_events_ws_run_seq" ON "execution_events"("workspace_id", "run_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "uq_execution_events_run_seq" ON "execution_events"("run_id", "seq");

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "fk_workflow_runs_ws_wf" FOREIGN KEY ("workspace_id", "workflow_id") REFERENCES "workflows"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (Phase 3 invariant: run must reference a version belonging to the exact same workspace AND workflow)
ALTER TABLE "workflow_runs" ADD CONSTRAINT "fk_workflow_runs_ws_wf_version" FOREIGN KEY ("workspace_id", "workflow_id", "workflow_version_id") REFERENCES "workflow_versions"("workspace_id", "workflow_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_initiated_by_user_id_fkey" FOREIGN KEY ("initiated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "fk_workflow_runs_parent" FOREIGN KEY ("workspace_id", "parent_run_id") REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "node_runs" ADD CONSTRAINT "node_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_runs" ADD CONSTRAINT "fk_node_runs_ws_run" FOREIGN KEY ("workspace_id", "run_id") REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "edge_runs" ADD CONSTRAINT "edge_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "edge_runs" ADD CONSTRAINT "fk_edge_runs_ws_run" FOREIGN KEY ("workspace_id", "run_id") REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_attempts" ADD CONSTRAINT "node_attempts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_attempts" ADD CONSTRAINT "fk_node_attempts_ws_run_node" FOREIGN KEY ("workspace_id", "run_id", "node_run_id") REFERENCES "node_runs"("workspace_id", "run_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "fk_outbox_ws_run_node" FOREIGN KEY ("workspace_id", "run_id", "node_run_id") REFERENCES "node_runs"("workspace_id", "run_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_events" ADD CONSTRAINT "execution_events_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_events" ADD CONSTRAINT "fk_execution_events_ws_run" FOREIGN KEY ("workspace_id", "run_id") REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK constraints enforcing monotonic / non-negative execution invariants
ALTER TABLE "node_runs"
    ADD CONSTRAINT "chk_node_runs_dispatch_gen_pos" CHECK ("dispatch_generation" >= 1),
    ADD CONSTRAINT "chk_node_runs_attempt_count_nonneg" CHECK ("attempt_count" >= 0),
    ADD CONSTRAINT "chk_node_runs_fence_token_nonneg" CHECK ("fence_token" >= 0);

ALTER TABLE "node_attempts"
    ADD CONSTRAINT "chk_node_attempts_attempt_no_pos" CHECK ("attempt_no" >= 1),
    ADD CONSTRAINT "chk_node_attempts_dispatch_gen_pos" CHECK ("dispatch_generation" >= 1),
    ADD CONSTRAINT "chk_node_attempts_fence_token_pos" CHECK ("fence_token" >= 1);

ALTER TABLE "outbox"
    ADD CONSTRAINT "chk_outbox_dispatch_gen_pos" CHECK ("dispatch_generation" >= 1),
    ADD CONSTRAINT "chk_outbox_attempts_nonneg" CHECK ("attempts" >= 0);

ALTER TABLE "execution_events"
    ADD CONSTRAINT "chk_execution_events_seq_pos" CHECK ("seq" >= 1);
