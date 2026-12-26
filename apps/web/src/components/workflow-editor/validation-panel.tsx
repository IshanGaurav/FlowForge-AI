'use client';

import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import type { GraphValidationError, GraphValidationSummary } from '@flowforge/contracts';

interface ValidationPanelProps {
  validation: GraphValidationSummary | null;
  onFocusIssue: (issue: GraphValidationError) => void;
}

export function ValidationPanel({ validation, onFocusIssue }: ValidationPanelProps) {
  if (!validation) {
    return (
      <div className="flex items-center justify-between border-t border-[#263042] bg-[#10141c] px-4 py-2 text-xs text-[#64748b]">
        <span>
          Validation runs automatically after edits. Click Validate for an immediate check.
        </span>
      </div>
    );
  }

  return (
    <div className="border-t border-[#263042] bg-[#10141c] px-4 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          {validation.valid ? (
            <>
              <CheckCircle2 className="h-4 w-4 text-[#14b8a6]" />
              <span className="font-medium text-[#5eead4]">Valid Publishable DAG</span>
            </>
          ) : (
            <>
              <XCircle className="h-4 w-4 text-[#f43f5e]" />
              <span className="font-medium text-[#fda4af]">
                {validation.errors.length} validation issue(s)
              </span>
            </>
          )}
          <span className="font-mono-tech text-[10px] text-[#64748b]">
            {validation.nodeCount} nodes · {validation.edgeCount} edges
          </span>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {validation.executableInCurrentPhase ? (
            <span className="rounded bg-[#14b8a6]/15 px-2 py-0.5 text-[#5eead4]">
              Executable now
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded bg-[#f59e0b]/15 px-2 py-0.5 text-[#fde68a]">
              <AlertTriangle className="h-3 w-3" />
              {validation.unsupportedExecutionNodeTypes.length > 0
                ? `Pending runtime: ${validation.unsupportedExecutionNodeTypes.join(', ')}`
                : 'Not executable'}
            </span>
          )}
        </div>
      </div>

      {validation.errors.length > 0 && (
        <ul className="mt-2 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
          {validation.errors.map((err, idx) => (
            <li key={`${err.code}-${idx}`}>
              <button
                type="button"
                onClick={() => onFocusIssue(err)}
                className="inline-flex items-center gap-1.5 rounded border border-[#f43f5e]/30 bg-[#f43f5e]/10 px-2 py-1 text-left text-[11px] text-[#fecdd3] hover:bg-[#f43f5e]/20 cursor-pointer"
              >
                <span className="font-mono-tech font-semibold">[{err.code}]</span>
                <span className="max-w-md truncate">{err.message}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
