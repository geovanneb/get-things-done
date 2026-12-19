import React from 'react';
import { useLanguage } from '@/i18n/LanguageProvider';
import Button from '@/components/common/Button';
import { useConfirm } from '@/components/common/ConfirmDialog';
import Modal from '@/components/common/Modal';
import Notice from '@/components/common/Notice';
import { useNotify } from '@/hooks/useNotify';
import { apiGet, apiPost } from '@/utils/api';
import type { TaskRunState } from '@/utils/taskRun';
import { useTaskRun } from './TaskRunContext';

interface Preview {
  run: string; token: string; candidateSha256: string; expires: number;
  files: Array<{ pdf?: string; id: string; path: string; text: string }>;
  log: { path: string; text: string };
  archive?: { source: string; destination: string };
  edits: { request?: { id: string } };
}

function DraftPdf({ encoded, path }: { encoded: string; path: string }) {
  const { t } = useLanguage();
  const [url, setUrl] = React.useState('');
  React.useEffect(() => {
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const local = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    setUrl(local);
    return () => URL.revokeObjectURL(local);
  }, [encoded]);
  // Native download links let the desktop save dialog use the proposed filename.
  return url ? <a download={path.split('/').pop()} href={url}>{t('taskDraft.download')}</a> : null;
}

export default function DraftReview({ taskId, workspace, dirty, recovery }: {
  taskId: string; workspace?: string; dirty: boolean; recovery: TaskRunState['recovery'];
}) {
  const { t } = useLanguage();
  const notify = useNotify();
  const confirm = useConfirm();
  const ctx = useTaskRun();
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [busy, setBusy] = React.useState(false);
  const active = React.useRef(false);
  const url = '/api/tasks/' + encodeURIComponent(taskId) + '/draft';
  React.useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  React.useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => { setPreview(null); ctx?.refresh(); }, Math.max(0, preview.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, ctx]);

  async function act(action: 'review' | 'publish' | 'discard' | 'acknowledge') {
    if (busy || !workspace) return;
    if (action === 'discard' && !(await confirm({ title: t('taskDraft.discard'), message: t('taskDraft.discardConfirm'),
      confirmLabel: t('taskDraft.discard') }))) return;
    if (!active.current) return;
    setBusy(true);
    try {
      if (action === 'review') {
        const draft = await apiGet<Preview | null>(url, workspace);
        if (active.current) setPreview(draft);
        if (!draft) throw new Error();
      } else {
        const body = recovery && recovery !== 'unknown'
          ? { action, attempt: recovery.attempt, inventory: recovery.inventory }
          : { action, token: preview?.token, run: preview?.run, candidateSha256: preview?.candidateSha256 };
        await apiPost(url, body, workspace);
        if (active.current) {
          setPreview(null);
          if (action === 'publish') notify.success(t('taskDraft.saved'));
        }
      }
    } catch {
      if (active.current) notify.error(new Error(t('taskDraft.retry')), t('taskDraft.review'));
    } finally {
      if (active.current) { setBusy(false); ctx?.mutated(); }
    }
  }

  if (recovery) return (
    <Notice tone="warning">
      <div style={{ overflowWrap: 'anywhere' }}>
        {t('taskDraft.recovery')}
        <details>
          <summary>{t('taskDraft.details')}</summary>
          <code>.situation-board/publications/{taskId}/</code>
          {recovery !== 'unknown' && <p><code>.situation-board/publications/history-{recovery.attempt}/</code></p>}
        </details>
        {recovery !== 'unknown' && <Button size="sm" loading={busy} disabled={dirty} onClick={() => void act('acknowledge')}>
          {t('taskDraft.keep')}
        </Button>}
      </div>
    </Notice>
  );
  return (
    <div style={{ display: 'grid', gap: 'var(--space-2)', minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 'var(--text-sm)' }}>{t('taskDraft.ready')}</p>
      <Button size="sm" loading={busy && !preview} onClick={() => void act('review')}>{t('taskDraft.review')}</Button>
      <Modal isOpen={!!preview} onClose={() => { if (!busy) setPreview(null); }} size="xl"
        title={t('taskDraft.review')} description={t('taskDraft.publishHint')}
        footer={<>
          <Button variant="ghost" disabled={busy} onClick={() => setPreview(null)}>{t('taskDraft.close')}</Button>
          <Button disabled={busy} onClick={() => void act('discard')}>{t('taskDraft.discard')}</Button>
          <Button variant="primary" loading={busy} disabled={dirty || busy} onClick={() => void act('publish')}>{t('taskDraft.publish')}</Button>
        </>}>
        {preview && <div style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
          {dirty && <Notice tone="warning">{t('taskOwner.saveFirst')}</Notice>}
          {preview.archive && <p>{t('taskDraft.archive')} <code>{preview.archive.source} → {preview.archive.destination}</code></p>}
          {preview.edits.request && <p>{t('taskDraft.address')} {preview.edits.request.id}</p>}
          {[...preview.files, preview.log].map(file => <section key={file.path}>
            <h3>{file.path}</h3>
            {'pdf' in file && typeof file.pdf === 'string' && <DraftPdf encoded={file.pdf} path={file.path} />}
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-relaxed)' }}>{file.text}</div>
          </section>)}
        </div>}
      </Modal>
    </div>
  );
}
