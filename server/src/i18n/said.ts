import { en } from './en';
import { translator, type MessageKey } from './messages';

/**
 * A message the server words from the catalog: its parts by key and values, so the dashboard can say it in the
 * interface language. The English text (`message` fields) stays what it was, made from the same parts, for older pages
 * and logs. Text that is not the app's own (what an AI tool said) never goes into a part's wording: it is a value.
 */
export interface SaidPart {
  key: MessageKey;
  values?: Record<string, string | number>;
}

const english = translator(en) as unknown as (key: MessageKey, values?: Record<string, string | number>) => string;

/** One part. */
export const part = (key: MessageKey, values?: Record<string, string | number>): SaidPart => (values ? { key, values } : { key });

/** The parts in English, one sentence after another. */
export function inEnglish(parts: SaidPart[]): string {
  return parts.map((p) => english(p.key, p.values)).join(' ');
}

/** The English message and its parts, for a result that carries both. */
export function said(...parts: (SaidPart | null | false | undefined)[]): { message: string; said: SaidPart[] } {
  const kept = parts.filter((p): p is SaidPart => Boolean(p));
  return { message: inEnglish(kept), said: kept };
}
