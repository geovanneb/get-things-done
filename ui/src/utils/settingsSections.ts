/**
 * The parts of Settings another page can link to. `/settings/<part>` (or the older `/settings#<part>`) opens Settings
 * scrolled to that part; a part under Advanced opens Advanced first. Each part is an element with that id on the
 * Settings page, in this order.
 */
export const SETTINGS_SECTIONS = [
  'assistant-accounts',
  'transcription',
  'voices',
  'updates',
  'advanced',
  'workspace-checks',
] as const;

export type SettingsSection = typeof SETTINGS_SECTIONS[number];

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
 * An unknown path part is ignored, so a mistyped link still opens Settings at the top.
 */
export function linkedSettingsSection(pathSection: string | undefined, hash: string): string {
  if (pathSection && isSection(pathSection)) return pathSection;
  return hash.replace(/^#/, '');
}

export function opensAdvanced(section: string): boolean {
  return isSection(section) && UNDER_ADVANCED.includes(section);
}
