import { useLanguage } from '@/i18n/LanguageProvider';
import React from 'react';
import Button from '@/components/common/Button';
import MoreInfo from '@/components/common/MoreInfo';
import { isDesktopApp } from '@/utils/desktop';
import { QUIET_CHOICES, quietMinutes, setQuietMinutes } from '@/utils/quietReminder';
import { runNoticesOn } from '@/utils/runNotices';

const note: React.CSSProperties = { margin: 0, fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', maxWidth: 560 };

/**
 * Settings: ask whether the meeting has ended when a recording has been quiet for a while (Off, or after some minutes).
 * Kept in this browser or the desktop app, like the run notices next to it.
 */
export default function RecordingQuietSettings() {
  const { t } = useLanguage();
  const [minutes, setMinutes] = React.useState(quietMinutes);
  const browser = !isDesktopApp() && typeof Notification !== 'undefined';
  const [permission, setPermission] = React.useState<NotificationPermission | null>(browser ? Notification.permission : null);
  // The run notice above already offers to allow notifications while it is on: one button is enough.
  const offerPermission = minutes > 0 && browser && !runNoticesOn();
  const change = (value: number) => { setQuietMinutes(value); setMinutes(value); };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--text-sm)' }}>
        <span>{t('recordingQuiet.settingLabel')}</span>
        <select value={minutes} onChange={(e) => change(Number(e.target.value))} className="gtd-control gtd-control--sm" style={{ maxWidth: 240 }}>
          {QUIET_CHOICES.map((m) => <option key={m} value={m}>{m === 0 ? t('recordingQuiet.off') : t('recordingQuiet.after', { minutes: m })}</option>)}
        </select>
      </label>
      <MoreInfo summary={t('recordingQuiet.more')}>
        <p>{t('recordingQuiet.explain', { kept: isDesktopApp() ? t('runNoticeSettings.keptInApp') : t('runNoticeSettings.keptInBrowser') })}</p>
      </MoreInfo>
      {offerPermission && permission === 'default' && (
        <span>
          <Button size="sm" variant="secondary" onClick={() => void Notification.requestPermission().then(setPermission)}>{t('allowNotifications')}</Button>
        </span>
      )}
      {offerPermission && permission === 'denied' && <p role="status" style={note}>{t('notificationsBlocked')}</p>}
    </div>
  );
}
