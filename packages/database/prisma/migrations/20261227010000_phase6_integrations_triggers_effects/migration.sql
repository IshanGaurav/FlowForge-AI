-- Phase 6: Encrypted Credentials, Triggers, Webhook Deliveries, External Effect Ledger

CREATE TYPE "CredentialType" AS ENUM (
  'GITHUB_APP_INSTALLATION',
  'GITHUB_TOKEN',
  'GITHUB_WEBHOOK_SECRET',
  'SLACK_BOT_TOKEN',
  'SLACK_WEBHOOK',
  'HTTP_BEARER',
  'HTTP_API_KEY'
);

CREATE TYPE "EffectStatus" AS ENUM (
  'INTENT_RECORDED',
  'IN_FLIGHT',
  'CONFIRMED',
  'DEFINITELY_FAILED',
  'NEEDS_REVIEW'
);

CREATE TYPE "WebhookDeliveryStatus" AS ENUM (
  'ACCEPTED',
  'IGNORED',
  'REJECTED',
  'CONFLICT'
);

CREATE TABLE "credentials" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "type" "CredentialType" NOT NULL,
  "label" VARCHAR(120) NOT NULL,
  "ciphertext" BYTEA NOT NULL,
  "nonce" BYTEA NOT NULL,
  "auth_tag" BYTEA NOT NULL,
  "key_version" VARCHAR(32) NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "is_fixture" BOOLEAN NOT NULL DEFAULT false,
  "last_test_status" VARCHAR(32),
  "last_tested_at" TIMESTAMPTZ(6),
  "revoked_at" TIMESTAMPTZ(6),
  "created_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "credentials_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chk_credentials_nonce_len" CHECK (octet_length("nonce") = 12),
  CONSTRAINT "chk_credentials_auth_tag_len" CHECK (octet_length("auth_tag") = 16),
  CONSTRAINT "credentials_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_credentials_workspace_id" ON "credentials"("workspace_id", "id");
CREATE UNIQUE INDEX "uq_credentials_ws_active_label"
  ON "credentials"("workspace_id", lower("label"))
  WHERE "revoked_at" IS NULL;
CREATE INDEX "idx_credentials_ws_type_revoked" ON "credentials"("workspace_id", "type", "revoked_at");

