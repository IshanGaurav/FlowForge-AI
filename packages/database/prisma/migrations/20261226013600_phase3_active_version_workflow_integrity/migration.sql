-- Enforce that workflows.active_version_id belongs to both the same workspace AND the exact same workflow.
-- Nullable active_version_id remains supported under PostgreSQL MATCH SIMPLE semantics.

-- DropForeignKey
ALTER TABLE "workflows" DROP CONSTRAINT "workflows_workspace_id_active_version_id_fkey";

-- CreateIndex
CREATE UNIQUE INDEX "uq_workflow_versions_ws_wf_id" ON "workflow_versions"("workspace_id", "workflow_id", "id");

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_workspace_id_id_active_version_id_fkey" FOREIGN KEY ("workspace_id", "id", "active_version_id") REFERENCES "workflow_versions"("workspace_id", "workflow_id", "id") ON DELETE NO ACTION ON UPDATE NO ACTION;
