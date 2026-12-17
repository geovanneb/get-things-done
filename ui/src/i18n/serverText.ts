import { en } from '../../../server/src/i18n/en';
import { translator, type MessageKey } from '../../../server/src/i18n/messages';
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
  const untested = /^(.+) has not passed its speed test on this computer yet: run Test speed for it in Settings > Transcription, then try again\.$/.exec(text);
  if (untested) return tr('server.untestedGpu', { name: untested[1] });
  const deck = /^The deck could not be (?:converted|read): (.+)\.$/.exec(text);
  if (deck) return tr('server.deckProblem', { detail: deck[1] });
  // Team review: what a converted deck shows differently, slide by slide.
  const slide = /^slide (\d+): (.+)$/.exec(text);
  if (slide) {
    const [, n, what] = slide;
    if (what === 'a numbered list is shown with bullets') return tr('server.slide.numbered', { slide: n });
    if (what === 'vertical text is shown horizontally') return tr('server.slide.vertical', { slide: n });
    if (what === 'a gradient fill is shown as its first colour') return tr('server.slide.gradient', { slide: n });
    if (what === "a picture's crop is not applied") return tr('server.slide.crop', { slide: n });
    if (what === 'shapes grouped more than 32 levels deep are left out') return tr('server.slide.deep', { slide: n });
    const shape = /^a "(.*)" shape is drawn as a rectangle$/.exec(what!);
    if (shape) return tr('server.slide.shape', { slide: n, shape: shape[1] });
    const picture = /^a picture in (\S+) format is shown as an empty box \(convert it to PNG to keep it\)$/.exec(what!);
    if (picture) return tr('server.slide.picture', { slide: n, format: picture[1] });
    const placeholder = /^a (chart|SmartArt|object) is shown as a placeholder box$/.exec(what!);
    if (placeholder) return tr('server.slide.placeholder', { slide: n, kind: placeholder[1] });
    const crowded = /^(\d+) items; the editor may not show more than 24 in one slide$/.exec(what!);
    if (crowded) return tr('server.slide.crowded', { slide: n, count: crowded[1] });
  }
  const more = /^and (\d+) more differences$/.exec(text);
  if (more) return tr('server.slide.more', { count: more[1] });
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

/** One part as stored: an own key of the catalog, and values that are only strings or numbers (a count for a plural). */
function validPart(p: unknown): p is SaidPart {
  if (!p || typeof p !== 'object') return false;
  const { key, values } = p as { key?: unknown; values?: unknown };
  if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(en, key)) return false;
  if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values))) return false;
  const v = (values ?? {}) as Record<string, unknown>;
  if (!Object.values(v).every((x) => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))) return false;
  return typeof (en as Record<string, unknown>)[key] === 'string' || (typeof v['count'] === 'number' && Number.isFinite(v['count']));
}

const inEnglish = translator(en) as unknown as (key: string, values?: Record<string, string | number>) => string;

/**
 * Parts this page can word, and only while they still make the English message that was sent: parts left by an
 * earlier run, a damaged state file or another catalog never stand for a message they did not make.
 */
function usableParts(parts: unknown, message: string): parts is SaidPart[] {
  if (!Array.isArray(parts) || parts.length === 0 || !parts.every(validPart)) return false;
  return parts.map((p) => inEnglish(p.key, p.values)).join(' ') === message;
}

/** An update's status in words (as its badge, where that is a name and not an instruction), for "The update is now …"; an unknown one as sent. */
const STATUS_LABEL = new Map<string, MessageKey>([
  ['ready', 'updateStatus.ready'], ['analyzing', 'shared.analyzing'], ['in_review', 'shared.readyForYourReview'],
  ['approved', 'updateStatus.approved'], ['applying', 'shared.applying'], ['done', 'done'],
]);

/** Parts whose `reason` is an error the server sent as it is: a fixed one this page knows is said in its language. */
const REASON_PARTS = new Set(['server.run.waitedNotStarted', 'server.digest.analysisNotStarted']);

function wordPart(p: SaidPart): string {
  const say = tr as unknown as (key: string, values?: Record<string, string | number>) => string;
  const status = p.key === 'server.run.updateNow' ? p.values?.['status'] : undefined;
  const label = typeof status === 'string' ? STATUS_LABEL.get(status) : undefined;
  if (label) return say(p.key, { ...p.values, status: say(label) });
  const reason = REASON_PARTS.has(p.key) ? p.values?.['reason'] : undefined;
  if (typeof reason === 'string') return say(p.key, { ...p.values, reason: serverText(reason) });
  return say(p.key, p.values);
}

/**
 * A server message in the interface language from its parts; the English `fallback` when it has none (an older
 * server or record), or parts that are damaged or no longer make it. `skip` leaves out parts shown another way.
 */
export function saidText(parts: unknown, fallback: string, skip: string[] = []): string {
  if (!usableParts(parts, fallback)) return fallback;
  return parts.filter((p) => !skip.includes(p.key)).map(wordPart).join(currentLocale() === 'ja' ? '' : ' ');
}

/** What an AI tool said, quoted in a run's message: never translated, shown apart from the app's own words. */
const QUOTED = ['server.run.claudeSaid', 'server.run.claudeStopped'];

/** A run's message in the interface language, and what Claude Code said, to show quoted apart (null when nothing). */
export function runText(run: { message: string; message_parts?: unknown }): { text: string; quote: string | null } {
  if (!usableParts(run.message_parts, run.message)) return { text: run.message, quote: null };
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

/** What a "run now" answered, for its notice: a run that failed still answers 201, and is shown as an error. */
export function routineRunNotice(run: { status: 'ok' | 'error'; message: string; said?: unknown }): { text: string; error: boolean } {
  return { text: saidText(run.said, run.message), error: run.status === 'error' };
}
