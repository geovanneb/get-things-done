import { en } from '../../../server/src/i18n/en';
import type { MessageKey } from '../../../server/src/i18n/messages';
import { currentLocale, listText, tr } from './current';
import type { SaidPart } from '@/types';

const serverMessages = new Map(Object.entries(en).filter(([key]) => key.startsWith('server.')).map(([key, text]) => [text as string, key as MessageKey]));

/** Fixed English text the server sends (model notes, run checks) in the interface language; anything else stays as sent. */
export function serverText(text: string): string;
export function serverText(text: string | null | undefined): string | null | undefined;
export function serverText(text: string | null | undefined) {
  if (!text) return text;
  const key = serverMessages.get(text);
  if (key) return (tr as unknown as (key: MessageKey) => string)(key);
  const memory = /^This computer has (\d+) GB of memory\. (.+) needs about ([\d.]+) GB while it transcribes; (.+) needs under 1 GB\.$/.exec(text);
  if (memory) return tr('server.lowMemory', { total: memory[1], heavy: memory[2], needed: memory[3], light: memory[4] });
  const billed = /^This workspace's \.claude\/settings\.json sets (.+), which would bill an API account instead of your plan\. Remove it to run from the dashboard\.$/.exec(text);
  if (billed) return tr('server.workspaceAuth', { settings: billed[1] });
  const inherited = /^The dashboard signs in to (.+) through a setting in its own environment, so a terminal window would use a different sign-in\. Choose an account in Settings → Assistant accounts, then try again\.$/.exec(text);
  if (inherited) return tr('server.inheritedSignIn', { tool: inherited[1] });
  const words = /^No words were found in more than a minute of speech\. (.+) may not know the meeting's language: choose another model or the language in Settings > Transcription, then try again\.$/.exec(text);
  if (words) return tr('server.noWordsFound', { name: words[1] });
  const duplicate = /^This file is already in the update, as (.+)$/.exec(text);
  if (duplicate) return tr('server.duplicateMaterial', { name: duplicate[1] });
  return text;
}

/** A transcription language in the interface language; the server's English name is the fallback. */
export function languageName(id: string, fallback: string): string {
  try { return new Intl.DisplayNames([currentLocale()], { type: 'language' }).of(id) ?? fallback; }
  catch { return fallback; }
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const weekdayName = (name: string) => {
  const index = WEEKDAYS.indexOf(name);
  // 2 November 2026 is a Monday.
  return index < 0 ? name : new Intl.DateTimeFormat(currentLocale(), { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 10, 2 + index)));
};
const weekdayList = (names: string) => listText(names.split(/, | and /).map(weekdayName));
const ordinals: Record<string, () => string> = {
  first: () => tr('routineEditor.first'), second: () => tr('routineEditor.second'), third: () => tr('routineEditor.third'),
  fourth: () => tr('routineEditor.fourth'), last: () => tr('routineEditor.last'),
};

/** The server describes a schedule in one fixed English grammar (`describeSchedule`); this reads that sentence back. */
export function scheduleText(text: string): string {
  const parts = /^(.+) at (\d\d:\d\d)(?:, until (\S+))?(.*)$/.exec(text);
  if (!parts) return text;
  const [, rule, time, until, rest] = parts;
  const when = scheduleRule(rule);
  if (!when) return text;
  const sentence = tr('server.scheduleAt', { when, time });
  return (until ? tr('server.scheduleUntil', { schedule: sentence, until }) : sentence) + rest;
}

function scheduleRule(rule: string): string | null {
  let match: RegExpExecArray | null;
  if (rule === 'Every day') return tr('server.everyDay');
  if (rule === 'Every weekday') return tr('routineEditor.everyWeekday');
  if ((match = /^Every (\d+) days$/.exec(rule))) return tr('server.everyDays', { n: match[1] });
  if ((match = /^Every (\d+) weeks on weekdays$/.exec(rule))) return tr('server.everyWeeksWeekdays', { n: match[1] });
  if ((match = /^Every (\d+) weeks on (.+)$/.exec(rule))) return tr('server.everyWeeksOn', { n: match[1], days: weekdayList(match[2]) });
  const month = /^Every (?:(\d+) months|month) on (.+)$/.exec(rule);
  if (month) {
    const [, n, on] = month;
    const nth = /^the (first|second|third|fourth|last) (\w+)$/.exec(on);
    const day = /^day (\d+)$/.exec(on);
    const place = on === 'the last day' ? tr('routineEditor.lastDay')
      : nth ? tr('server.monthNth', { nth: ordinals[nth[1]](), day: weekdayName(nth[2]) })
      : day ? tr('server.monthDay', { day: day[1] }) : null;
    if (!place) return null;
    return n ? tr('server.everyMonthsOn', { n, place }) : tr('server.everyMonthOn', { place });
  }
  if ((match = /^Every (.+)$/.exec(rule))) return tr('server.everyDaysOf', { days: weekdayList(match[1]) });
  return null;
}

