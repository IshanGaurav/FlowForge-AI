'use client';

import { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { NODE_REGISTRY_SPEC, type NodeRegistryEntry, type NodeType } from '@flowforge/contracts';
import { Input } from '@/components/ui/input';
import { getNodeCategoryIcon } from './workflow-node';

interface NodePaletteProps {
  disabled: boolean;
  onAddNode: (type: NodeType) => void;
}

const CATEGORY_ORDER: ReadonlyArray<{
  key: NodeRegistryEntry['category'];
  label: string;
}> = [
  { key: 'trigger', label: 'Triggers' },
  { key: 'logic', label: 'Logic' },
  { key: 'output', label: 'Output' },
  { key: 'connector', label: 'Connectors' },
  { key: 'ai', label: 'AI' },
  { key: 'approval', label: 'Approval' },
];

export function NodePalette({ disabled, onAddNode }: NodePaletteProps) {
  const [search, setSearch] = useState('');

  const grouped = useMemo(() => {
    const query = search.trim().toLowerCase();
    const entries = Object.values(NODE_REGISTRY_SPEC).filter((entry) => {
      if (!query) return true;
      return (
        entry.label.toLowerCase().includes(query) ||
        entry.type.toLowerCase().includes(query) ||
        entry.category.toLowerCase().includes(query)
      );
    });

    return CATEGORY_ORDER.map((cat) => ({
      ...cat,
      items: entries.filter((e) => e.category === cat.key),
    })).filter((g) => g.items.length > 0);
  }, [search]);

  return (
    <div className="flex h-full flex-col bg-[#10141c]">
      <div className="border-b border-[#263042] p-3">
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[#94a3b8]">
          Node Palette
        </p>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#64748b]" />
          <Input
            aria-label="Search node palette"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search nodes..."
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-3">
        {grouped.length === 0 ? (
          <p className="text-xs text-[#64748b]">No matching node types.</p>
        ) : (
          grouped.map((group) => (
            <div key={group.key} className="space-y-1.5">
              <p className="px-1 text-[10px] font-semibold uppercase tracking-wider text-[#64748b]">
                {group.label}
              </p>
              {group.items.map((entry) => {
                const Icon = getNodeCategoryIcon(entry.type);
                return (
                  <button
                    key={entry.type}
                    type="button"
                    data-testid={`palette-add-${entry.type}`}
                    disabled={disabled}
                    draggable={!disabled}
                    onDragStart={(event) => {
                      event.dataTransfer.setData('application/flowforge-node-type', entry.type);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onClick={() => onAddNode(entry.type)}
                    className="group flex w-full items-center justify-between gap-2 rounded-md border border-[#263042] bg-[#151b26] px-2.5 py-2 text-left transition-colors hover:border-[#344158] hover:bg-[#1b2230] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                    title={
                      entry.executableInCurrentPhase
                        ? `Add ${entry.label} (drag or click)`
                        : `Add ${entry.label} (runtime pending)`
                    }
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon className="h-3.5 w-3.5 shrink-0 text-[#cbd5e1]" />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-[#eef2f7]">{entry.label}</p>
                        <p className="font-mono-tech text-[9px] text-[#64748b]">
                          {entry.executableInCurrentPhase ? 'Executable' : 'Runtime pending'}
                        </p>
                      </div>
                    </div>
                    <Plus className="h-3.5 w-3.5 shrink-0 text-[#64748b] group-hover:text-[#f59e0b]" />
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
