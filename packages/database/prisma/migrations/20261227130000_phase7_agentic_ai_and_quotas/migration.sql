-- Phase 7: Agentic AI Runtime, Durable Agent Checkpoints, Atomic Quota Reservations & LLM Credential Types
-- Non-destructive incremental migration preserving all Phase 2-6 tables, constraints, and records.

-- 1. Extend CredentialType enum for optional hosted LLM API keys (disabled by default under zero-cost policy)
ALTER TYPE "CredentialType" ADD VALUE IF NOT EXISTS 'GEMINI_API_KEY';
ALTER TYPE "CredentialType" ADD VALUE IF NOT EXISTS 'GROQ_API_KEY';

-- 2. Phase 7 enums
CREATE TYPE "AgentStepKind" AS ENUM ('MODEL_CALL', 'TOOL_CALL', 'FINAL_OUTPUT', 'RECOVERY');
CREATE TYPE "AgentStepStatus" AS ENUM ('STARTED', 'COMPLETED', 'FAILED', 'UNCERTAIN', 'CANCELLED');
CREATE TYPE "UsageReservationStatus" AS ENUM ('RESERVED', 'SETTLED', 'SETTLED_UNKNOWN', 'RELEASED');

-- 3. Workspace-scoped owner-controlled AI policy
CREATE TABLE "workspace_ai_policies" (
  "workspace_id" UUID NOT NULL,
  "enabled_providers" TEXT[] NOT NULL DEFAULT ARRAY['mock']::TEXT[],
  "allowed_models" JSONB NOT NULL DEFAULT '{}'::JSONB,
  "allowed_mcp_tools" TEXT[] NOT NULL DEFAULT ARRAY['search_issues', 'get_issue', 'list_pull_requests', 'get_check_status']::TEXT[],
  "max_requests_per_hour" INTEGER NOT NULL DEFAULT 60,
  "max_tokens_per_hour" INTEGER NOT NULL DEFAULT 60000,
  "max_tokens_per_run" INTEGER NOT NULL DEFAULT 12000,
  "max_steps_per_agent" INTEGER NOT NULL DEFAULT 6,
  "max_tool_calls_per_agent" INTEGER NOT NULL DEFAULT 6,
  "allow_hosted_providers" BOOLEAN NOT NULL DEFAULT FALSE,
  "allow_local_ollama" BOOLEAN NOT NULL DEFAULT FALSE,
  "updated_by_user_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "workspace_ai_policies_pkey" PRIMARY KEY ("workspace_id"),
  CONSTRAINT "fk_workspace_ai_policies_ws" FOREIGN KEY ("workspace_id")
    REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_ai_policy_max_requests_hour" CHECK ("max_requests_per_hour" >= 1 AND "max_requests_per_hour" <= 5000),
  CONSTRAINT "chk_ai_policy_max_tokens_hour" CHECK ("max_tokens_per_hour" >= 500 AND "max_tokens_per_hour" <= 2000000),
  CONSTRAINT "chk_ai_policy_max_tokens_run" CHECK ("max_tokens_per_run" >= 200 AND "max_tokens_per_run" <= 200000),
  CONSTRAINT "chk_ai_policy_max_steps" CHECK ("max_steps_per_agent" >= 1 AND "max_steps_per_agent" <= 10),
  CONSTRAINT "chk_ai_policy_max_tool_calls" CHECK ("max_tool_calls_per_agent" >= 0 AND "max_tool_calls_per_agent" <= 10)
);