export type { SaidPart };

/** Parts this page can word: some, and every key in its catalog. */
const knownParts = (parts: SaidPart[] | null | undefined): parts is SaidPart[] =>
  Boolean(parts?.length) && parts!.every((p) => Object.prototype.hasOwnProperty.call(en, p.key));

/**
 * A server message in the interface language from its parts; the English `fallback` when it has none (an older
 * server or record) or names a key this page does not know. `skip` leaves out parts shown another way (a quote).
 */
export function saidText(parts: SaidPart[] | null | undefined, fallback: string, skip: string[] = []): string {
  if (!knownParts(parts)) return fallback;
  const say = tr as unknown as (key: string, values?: Record<string, string | number>) => string;
  return parts.filter((p) => !skip.includes(p.key)).map((p) => say(p.key, p.values)).join(currentLocale() === 'ja' ? '' : ' ');
}

/** What an AI tool said, quoted in a run's message: never translated, shown apart from the app's own words. */
const QUOTED = ['server.run.claudeSaid', 'server.run.claudeStopped'];

/** A run's message in the interface language, and what Claude Code said, to show quoted apart (null when nothing). */
export function runText(run: { message: string; message_parts?: SaidPart[] }): { text: string; quote: string | null } {
  if (!knownParts(run.message_parts)) return { text: run.message, quote: null };
  const quoted = run.message_parts.find((p) => QUOTED.includes(p.key))?.values?.['said'];
  return { text: saidText(run.message_parts, run.message, QUOTED), quote: quoted === undefined ? null : String(quoted) };
}

/** A System cleanup plan item's title: a meeting in the trash says so in the interface language. */
export function cleanupItemTitle(item: { id: string; title: string; in_trash?: boolean; name?: string }): string {
  if (item.in_trash && item.name !== undefined) return tr('systemCleanup.inTheTrashTitle', { title: item.name || item.id });
  return item.title || item.id;
}

type MissingReason = { code: 'in_trash' | 'deleted' | 'not_in_update' | 'not_kept_recording' | 'not_kept_no_room' } | { code: 'removed_when_done'; update_id: string; at: string | null; before_kept: boolean } | { code: 'removed_for_voices'; at: string };

/** Why a meeting's file is not here, in the interface language; the server's English text when it sent no code. */
export function sourceMissingText(source: { missing: string | null; missing_reason?: MissingReason | null }): string | null {
  const r = source.missing_reason;
  if (!r) return source.missing;
  switch (r.code) {
    case 'in_trash': return tr('meetingSources.inTrash');
    case 'deleted': return tr('meetingSources.deleted');
    case 'not_in_update': return tr('meetingSources.notInUpdate');
    case 'not_kept_recording': return tr('meetingSources.notKeptRecording');
    case 'not_kept_no_room': return tr('meetingSources.notKeptNoRoom');
    case 'removed_for_voices': return tr('meetingSources.removedForVoices', { day: new Date(r.at).toLocaleDateString(currentLocale(), { month: 'short', day: 'numeric', year: 'numeric' }) });
    case 'removed_when_done': {
      if (!r.at) return tr('meetingSources.removedWhenDone', { update_id: r.update_id });
      const day = new Date(r.at).toLocaleDateString(currentLocale(), { month: 'short', day: 'numeric', year: 'numeric' });
      return r.before_kept ? tr('meetingSources.removedOnBeforeKept', { update_id: r.update_id, day }) : tr('meetingSources.removedOn', { update_id: r.update_id, day });
    }
    default: return source.missing;
  }
}
