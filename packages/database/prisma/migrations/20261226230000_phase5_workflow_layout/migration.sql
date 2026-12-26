-- Phase 5: Separate visual presentation layout from canonical executable workflow definitions.
-- Nullable JSONB columns preserve all Phase 3/4 workflows and immutable workflow_versions rows.

ALTER TABLE "workflows" ADD COLUMN "draft_layout" JSONB;
ALTER TABLE "workflow_versions" ADD COLUMN "layout" JSONB;
