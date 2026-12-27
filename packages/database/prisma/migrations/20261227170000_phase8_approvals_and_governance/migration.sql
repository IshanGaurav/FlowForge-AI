-- Phase 8: Human-in-the-Loop Approvals, Exact-Action Authorization & Audit Indexing
-- Additive, non-destructive migration preserving all 7 previous migrations and data.

CREATE TYPE "ApprovalStatus" AS ENUM (
  'PENDING',
  'APPROVED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
  'INVALIDATED'
);

ALTER TABLE "credentials"
  ADD COLUMN "secret_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "credentials"
  ADD CONSTRAINT "chk_credentials_secret_version_positive"
  CHECK ("secret_version" >= 1);

CREATE TABLE "approvals" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "workflow_id" UUID NOT NULL,
  "workflow_version_id" UUID NOT NULL,
  "approval_node_run_id" UUID NOT NULL,
  "approval_node_id" VARCHAR(64) NOT NULL,
  "target_action_node_run_id" UUID NOT NULL,
  "target_action_node_id" VARCHAR(64) NOT NULL,
  "connector_kind" VARCHAR(32) NOT NULL,
  "operation" VARCHAR(64) NOT NULL,
  "destination" VARCHAR(512) NOT NULL,
  "credential_id" UUID,
  "credential_version" INTEGER,
  "credential_key_version" VARCHAR(32),
  "transport_mode" VARCHAR(16) NOT NULL DEFAULT 'fixture',
  "summary" VARCHAR(500) NOT NULL,
  "rejection_behavior" VARCHAR(32) NOT NULL DEFAULT 'fail_run',
  "source_provider" VARCHAR(32),
  "source_model" VARCHAR(128),
  "source_is_mock" BOOLEAN NOT NULL DEFAULT false,
  "normalized_proposal" JSONB NOT NULL,
  "proposal_digest" VARCHAR(64) NOT NULL,
  "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "decided_by_user_id" UUID,
  "decided_at" TIMESTAMPTZ(6),
  "decision" VARCHAR(16),
  "decision_reason" VARCHAR(500),
  "invalidated_at" TIMESTAMPTZ(6),
  "invalidation_reason" VARCHAR(256),
  "consumed_at" TIMESTAMPTZ(6),
  "consumed_effect_key" VARCHAR(128),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "approvals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "fk_approvals_ws_run"
    FOREIGN KEY ("workspace_id", "run_id")
    REFERENCES "workflow_runs"("workspace_id", "id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_approvals_ws_wf_version"
    FOREIGN KEY ("workspace_id", "workflow_id", "workflow_version_id")
    REFERENCES "workflow_versions"("workspace_id", "workflow_id", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "fk_approvals_approval_node"
    FOREIGN KEY ("workspace_id", "run_id", "approval_node_run_id")
    REFERENCES "node_runs"("workspace_id", "run_id", "id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_approvals_target_node"
    FOREIGN KEY ("workspace_id", "run_id", "target_action_node_run_id")
    REFERENCES "node_runs"("workspace_id", "run_id", "id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_approvals_ws_credential"
    FOREIGN KEY ("workspace_id", "credential_id")
    REFERENCES "credentials"("workspace_id", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "approvals_decided_by_user_id_fkey"
    FOREIGN KEY ("decided_by_user_id")
    REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "chk_approvals_distinct_nodes"
    CHECK ("approval_node_run_id" <> "target_action_node_run_id"),
  CONSTRAINT "chk_approvals_digest_hex"
    CHECK ("proposal_digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "chk_approvals_expires_after_created"
    CHECK ("expires_at" > "created_at"),
  CONSTRAINT "chk_approvals_transport_mode"
    CHECK ("transport_mode" IN ('fixture', 'live')),
  CONSTRAINT "chk_approvals_rejection_behavior"
    CHECK ("rejection_behavior" IN ('fail_run', 'skip_target')),
  CONSTRAINT "chk_approvals_decision_values"
    CHECK ("decision" IS NULL OR "decision" IN ('APPROVE', 'REJECT')),
  CONSTRAINT "chk_approvals_decision_consistency"
    CHECK (
      (
        "status" = 'APPROVED'::"ApprovalStatus"
        AND "decision" = 'APPROVE'
        AND "decided_at" IS NOT NULL
      )
      OR (
        "status" = 'REJECTED'::"ApprovalStatus"
        AND "decision" = 'REJECT'
        AND "decided_at" IS NOT NULL
      )
      OR (
        "status" = 'INVALIDATED'::"ApprovalStatus"
        AND "invalidated_at" IS NOT NULL
      )
      OR (
        "status" IN ('PENDING'::"ApprovalStatus", 'EXPIRED'::"ApprovalStatus", 'CANCELLED'::"ApprovalStatus")
        AND "decision" IS NULL
        AND "decided_at" IS NULL
      )
    )
);

CREATE UNIQUE INDEX "uq_approvals_ws_run_id"
  ON "approvals"("workspace_id", "run_id", "id");

CREATE UNIQUE INDEX "uq_approvals_run_approval_target"
  ON "approvals"("workspace_id", "run_id", "approval_node_run_id", "target_action_node_run_id");

-- Enforce at most one PENDING approval per target action node within a run.
CREATE UNIQUE INDEX "uq_approvals_pending_target_action"
  ON "approvals"("workspace_id", "run_id", "target_action_node_run_id")
  WHERE "status" = 'PENDING'::"ApprovalStatus";

CREATE INDEX "idx_approvals_ws_status_created"
  ON "approvals"("workspace_id", "status", "created_at" DESC);

CREATE INDEX "idx_approvals_pending_expires"
  ON "approvals"("status", "expires_at" ASC);

CREATE INDEX "idx_approvals_ws_run"
  ON "approvals"("workspace_id", "run_id", "created_at" ASC);

CREATE INDEX "idx_approvals_target_lookup"
  ON "approvals"("workspace_id", "run_id", "target_action_node_run_id", "status");

-- Link external effects to exact-action approvals with composite tenant+run integrity.
ALTER TABLE "effects"
  ADD COLUMN "approval_id" UUID,
  ADD COLUMN "approval_digest" VARCHAR(64);

ALTER TABLE "effects"
  ADD CONSTRAINT "fk_effects_ws_run_approval"
  FOREIGN KEY ("workspace_id", "run_id", "approval_id")
  REFERENCES "approvals"("workspace_id", "run_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "effects"
  ADD CONSTRAINT "chk_effects_approval_digest_hex"
  CHECK ("approval_digest" IS NULL OR "approval_digest" ~ '^[0-9a-f]{64}$');

CREATE INDEX "idx_effects_ws_approval"
  ON "effects"("workspace_id", "approval_id")
  WHERE "approval_id" IS NOT NULL;

CREATE INDEX "idx_audit_events_ws_action_created"
  ON "audit_events"("workspace_id", "action", "created_at" DESC);
