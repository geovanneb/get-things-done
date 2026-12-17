import React from 'react';
import { useLanguage } from '@/i18n/LanguageProvider';
import Badge from '@/components/common/Badge';
import Button from '@/components/common/Button';
import MoreInfo from '@/components/common/MoreInfo';
import { useNotify } from '@/hooks/useNotify';
import { useOpenAssistant } from '@/hooks/useOpenAssistant';
import { useAppState } from '@/store';
import { serverText } from '@/i18n/serverText';
import { apiGet, apiPost } from '@/utils/api';
import { teamReviewEligible, type TeamReviewState } from '@/utils/teamReview';
import type { DeliverableItem } from './DeliverableRow';

/**
 * Team review of a deck (#578), on the deliverable itself: one click converts the finished deck and opens Claude Code,
 * which makes a private Claude artifact the team comments on; one click later brings the feedback back. The state
 * (prepared, in review) is shown on the row, and is read again after a save and when the person comes back to the
 * window. While the task has unsaved changes nothing can be started: the server works from the saved task.
 */
export default function TeamReview({ taskId, item, dirty }: { taskId: string; item: DeliverableItem; dirty: boolean }) {
  const { t } = useLanguage();
  const notify = useNotify();
  const { workspace } = useAppState();
  const { open: launch, opening } = useOpenAssistant();
  const [state, setState] = React.useState<TeamReviewState | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const group = React.useRef<HTMLDivElement>(null);
  // Only the newest read or change may set the state: a late read never overwrites a newer answer.
  const latest = React.useRef(0);
  const eligible = teamReviewEligible(item, workspace?.team_review);
  const base = item.id ? `/api/tasks/${encodeURIComponent(taskId)}/deliverables/${encodeURIComponent(item.id)}/team-review` : '';
  const deckName = (item.file_path ?? '').split('/').pop() ?? '';
  const headingId = `team-review-${taskId}-${item.id ?? ''}`;
  // What the row is now (which deck, saved or not), and whether a preparation is on its way, for code that resumes
  // after an await: it acts only if the row is still the one it started from.
  const identity = `${base}\u0000${item.file_path ?? ''}\u0000${dirty ? 'dirty' : 'saved'}`;
  const now = React.useRef({ identity, mounted: true, preparing: false });
  now.current.identity = identity;
  React.useEffect(() => {
    const current = now.current;
    current.mounted = true;
    return () => { current.mounted = false; };
  }, []);

  const load = React.useCallback(async () => {
    if (!eligible || !base) return;
    const mine = ++latest.current;
    try {
      const read = await apiGet<TeamReviewState>(base, workspace?.path);
      if (mine !== latest.current) return;
      setState(read);
      setFailed(false);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [eligible, base, workspace?.path]);

  React.useEffect(() => {
    // Read again after a save too (`dirty` back to false): the server works from the saved task.
    void load();
    // Claude Code works in its own window: the state is read again when the person comes back here.
    // Not while a preparation is on its way: its answer is newer than anything a read could bring.
    const onFocus = () => { if (!now.current.preparing) void load(); };
    window.addEventListener('focus', onFocus);
    // On cleanup, reads still on their way are dropped: the counter moves past them.
    const reads = latest;
    return () => {
      window.removeEventListener('focus', onFocus);
      reads.current++;
    };
  }, [load, dirty, item.file_path, item.status]);

  if (!eligible || !item.id) return null;
  if (failed) {
    return (
      <div style={box} role="group" aria-labelledby={headingId}>
        <span id={headingId} style={srOnly}>{t('teamReview.groupLabel', { deck: deckName })}</span>
        <div style={row}>
          <p style={hint} role="status">{t('teamReview.couldNotRead')}</p>
          <Button size="sm" variant="ghost" onClick={() => void load()}>{t('retry')}</Button>
        </div>
      </div>
    );
  }
  if (!state || state.unavailable) return null;

  const review = state.review;
  const request = (kind: 'review-open' | 'review-pull') => launch({ workspace: workspace?.path, tool: 'claude-code', start: { request: kind, id: `${taskId} ${item.id}` } });

  const start = async () => {
    setBusy(true);
    const startedAs = identity;
    now.current.preparing = true;
    const mine = ++latest.current;
    try {
      const result = await apiPost<{ review: NonNullable<TeamReviewState['review']>; already: boolean }>(base, undefined, workspace?.path);
      // The row changed meanwhile (another deck, unsaved edits, closed): nothing is launched for the old deck.
      if (!now.current.mounted || now.current.identity !== startedAs) return;
      if (mine === latest.current) setState({ review: result.review });
      if (!result.already) await request('review-open');
      if (now.current.mounted) group.current?.focus();
    } catch (err) {
      notify.error(err, t('teamReview.couldNotPrepare'));
    } finally {
      now.current.preparing = false;
      if (now.current.mounted) setBusy(false);
    }
  };

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      notify.success(t('teamReview.linkCopied'));
    } catch {
      notify.warning(t('teamReview.couldNotCopy', { url }));
    }
  };

  // A review prepared from a deck that changed since is prepared again, from the deck as it is now.
  const prepare = !review || (review.status === 'converted' && review.source_changed);
  const differences = review && !prepare ? review.not_converted : [];

  return (
    <div ref={group} tabIndex={-1} style={box} role="group" aria-labelledby={headingId}>
      <span id={headingId} style={srOnly}>{t('teamReview.groupLabel', { deck: deckName })}</span>
      {prepare && (
        <>
          <div style={row}>
            <Button size="sm" variant="secondary" onClick={start} loading={busy || opening} disabled={dirty} icon={<PeopleIcon />}>
              {t('teamReview.start')}
            </Button>
          </div>
          <p style={hint} role="status">
            {dirty ? t('teamReview.saveFirst') : review ? `${t('teamReview.preparedChanged')} ${t('teamReview.startHint')}` : t('teamReview.startHint')}
          </p>
        </>
      )}

      {!prepare && review?.status === 'converted' && (
        <>
          <div style={row}>
            <Badge size="sm" variant="info">{t('teamReview.opening')}</Badge>
            <Button size="sm" variant="ghost" onClick={() => void request('review-open')} loading={opening} disabled={dirty}>{t('teamReview.openAgain')}</Button>
          </div>
          <p style={hint} role="status">{dirty ? t('teamReview.saveFirst') : t('teamReview.openingHint')}</p>
        </>
      )}

      {review?.status === 'open' && (
        <>
          <div style={row}>
            <Badge size="sm" variant="success">{t('teamReview.inReview')}</Badge>
            {review.artifact_url && (
              <>
                <a href={review.artifact_url} target="_blank" rel="noopener noreferrer" style={link}>{t('teamReview.openInClaude')}</a>
                <Button size="sm" variant="ghost" onClick={() => void copyLink(review.artifact_url!)}>{t('teamReview.copyLink')}</Button>
              </>
            )}
            <div style={{ flex: 1 }} />
            <Button size="sm" variant="primary" onClick={() => void request('review-pull')} loading={opening} disabled={dirty || !review.ready_for_feedback}>
              {t('teamReview.bringBack')}
            </Button>
          </div>
          <p style={hint} role="status">
            {dirty ? t('teamReview.saveFirst') : review.ready_for_feedback ? t('teamReview.inReviewHint') : t('teamReview.notReadyHint')}
          </p>
          {review.source_changed && <p style={{ ...hint, color: 'var(--color-warning)' }}>{t('teamReview.deckChanged')}</p>}
        </>
      )}

      {differences.length > 0 && (
        <MoreInfo summary={t('teamReview.differences', { count: differences.length })}>
          <ul style={{ margin: 0, paddingLeft: 'var(--space-4)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
            {differences.map((d) => <li key={d}>{serverText(d)}</li>)}
          </ul>
        </MoreInfo>
      )}
    </div>
  );
}

function PeopleIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="6" cy="5" r="2.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="11.5" cy="5.5" r="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M12 9.6c1.6.3 2.8 1.6 2.8 3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

const box: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 'var(--space-2)', paddingTop: 'var(--space-2)', borderTop: '1px dashed var(--color-border)' };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 'var(--space-2)', flexWrap: 'wrap' };
const hint: React.CSSProperties = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' };
const link: React.CSSProperties = { fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--color-accent)' };
/** Read by screen readers, not shown: names the group after its deck, so two decks' buttons are told apart. */
const srOnly: React.CSSProperties = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 };
