'use client';

import { useParams } from 'next/navigation';
import { WorkflowEditorWorkspace } from '@/components/workflow-editor/workflow-editor-workspace';

export default function WorkflowDetailPage() {
  const params = useParams<{ id: string }>();
  return <WorkflowEditorWorkspace workflowId={params.id} />;
}
