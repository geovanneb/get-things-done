import { useLanguage } from '@/i18n/LanguageProvider';
import { Link } from 'react-router-dom';
import { settingsPath } from '@/utils/settingsSections';

/** The way to every voice setting, Settings > Voices: from the Meetings page's Voices to learn and a person's Voice. */
export function ManageVoicesLink() {
  const { t } = useLanguage();
  return <Link to={settingsPath('voices')} className="gtd-link">{t('voicesToLearn.manageVoices')}</Link>;
}
