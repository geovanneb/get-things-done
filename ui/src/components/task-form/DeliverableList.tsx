import type React from 'react';
import { tr } from '@/i18n/current';
import { useApi } from '@/hooks/useApi';
import type { OutputTemplate } from '@/types';
import { sectionLabelStyle } from './styles';
import AddButton from './AddButton';
import DeliverableRow, { DeliverableItem } from './DeliverableRow';

interface DeliverableListProps {
  items: DeliverableItem[];
  onChange: (index: number, patch: Partial<DeliverableItem>) => void;
  onRemove: (index: number) => void;
  onAdd: () => void;
  label?: string;
  emptyText?: string;
  /** Shown as it is: no adding (an archived task). */
  readOnly?: boolean;
  /** The task's files, for "Answer in an attached file"; left out where tasks have no files (routines). */
  files?: string[];
  /** Where to add a file when none is attached yet. */
  noFilesHint?: string;
  /** Actions on a saved deliverable (team review), shown in its row. */
  renderActions?: (item: DeliverableItem) => React.ReactNode;
}

/**
 * Deliverables section shared by the New Task modal and the Edit Task
 * overlay: a header with an "Add" button, and one DeliverableRow per item.
 */
export default function DeliverableList({
  items,
  onChange,
  onRemove,
  onAdd,
  label = tr('deliverableList.deliverables'),
  emptyText = tr('deliverableList.noDeliverablesDefined'),
  readOnly = false,
  files,
  noFilesHint,
  renderActions,
}: DeliverableListProps) {
  const { data: templates } = useApi<OutputTemplate[]>('/api/outputs/templates');

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <h3 style={{ margin: 0, ...sectionLabelStyle }}>{label}</h3>
        {!readOnly && <AddButton onClick={onAdd} />}
      </div>
      {items.length === 0 ? (
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-muted)', fontStyle: 'italic', margin: 0 }}>
          {emptyText}
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {items.map((item, i) => (
            <DeliverableRow
              key={item.id ?? i}
              item={item}
              index={i}
              templates={templates ?? []}
              onChange={(patch) => onChange(i, patch)}
              onRemove={() => onRemove(i)}
              files={files}
              actions={renderActions?.(item)}
              noFilesHint={noFilesHint}
            />
          ))}
        </div>
      )}
    </div>
  );
}
