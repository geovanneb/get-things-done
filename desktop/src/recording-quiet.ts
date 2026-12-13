// The question a page asks when its recording has been quiet for a while, checked before the main process says it.
// Kept apart from bridge.ts, which needs Electron, so it can be tested on its own.

/** Which question (a new id for each reminder), and its words in the user's language. */
export interface RecordingQuiet { id: string; title: string; body: string; stop: string; keep: string }

/** Short plain text for a notification and the menu: no control characters. */
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
    && [...value].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
}

/** The question, or null for none now (also for anything that does not read as one). */
export function parseRecordingQuiet(value: unknown): RecordingQuiet | null {
  if (!value || typeof value !== 'object') return null;
  const { id, title, body, stop, keep } = value as Partial<Record<keyof RecordingQuiet, unknown>>;
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) return null;
  if (!text(title, 120) || !text(body, 300) || !text(stop, 40) || !text(keep, 40)) return null;
  return { id, title, body, stop, keep };
}
