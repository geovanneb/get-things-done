/**
 * The parts of Settings another page can link to. `/settings/<part>` (or the older `/settings#<part>`) opens Settings
 * at that part and moves the keyboard there; a part under Advanced opens Advanced first. Each part is an element with
 * that id on the Settings page (focusable from code: `tabIndex={-1}`), in this order. Any other part opens Settings at
 * the top.
 */
export const SETTINGS_SECTIONS = [
  'assistant-accounts',
  'transcription',
  // Tell speakers apart and its model, inside Transcription: what Recognize known voices needs first.
  'speakers',
  'voices',
  'updates',
  'advanced',
  'workspace-checks',
] as const;

export type SettingsSection = typeof SETTINGS_SECTIONS[number];

/** One route for Settings and its parts, so following a link inside Settings keeps the page instead of loading it again. */
export const SETTINGS_ROUTE = 'settings/:section?';

/** Parts that live inside the closed Advanced settings. */
const UNDER_ADVANCED: readonly SettingsSection[] = ['advanced', 'workspace-checks'];

export function settingsPath(section: SettingsSection): string {
  return `/settings/${section}`;
}

function isSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * The part a link into Settings names: the path's part when it is a known one, otherwise the hash (`#transcription`).
 * An unknown part gives '', which opens Settings at the top.
 */
export function linkedSettingsSection(pathSection: string | undefined, hash: string): string {
  if (pathSection && isSection(pathSection)) return pathSection;
  return hash.replace(/^#/, '');
}

export function opensAdvanced(section: string): boolean {
  return isSection(section) && UNDER_ADVANCED.includes(section);
}

/** The little of the DOM revealing a part needs, so it can be checked without a browser. */
export interface RevealTarget {
  scrollIntoView(options?: ScrollIntoViewOptions): void;
  focus(options?: FocusOptions): void;
}
export interface RevealDocument {
  getElementById(id: string): RevealTarget | null;
}

/**
 * Shows the linked part: scrolled to the top of the view, with the keyboard there, so the next Tab goes into it rather
 * than back to the link that was followed. No part, or one that is not on the page: `toTop` (the page's start).
 */
export function revealSettingsSection(doc: RevealDocument, section: string, toTop: () => void): RevealTarget | null {
  const target = section ? doc.getElementById(section) : null;
  if (!target) {
    toTop();
    return null;
  }
  target.scrollIntoView({ block: 'start' });
  target.focus({ preventScroll: true });
  return target;
}