-- 4. Durable agent step checkpoints (scoped to workspace, run, and node_run)
CREATE TABLE "agent_steps" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID NOT NULL,
  "node_run_id" UUID NOT NULL,
  "step_index" INTEGER NOT NULL,
  "kind" "AgentStepKind" NOT NULL,
  "status" "AgentStepStatus" NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "model" VARCHAR(128) NOT NULL,
  "is_mock" BOOLEAN NOT NULL DEFAULT FALSE,
  "tool_server" VARCHAR(64),
  "tool_name" VARCHAR(64),
  "logical_call_key" VARCHAR(160),
  "fence_token" BIGINT NOT NULL,
  "sanitized_input" JSONB,
  "sanitized_output" JSONB,
  "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
  "completion_tokens" INTEGER NOT NULL DEFAULT 0,
  "total_tokens" INTEGER NOT NULL DEFAULT 0,
  "duration_ms" INTEGER,
  "finish_reason" VARCHAR(64),
  "error_category" VARCHAR(64),
  "error_message" VARCHAR(1000),
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "agent_steps_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "uq_agent_steps_node_step_index" UNIQUE ("node_run_id", "step_index"),
  CONSTRAINT "fk_agent_steps_ws" FOREIGN KEY ("workspace_id")
    REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_agent_steps_ws_run" FOREIGN KEY ("workspace_id", "run_id")
    REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_agent_steps_ws_run_node" FOREIGN KEY ("workspace_id", "run_id", "node_run_id")
    REFERENCES "node_runs"("workspace_id", "run_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_agent_steps_step_index" CHECK ("step_index" >= 0),
  CONSTRAINT "chk_agent_steps_tokens_non_neg" CHECK ("prompt_tokens" >= 0 AND "completion_tokens" >= 0 AND "total_tokens" >= 0),
  CONSTRAINT "chk_agent_steps_duration_non_neg" CHECK ("duration_ms" IS NULL OR "duration_ms" >= 0)
);

CREATE INDEX "idx_agent_steps_ws_run_node_step"
  ON "agent_steps"("workspace_id", "run_id", "node_run_id", "step_index");
CREATE INDEX "idx_agent_steps_ws_status"
  ON "agent_steps"("workspace_id", "status");

-- 5. Atomic usage reservations for workspace & global hourly AI quota enforcement
CREATE TABLE "usage_reservations" (
  "id" UUID NOT NULL,
  "workspace_id" UUID NOT NULL,
  "run_id" UUID,
  "node_run_id" UUID,
  "logical_call_key" VARCHAR(160) NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "model" VARCHAR(128) NOT NULL,
  "is_mock" BOOLEAN NOT NULL DEFAULT FALSE,
  "window_start" TIMESTAMPTZ(6) NOT NULL,
  "reserved_requests" INTEGER NOT NULL DEFAULT 1,
  "reserved_tokens" INTEGER NOT NULL,
  "actual_prompt_tokens" INTEGER,
  "actual_completion_tokens" INTEGER,
  "actual_total_tokens" INTEGER,
  "status" "UsageReservationStatus" NOT NULL DEFAULT 'RESERVED',
  "reason" VARCHAR(256),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "settled_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "usage_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "uq_usage_reservations_ws_call_key" UNIQUE ("workspace_id", "logical_call_key"),
  CONSTRAINT "fk_usage_reservations_ws" FOREIGN KEY ("workspace_id")
    REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "fk_usage_reservations_ws_run" FOREIGN KEY ("workspace_id", "run_id")
    REFERENCES "workflow_runs"("workspace_id", "id") ON DELETE SET NULL ("run_id") ON UPDATE CASCADE,
  CONSTRAINT "chk_usage_res_reserved_requests" CHECK ("reserved_requests" >= 1),
  CONSTRAINT "chk_usage_res_reserved_tokens" CHECK ("reserved_tokens" >= 0),
  CONSTRAINT "chk_usage_res_actual_total" CHECK ("actual_total_tokens" IS NULL OR "actual_total_tokens" >= 0),
  CONSTRAINT "chk_usage_res_actual_prompt" CHECK ("actual_prompt_tokens" IS NULL OR "actual_prompt_tokens" >= 0),
  CONSTRAINT "chk_usage_res_actual_completion" CHECK ("actual_completion_tokens" IS NULL OR "actual_completion_tokens" >= 0)
);

CREATE INDEX "idx_usage_reservations_ws_window_status"
  ON "usage_reservations"("workspace_id", "window_start", "status");
CREATE INDEX "idx_usage_reservations_global_window_status"
  ON "usage_reservations"("window_start", "status");
CREATE INDEX "idx_usage_reservations_status_created"
  ON "usage_reservations"("status", "created_at");
