import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import { Link } from 'react-router-dom';
import Button from '@/components/common/Button';
import Card from '@/components/common/Card';
import { useApi } from '@/hooks/useApi';
import { useAppState, useDataVersion } from '@/store';
import { formatDate } from '@/utils/format';
import { namingSourceKey } from '@/utils/speakerLabels';
import { ManageVoicesLink } from '@/components/settings/ManageVoicesLink';
import { readNotNow, saveNotNow, visibleVoices, voiceToLearnUrls } from '@/utils/voicesToLearn';
import { personWords } from '@/utils/voiceprints';
import type { VoiceToLearn, VoicesToLearn as VoicesToLearnView } from '@/types';
import { NamingDataProvider, NamingRow, SpeakerNamingProvider } from './SpeakerNaming';

/**
 * Voices to learn: people named in recent meetings whose voice can be learned there, one row each, with Listen and
 * Remember voice (asking for their consent first), or, for a voice remembered with too little speech, Add this meeting
 * to their voice. Each row is that meeting's own naming row, bound to its source, so the checks and the consent are
 * the meeting page's; the rows share one read of the people and the voices, and one clip plays at a time. A voice
 * learned leaves the list. Shows nothing while Recognize known voices is off or there is nothing to learn.
 */
export function VoicesToLearn({ headingLevel = 2, manageLink = false }: { headingLevel?: 2 | 3; manageLink?: boolean }) {
  const { t } = useLanguage();
  const { workspace } = useAppState();
  const workspaceKey = workspace?.path ?? 'default';
  const voices = useDataVersion('voiceprints');
  const settings = useDataVersion('transcription');
  const routines = useDataVersion('routines');
  const updates = useDataVersion('context-updates');
  const people = useDataVersion('stakeholders');
  const { data, refetch } = useApi<VoicesToLearnView>('/api/voiceprints/to-learn', [voices, settings, routines, updates, people]);
  const [notNow, setNotNow] = React.useState(() => readNotNow(workspaceKey));
  React.useEffect(() => { setNotNow(readNotNow(workspaceKey)); }, [workspaceKey]);
  const list = React.useRef<HTMLUListElement | null>(null);
  const shown = data?.enabled ? visibleVoices(data.items, notNow) : [];
  const again = data?.enabled ? data.remember_again ?? [] : [];
  // A list that cannot be read is no reason to block the page: it just does not show.
  if (!shown.length && !again.length) return null;
  const putOff = (item: VoiceToLearn) => {
    setNotNow(saveNotNow(workspaceKey, notNow, item));
    // The row and its button go: the keyboard stays in the list instead of falling back to the page.
    window.setTimeout(() => list.current?.focus(), 0);
  };
  return (
    <Card title={t('voicesToLearn.title')} description={t('voicesToLearn.description')} padding="none" headingLevel={headingLevel}
      actions={manageLink ? <ManageVoicesLink /> : undefined}>
      <NamingDataProvider>
        <ul ref={list} tabIndex={-1} className="gtd-list" aria-label={t('voicesToLearn.title')}>
          {shown.map((item) => <VoiceRow key={`${item.ref}|${namingSourceKey(item.source)}`} item={item} onChanged={refetch} onNotNow={() => putOff(item)} />)}
          {/* Voices of an earlier speaker model with no recent meeting to learn from: shown so the reset is not silent. */}
          {again.map((p) => (
            <li key={`again|${p.ref}`} className="gtd-list__row" style={{ fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)', overflowWrap: 'anywhere' }}>
              {p.ref === 'me' ? t('voicesToLearn.yourVoiceAgainLater') : t('voicesToLearn.voiceAgainLater', { name: p.name })}
            </li>
          ))}
        </ul>
      </NamingDataProvider>
    </Card>
  );
}

function VoiceRow({ item, onChanged, onNotNow }: { item: VoiceToLearn; onChanged: () => void; onNotNow: () => void }) {
  const { t } = useLanguage();
  const urls = voiceToLearnUrls(item);
  return (
    <li className="gtd-list__row gtd-stack" style={{ gap: 'var(--space-2)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
        <span style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {item.again && <>{t('voicesToLearn.earlierModel')}{' '}</>}
          {t('voicesToLearn.namedIn')}{' '}
          <Link to={`/meetings/${encodeURIComponent(item.meeting)}`} className="gtd-link">{item.title || item.meeting}</Link>
          {item.meeting_date && <> · {formatDate(item.meeting_date)}</>}
          {item.others > 0 && <> · {t('voicesToLearn.alsoIn', { count: item.others })}</>}
        </span>
        <Button size="sm" variant="ghost" aria-label={personWords(t, { me: item.ref === 'me', name: item.name }).notNowFor} onClick={onNotNow}>
          {t('voicesToLearn.notNow')}
        </Button>
      </div>
      {/* The meeting's own naming, for this one speaker: names are given there, so nothing here renames anyone. */}
      <div style={{ overflowWrap: 'anywhere' }}>
        <SpeakerNamingProvider source={item.source} transcriptUrl={urls.transcript} audioUrl={urls.audio}
          labels={[item.label]} names={[{ label: item.label, name: item.name, ref: item.ref }]} rememberable={[item.label]}
          editable onName={async () => { throw new Error(t('voicesToLearn.nameOnTheMeetingPage')); }} onChanged={onChanged}>
          <NamingRow label={item.label} layout="compact" adding={item.adding ? { seconds: item.seconds_needed } : item.again ? { seconds: null, again: true } : null} />
        </SpeakerNamingProvider>
      </div>
    </li>
  );
}
