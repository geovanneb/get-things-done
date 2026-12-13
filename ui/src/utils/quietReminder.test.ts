/**
 * Unit tests for the quiet reminder of a running recording. Run with `npm run test:quiet-reminder --workspace=ui`.
 */
import {
  declineNotifications, DEFAULT_QUIET_MINUTES, NOTIFICATIONS_DECLINED_KEY, notificationsDeclined, offerNotifications, QUIET_MINUTES_KEY, QuietTracker, quietMinutes, quietNoticeTag, remindersDue, setQuietMinutes, SPEECH_LEVEL,
} from './quietReminder';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};

const MIN = 60_000;
const SPEECH = 0.08;
const HUM = 0.006;

/** A recording with a fake clock: readings every 200 ms, as the page takes them. */
function recording(minutes = 5) {
  let now = 1_000_000;
  const tracker = new QuietTracker(now);
  const play = (level: number | ((i: number) => number), ms: number) => {
    for (let i = 0; i < ms / 200; i++) { now += 200; tracker.hear(typeof level === 'number' ? level : level(i), now); }
  };
  return {
    tracker,
    play,
    /** Quiet (hum) for `ms`, then the question at that moment. */
    quiet: (ms: number, level = HUM) => { play(level, ms); return tracker.check(now, minutes); },
    ask: (m = minutes) => tracker.check(now, m),
    keep: () => tracker.keep(now),
  };
}

// ---- The setting ----
check('default is 5 minutes', quietMinutes() === DEFAULT_QUIET_MINUTES && DEFAULT_QUIET_MINUTES === 5);
setQuietMinutes(10);
check('a choice is kept', quietMinutes() === 10 && store.get(QUIET_MINUTES_KEY) === '10');
setQuietMinutes(0);
check('Off is kept as 0', quietMinutes() === 0);
setQuietMinutes(7);
check('a value that is not a choice is not kept', quietMinutes() === 0);
store.set(QUIET_MINUTES_KEY, 'junk');
check('a damaged value reads as the default', quietMinutes() === DEFAULT_QUIET_MINUTES);
store.delete(QUIET_MINUTES_KEY);

// ---- When reminders are due ----
check('3 minutes: at 3, 15, 30, then every 30', JSON.stringify(remindersDue(3, 95 * MIN)) === '[3,15,30,60,90]');
check('15 minutes: at 15 and 30, never twice at 15', JSON.stringify(remindersDue(15, 31 * MIN)) === '[15,30]');
check('nothing before the first', remindersDue(5, 4.9 * MIN).length === 0);
check('Off: never', remindersDue(0, 600 * MIN).length === 0);

// ---- Prompting ----
{
  const r = recording();
  check('quiet from the start: nothing before 5 minutes', r.quiet(4.9 * MIN) === null);
  const p = r.quiet(0.2 * MIN);
  check('asked at 5 minutes of quiet', p?.minutes === 5 && p.reminder === 1, JSON.stringify(p));
}
{
  const r = recording();
  r.quiet(4 * MIN);
  r.play(SPEECH, 3000);
  check('speech resets the timer', r.quiet(4.5 * MIN) === null);
  check('and it asks 5 minutes after the speech', r.quiet(0.6 * MIN)?.minutes === 5);
}
{
  const r = recording();
  r.quiet(5.1 * MIN);
  r.play(SPEECH, 3000);
  check('speech takes a question away', r.ask() === null);
}
{
  const r = recording();
  check('hum below the speech level does not count', r.quiet(5.1 * MIN, SPEECH_LEVEL * 0.6)?.minutes === 5);
}
{
  const r = recording();
  // A steady fan above the fixed level: it counts at first, then the noise floor catches up with it.
  r.quiet(1 * MIN, 0.03);
  check('steady sound above the level stops counting once the floor rises', r.quiet(4.5 * MIN, 0.03)?.minutes === 5);
}
{
  // A key press every second: one loud reading in five.
  const typing = recording();
  typing.play((i) => (i % 5 === 0 ? 0.2 : HUM), 5.1 * MIN);
  check('typing (short loud moments) does not count as speech', typing.ask()?.minutes === 5);
  const cough = recording();
  cough.quiet(4 * MIN);
  cough.play(0.3, 600);
  check('a short bump does not count as speech', cough.quiet(1.1 * MIN)?.minutes === 5);
}
{
  const r = recording();
  r.quiet(5.1 * MIN);
  r.keep();
  check('Keep recording: no question while it stays quiet', r.quiet(60 * MIN) === null);
  r.play(SPEECH, 3000);
  check('speech after Keep: nothing asked at once', r.ask() === null);
  const again = r.quiet(5.1 * MIN);
  check('quiet again after that speech: asked again at 5 minutes', again?.minutes === 5 && again.reminder === 1);
}
{
  const r = recording();
  const first = r.quiet(5.1 * MIN);
  const same = r.quiet(5 * MIN);
  check('the same reminder keeps its id', first?.id === same?.id);
  const second = r.quiet(5 * MIN);
  check('a reminder at 15 minutes', second?.minutes === 15 && second.reminder === 2 && second.id !== first?.id);
  const third = r.quiet(15 * MIN);
  check('and at 30 minutes', third?.minutes === 30 && third.reminder === 3);
  const fourth = r.quiet(30 * MIN);
  check('then every 30 minutes, never stopping the recording', fourth?.minutes === 60 && fourth.reminder === 4);
}
{
  const r = recording(0);
  check('Off never asks', r.quiet(600 * MIN) === null);
  check('turned on during the recording: asks then, saying how long it has been quiet', r.ask(5)?.minutes === 600);
  check('turned off while asking: the question goes', r.ask(0) === null);
}
{
  const r = recording();
  r.quiet(5.1 * MIN);
  r.tracker.stop();
  check('stopping clears it', r.ask() === null && r.quiet(30 * MIN) === null);
}
{
  // A timer held up in the background: one late reading never counts as a second of speech.
  let now = 0;
  const tracker = new QuietTracker(now);
  for (let i = 0; i < 6 * 60; i++) { now += 1000; tracker.hear(i % 30 === 0 ? 0.2 : HUM, now); }
  check('readings a second apart: an odd loud one is not speech', tracker.check(now, 5)?.minutes === 5);
  tracker.hear(0.2, now += 1000);
  tracker.hear(0.2, now += 1000);
  tracker.hear(0.2, now += 1000);
  check('readings a second apart: sustained sound is speech', tracker.check(now, 5) === null);
}

