import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Button from '@/components/common/Button';
import { isDesktopApp } from '@/utils/desktop';
import { quietMinutes, setQuietMinutes } from '@/utils/quietReminder';
import { notificationsWanted, runNoticesOn, setRunNoticesOn } from '@/utils/runNotices';
import RecordingQuietSettings from './RecordingQuietSettings';
import RunNoticeSettings from './RunNoticeSettings';

const note: React.CSSProperties = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', maxWidth: 560 };

/**
 * Settings > Notifications: the run notice and the quiet-recording question, and in a browser one way to allow
 * notifications, shown while either of them wants them.
 */
export default function NotificationSettings() {
  const { t } = useLanguage();
  const [runOn, setRunOn] = React.useState(runNoticesOn);
  const [minutes, setMinutes] = React.useState(quietMinutes);
  const browser = !isDesktopApp() && typeof Notification !== 'undefined';
  const [permission, setPermission] = React.useState<NotificationPermission | null>(browser ? Notification.permission : null);
  const wanted = browser && notificationsWanted(runOn, minutes);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
      <RunNoticeSettings on={runOn} onChange={(value) => { setRunNoticesOn(value); setRunOn(value); }} />
      <RecordingQuietSettings minutes={minutes} onChange={(value) => { setQuietMinutes(value); setMinutes(value); }} />
      {wanted && permission === 'default' && (
        <span>
          <Button size="sm" variant="secondary" onClick={() => void Notification.requestPermission().then(setPermission)}>{t('allowNotifications')}</Button>
        </span>
      )}
      {wanted && permission === 'denied' && <p role="status" style={note}>{t('notificationsBlocked')}</p>}
    </div>
  );
}
