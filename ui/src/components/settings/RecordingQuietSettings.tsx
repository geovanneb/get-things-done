import { useLanguage } from '@/i18n/LanguageProvider';
import MoreInfo from '@/components/common/MoreInfo';
import { isDesktopApp } from '@/utils/desktop';
import { QUIET_CHOICES } from '@/utils/quietReminder';

/**
 * Settings: ask whether the meeting has ended when a recording has been quiet for a while (Off, or after some minutes).
 * The Notifications card keeps the choice, like the run notices next to it.
 */
export default function RecordingQuietSettings({ minutes, onChange }: { minutes: number; onChange: (minutes: number) => void }) {
  const { t } = useLanguage();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--text-sm)' }}>
        <span>{t('recordingQuiet.settingLabel')}</span>
        <select value={minutes} onChange={(e) => onChange(Number(e.target.value))} className="gtd-control gtd-control--sm" style={{ maxWidth: 240 }}>
          {QUIET_CHOICES.map((m) => <option key={m} value={m}>{m === 0 ? t('recordingQuiet.off') : t('recordingQuiet.after', { minutes: m })}</option>)}
        </select>
      </label>
      <MoreInfo summary={t('recordingQuiet.more')}>
        <p>{t('recordingQuiet.explain')} {isDesktopApp() ? t('recordingQuiet.keptInApp') : t('recordingQuiet.keptInBrowser')}</p>
      </MoreInfo>
    </div>
  );
}
