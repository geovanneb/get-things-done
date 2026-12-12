import { useLanguage } from '@/i18n/LanguageProvider';
import { rich } from '@/i18n/rich';
import React from 'react';
import { Link } from 'react-router-dom';
import MoreInfo from '@/components/common/MoreInfo';
import { VoicesToLearn } from '@/components/meetings/VoicesToLearn';
import { useApi } from '@/hooks/useApi';
import { useDataVersion } from '@/store';
import { settingsPath } from '@/utils/settingsSections';
import type { Voiceprints } from '@/types';
import { RememberedVoices } from './RememberedVoices';

const textStyle: React.CSSProperties = { margin: 0, maxWidth: 560, fontSize: 'var(--text-sm)', color: 'var(--color-text-secondary)' };

/**
 * Settings > Voices (/settings/voices): everything about remembered voices in one place. Voices to learn first, when
 * there is someone to learn; then Recognize known voices with the voices remembered on this computer; then what is
 * kept and where, in plain words, with the folder one click away.
 */
export default function VoiceSettings() {
  const { t } = useLanguage();
  // One read of the voices for the switch, the list and the folder: the switch, Tell speakers apart and the speaker
  // model come with it, so Settings loads the transcription models only once (for Transcription). Read again when the
  // transcription settings change. A failed read leaves the explanation in view, with Retry beside the switch.
  const version = useDataVersion('voiceprints');
  const settingsVersion = useDataVersion('transcription');
  const { data, error, refetch } = useApi<Voiceprints>('/api/voiceprints', [version, settingsVersion]);
  return (
    <div className="gtd-stack">
      <p style={textStyle}>{t('voiceSettings.intro')}</p>
      {/* Shows nothing while the switch is off or nobody is waiting, so the switch then leads. */}
      <VoicesToLearn headingLevel={3} />
      <RememberedVoices data={data} error={error} refetch={refetch} />
      <VoicesStoredInfo folder={data?.folder ?? null} />
    </div>
  );
}

/** What is kept and where: the privacy facts stay in view, the folder itself is one click away. */
export function VoicesStoredInfo({ folder }: { folder: string | null }) {
  const { t } = useLanguage();
  return (
    <section aria-labelledby="voices-stored" className="gtd-stack" style={{ gap: 'var(--space-2)' }}>
      <h3 id="voices-stored" style={{ margin: 0, fontSize: 'var(--text-sm)', fontWeight: 600 }}>{t('voiceSettings.storedTitle')}</h3>
      <p style={textStyle}>{t('voiceSettings.stored')}</p>
      <p style={textStyle}>{t('voiceSettings.backups')}</p>
      <MoreInfo summary={t('voiceSettings.whichFolder')}>
        {/* The place this computer really uses; until it is read, the usual one, said as such. */}
        <p>{folder
          ? rich(t, 'voiceSettings.folder', { code: <code style={{ overflowWrap: 'anywhere' }}>{folder}</code> })
          : rich(t, 'voiceSettings.folderDefault', { code: <code style={{ overflowWrap: 'anywhere' }}>~/.gtd/voiceprints</code> })}</p>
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
