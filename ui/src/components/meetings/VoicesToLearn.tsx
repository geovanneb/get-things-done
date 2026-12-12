import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import { Link } from 'react-router-dom';
import Button from '@/components/common/Button';
import Card from '@/components/common/Card';
import { useApi } from '@/hooks/useApi';
import { useDataVersion } from '@/store';
import { formatDate } from '@/utils/format';
import { namingSourceKey } from '@/utils/speakerLabels';
import { dismissKey, groupVoicesToLearn, readDismissed, saveDismissed, voiceToLearnUrls, type VoiceToLearnGroup } from '@/utils/voicesToLearn';
import type { VoicesToLearn as VoicesToLearnView } from '@/types';
import { NamingRow, SpeakerNamingProvider } from './SpeakerNaming';

/**
 * Voices to learn: people named in recent meetings whose voice is not remembered yet, one row each, with Listen and
 * Remember voice (asking for their consent first). Each row is that meeting's own naming row, bound to its source, so
 * the checks and the consent are the meeting page's. A remembered voice leaves the list. Shows nothing while
 * Recognize known voices is off or there is nothing to learn.
 */
export function VoicesToLearn({ headingLevel = 2 }: { headingLevel?: 2 | 3 }) {
  const { t } = useLanguage();
  const voices = useDataVersion('voiceprints');
  const settings = useDataVersion('transcription');
  const routines = useDataVersion('routines');
  const updates = useDataVersion('context-updates');
  const people = useDataVersion('stakeholders');
  const { data, refetch } = useApi<VoicesToLearnView>('/api/voiceprints/to-learn', [voices, settings, routines, updates, people]);
  const [dismissed, setDismissed] = React.useState<Set<string>>(readDismissed);
  const groups = data?.enabled ? groupVoicesToLearn(data.items, dismissed) : [];
  // A list that cannot be read is no reason to block the page: it just does not show.
  if (!groups.length) return null;
  const notNow = (g: VoiceToLearnGroup) => {
    const next = new Set(dismissed).add(dismissKey(g.item));
    saveDismissed(next);
    setDismissed(next);
  };
  return (
    <Card title={t('voicesToLearn.title')} description={t('voicesToLearn.description')} padding="none" headingLevel={headingLevel}>
      <ul className="gtd-list" aria-label={t('voicesToLearn.title')}>
        {groups.map((g) => <VoiceRow key={`${g.ref}|${namingSourceKey(g.item.source)}`} group={g} onChanged={refetch} onNotNow={() => notNow(g)} />)}
      </ul>
    </Card>
  );
}

function VoiceRow({ group: g, onChanged, onNotNow }: { group: VoiceToLearnGroup; onChanged: () => void; onNotNow: () => void }) {
  const { t } = useLanguage();
  const { item } = g;
  const urls = voiceToLearnUrls(item);
  return (
    <li className="gtd-list__row gtd-stack" style={{ gap: 'var(--space-2)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--space-2)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
        <span style={{ flex: '1 1 220px', minWidth: 0 }}>
          {t('voicesToLearn.namedIn')}{' '}
          <Link to={`/meetings/${encodeURIComponent(item.meeting)}`} className="gtd-link">{item.title || item.meeting}</Link>
          {item.meeting_date && <> · {formatDate(item.meeting_date)}</>}
          {g.others > 0 && <> · {t('voicesToLearn.alsoIn', { count: g.others })}</>}
        </span>
        <Button size="sm" variant="ghost" aria-label={t('voicesToLearn.notNowFor', { name: item.ref === 'me' ? t('updateDetail.you2') : g.name })} onClick={onNotNow}>
          {t('voicesToLearn.notNow')}
        </Button>
      </div>
      {/* The meeting's own naming, for this one speaker: names are given there, so nothing here renames anyone. */}
      <SpeakerNamingProvider source={item.source} transcriptUrl={urls.transcript} audioUrl={urls.audio}
        labels={[item.label]} names={[{ label: item.label, name: g.name, ref: item.ref }]} rememberable={[item.label]}
        editable onName={async () => { throw new Error(t('voicesToLearn.nameOnTheMeetingPage')); }} onChanged={onChanged}>
        <NamingRow label={item.label} layout="compact" />
      </SpeakerNamingProvider>
    </li>
  );
}
