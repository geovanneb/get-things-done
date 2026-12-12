import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Button from '@/components/common/Button';
import MoreInfo from '@/components/common/MoreInfo';
import Notice from '@/components/common/Notice';
import Toggle from '@/components/common/Toggle';
import { apiPut } from '@/utils/api';
import { useApi } from '@/hooks/useApi';
import { asksToKeepForVoices, VOICE_RECORDING_DAYS } from '@/utils/voiceprints';
import type { SystemCleanup, TranscriptionSettings } from '@/types';

const hintStyle: React.CSSProperties = { margin: 0, maxWidth: 560, fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)' };

type Choice = Pick<TranscriptionSettings, 'keep_recordings' | 'recognize_voices' | 'keep_recordings_for_voices'>;

/**
 * With Recognize known voices on: whether each recording is kept for a while after it leaves the queue, so voices
 * can be remembered after review (docs/voiceprints.md). Not answered yet, it is one clear question (here, and once on
 * the Meetings page); answered, a switch. Kept for good (Keep recordings), there is nothing to choose.
 */
export function KeepForVoices({ settings, onChanged, variant = 'settings' }: { settings: Choice | null | undefined; onChanged: () => void; variant?: 'settings' | 'meetings' }) {
  const { t } = useLanguage();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // Naming after review needs the meeting's transcript kept: said beside the choice while that is not on.
  const { data: cleanup } = useApi<SystemCleanup>('/api/routines/system-cleanup', []);
  const textKept = cleanup ? cleanup.settings.meetings?.keep_text === true : true;
  if (!settings || !settings.recognize_voices || settings.keep_recordings || settings.keep_recordings_for_voices === undefined) return null;
  const choose = async (days: number) => {
    setSaving(true);
    setError(null);
    try { await apiPut('/api/transcription/settings', { keep_recordings_for_voices: days }); onChanged(); } catch (err) { setError((err as Error).message); } finally { setSaving(false); }
  };
  const failed = error && <Notice tone="critical" title={t('meetings.yourChoiceWasNotSaved')}>{error}</Notice>;
  const more = (
    <MoreInfo summary={t('keepForVoices.more')}>
      <p>{t('keepForVoices.whereKept')}</p>
      <p>{t('keepForVoices.removedWhen')}</p>
    </MoreInfo>
  );
  if (asksToKeepForVoices(settings)) {
    return (
      <Notice tone="info" title={t('keepForVoices.question', { count: VOICE_RECORDING_DAYS })}
        action={<span style={{ display: 'inline-flex', gap: 'var(--space-2)' }}>
          <Button size="sm" variant="primary" loading={saving} onClick={() => void choose(VOICE_RECORDING_DAYS)}>{t('keepForVoices.yes', { count: VOICE_RECORDING_DAYS })}</Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void choose(0)}>{t('keepForVoices.no')}</Button>
        </span>}>
        <span>{t('keepForVoices.stayOnThisComputer', { count: VOICE_RECORDING_DAYS })}</span>
        {!textKept && <span> {t('keepForVoices.needsMeetingText')}</span>}
        {variant === 'meetings' && <span> {t('keepForVoices.changeInSettings')}</span>}
        {more}
        {failed}
      </Notice>
    );
  }
  if (variant === 'meetings') return null;
  const days = settings.keep_recordings_for_voices ?? 0;
  return (
    <div className="gtd-stack" style={{ gap: 'var(--space-1)', fontSize: 'var(--text-sm)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
        <Toggle id="keep-for-voices" label={t('keepForVoices.label', { count: days || VOICE_RECORDING_DAYS })} checked={days > 0} disabled={saving}
          onChange={(on) => void choose(on ? VOICE_RECORDING_DAYS : 0)} />
        <label htmlFor="keep-for-voices" style={{ fontWeight: 600 }}>{t('keepForVoices.label', { count: days || VOICE_RECORDING_DAYS })}</label>
      </div>
      <p style={hintStyle}>{days > 0 ? t('keepForVoices.onShort', { count: days }) : t('keepForVoices.offShort')}</p>
      {days > 0 && !textKept && <p role="note" style={hintStyle}>{t('keepForVoices.needsMeetingText')}</p>}
      {more}
      {failed}
    </div>
  );
}