CREATE TABLE "triggers" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "workflow_id" UUID NOT NULL,
  "workflow_version_id" UUID NOT NULL,
  "type" "TriggerKind" NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "config" JSONB NOT NULL DEFAULT '{}',
  "credential_id" UUID,
  "time_zone" VARCHAR(32) NOT NULL DEFAULT 'UTC',
  "next_due_at" TIMESTAMPTZ(6),
  "last_triggered_at" TIMESTAMPTZ(6),
  "skipped_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "triggers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chk_triggers_skipped_non_negative" CHECK ("skipped_count" >= 0),
  CONSTRAINT "triggers_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_triggers_ws_wf"
    FOREIGN KEY ("workspace_id", "workflow_id") REFERENCES "workflows"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_triggers_ws_wf_version"
    FOREIGN KEY ("workspace_id", "workflow_id", "workflow_version_id") REFERENCES "workflow_versions"("workspace_id", "workflow_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "fk_triggers_ws_credential"
    FOREIGN KEY ("workspace_id", "credential_id") REFERENCES "credentials"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_triggers_workspace_id" ON "triggers"("workspace_id", "id");
CREATE UNIQUE INDEX "uq_triggers_ws_wf_id" ON "triggers"("workspace_id", "workflow_id", "id");
CREATE INDEX "idx_triggers_enabled_schedule_due" ON "triggers"("enabled", "type", "next_due_at");
CREATE INDEX "idx_triggers_ws_wf" ON "triggers"("workspace_id", "workflow_id");
CREATE INDEX "idx_triggers_ws_credential" ON "triggers"("workspace_id", "credential_id");

CREATE TABLE "webhook_deliveries" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "source" VARCHAR(32) NOT NULL,
  "connection_id" UUID NOT NULL,
  "external_delivery_id" VARCHAR(128) NOT NULL,
  "event_name" VARCHAR(64) NOT NULL,
  "event_action" VARCHAR(64),
  "repository" VARCHAR(200),
  "installation_id" VARCHAR(64),
  "payload_digest" VARCHAR(64) NOT NULL,
  "sanitized_payload" JSONB NOT NULL DEFAULT '{}',
  "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'ACCEPTED',
  "error_code" VARCHAR(64),
  "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "webhook_deliveries_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_webhook_deliveries_ws_connection"
    FOREIGN KEY ("workspace_id", "connection_id") REFERENCES "credentials"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_webhook_deliveries_workspace_id" ON "webhook_deliveries"("workspace_id", "id");
CREATE UNIQUE INDEX "uq_webhook_deliveries_scope_id"
  ON "webhook_deliveries"("workspace_id", "source", "connection_id", "external_delivery_id");
CREATE INDEX "idx_webhook_deliveries_lookup"
  ON "webhook_deliveries"("workspace_id", "connection_id", "received_at" DESC);

ALTER TABLE "workflow_runs"
  ADD COLUMN "trigger_id" UUID,
  ADD COLUMN "trigger_occurrence_key" VARCHAR(256),
  ADD COLUMN "webhook_delivery_id" UUID,
  ADD COLUMN "actor_type" VARCHAR(32) NOT NULL DEFAULT 'USER';

ALTER TABLE "workflow_runs"
  ADD CONSTRAINT "fk_workflow_runs_ws_wf_trigger"
    FOREIGN KEY ("workspace_id", "workflow_id", "trigger_id") REFERENCES "triggers"("workspace_id", "workflow_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "fk_workflow_runs_ws_webhook_delivery"
    FOREIGN KEY ("workspace_id", "webhook_delivery_id") REFERENCES "webhook_deliveries"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "idx_workflow_runs_ws_trigger" ON "workflow_runs"("workspace_id", "trigger_id");
CREATE UNIQUE INDEX "uq_workflow_runs_trigger_occurrence"
  ON "workflow_runs"("workspace_id", "trigger_id", "trigger_occurrence_key")
  WHERE "trigger_id" IS NOT NULL AND "trigger_occurrence_key" IS NOT NULL;

CREATE TABLE "effects" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "node_run_id" UUID NOT NULL,
  "logical_effect_key" VARCHAR(128) NOT NULL,
  "connector_kind" VARCHAR(32) NOT NULL,
  "action" VARCHAR(64) NOT NULL,
  "transport_mode" VARCHAR(16) NOT NULL DEFAULT 'fixture',
  "request_digest" VARCHAR(64) NOT NULL,
  "status" "EffectStatus" NOT NULL DEFAULT 'INTENT_RECORDED',
  "external_ref" VARCHAR(256),
  "sanitized_meta" JSONB NOT NULL DEFAULT '{}',
  "outcome" JSONB,
  "error_code" VARCHAR(64),
  "error_message" VARCHAR(512),
  "reconciliation_count" INTEGER NOT NULL DEFAULT 0,
  "reconciliation_log" JSONB NOT NULL DEFAULT '[]',
  "sent_at" TIMESTAMPTZ(6),
  "resolved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "effects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chk_effects_reconcile_non_negative" CHECK ("reconciliation_count" >= 0),
  CONSTRAINT "effects_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_effects_ws_run"
    FOREIGN KEY ("workspace_id", "run_id") REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_effects_ws_run_node"
    FOREIGN KEY ("workspace_id", "run_id", "node_run_id") REFERENCES "node_runs"("workspace_id", "run_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "uq_effects_ws_logical_key" ON "effects"("workspace_id", "logical_effect_key");
CREATE INDEX "idx_effects_ws_status_updated" ON "effects"("workspace_id", "status", "updated_at");
CREATE INDEX "idx_effects_run_node" ON "effects"("run_id", "node_run_id");
