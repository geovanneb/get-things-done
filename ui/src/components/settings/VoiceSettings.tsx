import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import React from 'react';
import { Link } from 'react-router-dom';
import MoreInfo from '@/components/common/MoreInfo';
import Notice from '@/components/common/Notice';
import { VoicesToLearn } from '@/components/meetings/VoicesToLearn';
import { useApi } from '@/hooks/useApi';
import { useDataVersion } from '@/store';
import { apiPut } from '@/utils/api';
import { settingsPath } from '@/utils/settingsSections';
import type { Transcription } from '@/types';
import { RememberedVoices } from './RememberedVoices';

const textStyle: React.CSSProperties = { margin: 0, maxWidth: 560, fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)' };

/**
 * Settings > Voices (/settings/voices): everything about remembered voices in one place. Voices to learn first, when
 * there is someone to learn; then Recognize known voices with the voices remembered on this computer; then what is
 * kept and where, in plain words, with the folder one click away.
 */
export default function VoiceSettings() {
  const { t } = useLanguage();
  // The switch is a transcription setting: it needs the speaker model and Tell speakers apart, set there.
  const version = useDataVersion('transcription');
  const { data, error, refetch } = useApi<Transcription>('/api/transcription', [version]);
  const [saving, setSaving] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);

  if (error) return <p role="alert" style={{ ...textStyle, color: 'var(--color-critical)' }}>{error}</p>;
  if (!data) return null;

  const save = async (recognize: boolean) => {
    setSaving(true);
    setNotice(null);
    try { await apiPut('/api/transcription/settings', { recognize_voices: recognize }); refetch(); } catch (err) { setNotice((err as Error).message); } finally { setSaving(false); }
  };

  return (
    <div className="gtd-stack">
      <p style={textStyle}>{t('voiceSettings.intro')}</p>
      {/* Shows nothing while the switch is off or nobody is waiting, so the switch then leads. */}
      <VoicesToLearn headingLevel={3} />
      <RememberedVoices on={data.settings.recognize_voices === true} speakersOn={data.settings.speakers} saving={saving} onToggle={(on) => void save(on)} />
      {notice && <Notice tone="critical" title={t('speakerNaming.thatDidNotWork')}>{notice}</Notice>}
      <VoicesStoredInfo />
    </div>
  );
}

/** What is kept and where: the privacy facts stay in view, the folder itself is one click away. */
export function VoicesStoredInfo() {
  const { t } = useLanguage();
  return (
    <section aria-labelledby="voices-stored" className="gtd-stack" style={{ gap: 'var(--space-2)' }}>
      <h3 id="voices-stored" style={{ margin: 0, fontSize: 'var(--text-sm)', fontWeight: 600 }}>{t('voiceSettings.storedTitle')}</h3>
      <p style={textStyle}>{t('voiceSettings.stored')}</p>
      <p style={textStyle}>{t('voiceSettings.backups')}</p>
      <MoreInfo summary={t('voiceSettings.whichFolder')}>
        <p>{rich(t, 'voiceSettings.folder', { code: <code style={{ overflowWrap: 'anywhere' }}>~/.gtd/voiceprints</code> })}</p>
      </MoreInfo>
    </section>
  );
}

/** Left in Settings > Transcription, where the voice settings used to be. */
export function VoicesMovedPointer() {
  const { t } = useLanguage();
  return (
    <p role="note" style={textStyle}>
      {rich(t, 'voiceSettings.movedHere', { link: <Link to={settingsPath('voices')} className="gtd-link">{t('voiceSettings.movedLink')}</Link> })}
    </p>
  );
}
