-- CreateTable
CREATE TABLE "workflows" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "draft_definition" JSONB NOT NULL,
    "draft_revision" INTEGER NOT NULL DEFAULT 1,
    "active_version_id" UUID,
    "archived_at" TIMESTAMPTZ(6),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_versions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "workflow_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "digest" VARCHAR(64) NOT NULL,
    "published_by_user_id" UUID,
    "published_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "action" VARCHAR(80) NOT NULL,
    "resource_type" VARCHAR(64) NOT NULL,
    "resource_id" UUID NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_workflows_workspace_updated" ON "workflows"("workspace_id", "updated_at" DESC);

-- CreateIndex
CREATE INDEX "idx_workflows_workspace_archived" ON "workflows"("workspace_id", "archived_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_workflows_workspace_id" ON "workflows"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_workflow_versions_ws_wf_ver" ON "workflow_versions"("workspace_id", "workflow_id", "version" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_workflow_versions_workspace_id" ON "workflow_versions"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_workflow_versions_workflow_version" ON "workflow_versions"("workflow_id", "version");

-- CreateIndex
CREATE INDEX "idx_audit_events_workspace_created" ON "audit_events"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_events_resource" ON "audit_events"("workspace_id", "resource_type", "resource_id");

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_workspace_id_active_version_id_fkey" FOREIGN KEY ("workspace_id", "active_version_id") REFERENCES "workflow_versions"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workspace_id_workflow_id_fkey" FOREIGN KEY ("workspace_id", "workflow_id") REFERENCES "workflows"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Data integrity checks
ALTER TABLE "workflows" ADD CONSTRAINT "chk_workflows_draft_revision_positive" CHECK ("draft_revision" >= 1);
ALTER TABLE "workflow_versions" ADD CONSTRAINT "chk_workflow_versions_version_positive" CHECK ("version" >= 1);
ALTER TABLE "workflow_versions" ADD CONSTRAINT "chk_workflow_versions_digest_hex" CHECK ("digest" ~ '^[a-f0-9]{64}$');

-- Enforce immutable published workflow versions at the database layer.
-- Deletes remain permitted only for administrative/test workspace cascade cleanup.
CREATE OR REPLACE FUNCTION prevent_workflow_version_update()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'workflow_versions rows are immutable and cannot be updated (id=%)', OLD.id
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "trg_workflow_versions_immutable"
BEFORE UPDATE ON "workflow_versions"
FOR EACH ROW
EXECUTE FUNCTION prevent_workflow_version_update();