{
  // A noisy microphone (steady 0.03) while the other side of a call talks (2 s of speech at 0.08, 1 s of silence).
  let now = 0;
  const tracker = new QuietTracker(now);
  const call = (ms: number, remote: (i: number) => number) => {
    for (let i = 0; i < ms / 200; i++) { now += 200; tracker.hear([0.03, remote(i)], now); }
  };
  call(10 * MIN, (i) => (i % 15 < 10 ? 0.08 : 0));
  check('a noisy microphone does not hide the other side of a call', tracker.check(now, 5) === null);
  call(5.1 * MIN, () => 0);
  check('and once the other side stops, it asks', tracker.check(now, 5)?.minutes === 5);
}
{
  const r = recording();
  r.quiet(11 * MIN);
  const five = r.ask(5);
  const ten = r.ask(10);
  check('the setting changed from 5 to 10 while asking: a new question that says 10 minutes',
    five?.minutes === 5 && ten?.minutes === 10 && five.id !== ten.id, JSON.stringify([five, ten]));
  check('a late answer to the 5-minute question is not taken', r.tracker.asks(five!.id, 1_000_000 + 11 * MIN, 10) === false);
}
{
  const r = recording();
  const asked = r.quiet(5.1 * MIN)!;
  check('the question still asked is answered', r.tracker.asks(asked.id, 1_000_000 + 5.1 * MIN, 5));
  r.play(SPEECH, 3000);
  check('after speech resumed, a late Stop or Keep to that question is not taken', !r.tracker.asks(asked.id, 1_000_000 + 5.2 * MIN, 5));
}
check('each recording has its own notification tag', quietNoticeTag('MQ-1') !== quietNoticeTag('MQ-2') && quietNoticeTag('MQ-1') === quietNoticeTag('MQ-1'));

{
  const base = { desktop: false, permission: 'default' as NotificationPermission, quietMinutes: 5, declined: false };
  check('the first recording in a browser not asked yet: offer to allow notifications', offerNotifications(base));
  check('not in the desktop app, which has its own', !offerNotifications({ ...base, desktop: true }));
  check('not once the browser was asked (allowed or blocked), nor without notifications',
    !offerNotifications({ ...base, permission: 'granted' }) && !offerNotifications({ ...base, permission: 'denied' }) && !offerNotifications({ ...base, permission: null }));
  check('not while the quiet question is off', !offerNotifications({ ...base, quietMinutes: 0 }));
  check('not after Not now', !offerNotifications({ ...base, declined: true }));
  check('Not now is remembered in this browser', !notificationsDeclined() && (declineNotifications(), notificationsDeclined()) && store.get(NOTIFICATIONS_DECLINED_KEY) === '1');
  const saved = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  declineNotifications();
  check('without storage: nothing breaks, and it reads as not declined', notificationsDeclined() === false);
  (globalThis as { localStorage?: unknown }).localStorage = saved;
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll quiet reminder checks passed');
