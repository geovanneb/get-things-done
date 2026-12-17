import type React from 'react';
import { tr } from '@/i18n/current';
import { useLanguage } from '@/i18n/LanguageProvider';
import { useApi } from '@/hooks/useApi';
import type { OutputTemplate } from '@/types';
import { sectionLabelStyle } from './styles';
import AddButton from './AddButton';
import DeliverableRow, { DeliverableItem } from './DeliverableRow';
import type { TaskProgress } from '@/utils/deliverableProgress';
import { formatRelativeTime } from '@/utils/format';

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
  /** The deliverables' steps, on a saved task's page once known; left out in the New Task modal and routines. */
  progress?: TaskProgress | null;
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
  progress,
}: DeliverableListProps) {
  const { data: templates } = useApi<OutputTemplate[]>('/api/outputs/templates');
  const { t } = useLanguage();
  // Said once for the whole task: how long its folder has been quiet, and saved files named after no deliverable.
  const notes = [
    progress?.quiet_minutes != null ? t('deliverableSteps.quiet', { minutes: progress.quiet_minutes }) : null,
    progress?.other_files ? t('deliverableSteps.otherFiles', { count: progress.other_files.count, when: formatRelativeTime(progress.other_files.saved_at) }) : null,
  ].filter((n): n is string => !!n);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <h3 style={{ margin: 0, ...sectionLabelStyle }}>{label}</h3>
        {!readOnly && <AddButton onClick={onAdd} />}
      </div>
      {notes.map((note) => (
        <p key={note} role="status" style={{ margin: '0 0 8px', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>{note}</p>
      ))}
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
              progress={progress && item.id ? progress.rows.get(item.id) : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}
