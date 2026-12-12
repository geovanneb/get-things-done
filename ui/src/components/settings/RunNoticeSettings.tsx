import { rich } from '@/i18n/rich';
import { useLanguage } from '@/i18n/LanguageProvider';
import Toggle from '@/components/common/Toggle';
import MoreInfo from '@/components/common/MoreInfo';
import { isDesktopApp } from '@/utils/desktop';

/**
 * Settings: be told when an analysis or apply started from the dashboard finishes while you are elsewhere (#246).
 * The Notifications card keeps whether it is on, and asks the browser for notifications once for all of its settings.
 */
export default function RunNoticeSettings({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  const { t } = useLanguage();
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
      <Toggle id="run-notices" checked={on} label={t('runNoticeLabel')} onChange={onChange} />
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <label htmlFor="run-notices" style={{ fontSize: 'var(--text-sm)', cursor: 'pointer' }}>{t('runNoticeLabel')}</label>
        <MoreInfo summary={t('runNoticeMore')}>
          <p>{rich(t, 'runNoticeSettings.forRunsStartedFromThe', { value: isDesktopApp() ? t('runNoticeSettings.keptInApp') : t('runNoticeSettings.keptInBrowser') })}</p>
        </MoreInfo>
      </span>
    </div>
  );
}
