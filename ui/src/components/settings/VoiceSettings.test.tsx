/**
 * Settings > Voices: the links into Settings, revealing a part (scroll, keyboard, top for an unknown one), the pointer
 * left in Settings > Transcription, the switch read from the voices (with Retry when that read fails), what is kept
 * and where, and the ways there from the Meetings page and a stakeholder's Voice. Rendered to static HTML, so it runs
 * in plain Node. The catalogs are imported statically: loading them by locale does not work under tsx on Node 20.
 * Run with `npm run test:voice-settings --workspace=ui`.
 */
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter, matchPath } from 'react-router-dom';
import { en } from '../../../../server/src/i18n/en';
import jaModule from '../../../../server/src/i18n/ja';
import esModule from '../../../../server/src/i18n/es-419';
import ptModule from '../../../../server/src/i18n/pt-BR';
import type { Voiceprints } from '../../types';
import {
  SETTINGS_ROUTE, SETTINGS_SECTIONS, linkedSettingsSection, opensAdvanced, revealSettingsSection, settingsPath, type RevealTarget,
} from '../../utils/settingsSections';
import { StakeholderVoiceCard } from '../stakeholders/VoiceTag';
import { ManageVoicesLink } from './ManageVoicesLink';
import { RememberedVoices } from './RememberedVoices';
import VoiceSettings, { VoicesMovedPointer, VoicesStoredInfo } from './VoiceSettings';

// tsx can hand a default export over wrapped once more in `default`.
const unwrap = (m: unknown) => ((m as { default?: unknown }).default ?? m) as Record<string, unknown>;
const [ja, es, pt] = [jaModule, esModule, ptModule].map(unwrap);

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const render = (node: React.ReactNode) => renderToStaticMarkup(<StaticRouter location="/settings/voices">{node}</StaticRouter>);
const noop = () => {};

// ---- The way in -----------------------------------------------------------------------------------------------------
check('Voices is a part of Settings, after Transcription and its Tell speakers apart',
  SETTINGS_SECTIONS.indexOf('voices') === SETTINGS_SECTIONS.indexOf('speakers') + 1 && SETTINGS_SECTIONS.indexOf('speakers') === SETTINGS_SECTIONS.indexOf('transcription') + 1, SETTINGS_SECTIONS.join(','));
check('its deep link is /settings/voices', settingsPath('voices') === '/settings/voices');
check('one route serves Settings and each part, so a link inside Settings keeps the page',
  ['/settings', '/settings/voices', '/settings/speakers'].every((p) => matchPath({ path: `/${SETTINGS_ROUTE}` }, p)) && !matchPath({ path: `/${SETTINGS_ROUTE}` }, '/settings/voices/x'));
check('/settings/voices opens the Voices part', linkedSettingsSection('voices', '') === 'voices');
check('the older #hash links keep working', linkedSettingsSection(undefined, '#transcription') === 'transcription');
check('a mistyped part is ignored, the hash still counts', linkedSettingsSection('voicez', '') === '' && linkedSettingsSection('voicez', '#updates') === 'updates');
check('Voices is not under Advanced; the workspace checks are', !opensAdvanced('voices') && opensAdvanced('workspace-checks') && opensAdvanced('advanced'));

// ---- Revealing a part -----------------------------------------------------------------------------------------------
function fakePage(ids: string[]) {
  const log: string[] = [];
  const doc = {
    getElementById: (id: string): RevealTarget | null => ids.includes(id) ? {
      scrollIntoView: (o?: ScrollIntoViewOptions) => { log.push(`scroll ${id} ${o?.block}`); },
      focus: (o?: FocusOptions) => { log.push(`focus ${id} ${o?.preventScroll ? 'still' : 'moving'}`); },
    } : null,
  };
  return { doc, log, toTop: () => { log.push('top'); } };
}
const page = fakePage(['voices', 'speakers']);
revealSettingsSection(page.doc, 'voices', page.toTop);
check('a linked part is scrolled to the top of the view', page.log[0] === 'scroll voices start', page.log.join(' | '));
check('the keyboard moves to the part (the next Tab goes into it), without jumping again', page.log[1] === 'focus voices still', page.log.join(' | '));
const unknown = fakePage(['voices']);
check('an unknown part opens Settings at the top', revealSettingsSection(unknown.doc, 'devices', unknown.toTop) === null && unknown.log.join() === 'top', unknown.log.join());
const none = fakePage(['voices']);
revealSettingsSection(none.doc, '', none.toTop);
check('Settings without a part starts at the top too', none.log.join() === 'top', none.log.join());

// ---- The pointer in Settings > Transcription ------------------------------------------------------------------------
const pointer = render(<VoicesMovedPointer />);
check('Transcription says the voices moved, in plain words', pointer.includes('Recognize known voices and the remembered voices are now in'), pointer);
check('the pointer links to Settings > Voices', pointer.includes('href="/settings/voices"') && pointer.includes('>Settings &gt; Voices</a>'), pointer);
// No browser here: where the parts are placed is read from the source.
const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const transcription = source('./TranscriptionSettings.tsx');
check('Settings > Transcription shows the pointer instead of the voices', transcription.includes('<VoicesMovedPointer />') && !transcription.includes('<RememberedVoices'));
check('Tell speakers apart is a focusable link target', transcription.includes('<div id="speakers" tabIndex={-1}'));
const settings = source('../../views/SettingsView.tsx');
check('Settings has a focusable Voices part under the id the link opens', /<div id="voices" tabIndex=\{-1\}>\s*<Card title=\{t\('voices'\)\}>\s*<VoiceSettings \/>/.test(settings));
check('Voices does not read the transcription models a second time', !source('./VoiceSettings.tsx').includes('/api/transcription') && !source('./RememberedVoices.tsx').includes("useApi<Transcription"));
check('the Meetings page card offers Manage voices', source('../../views/MeetingsView.tsx').includes('<VoicesToLearn manageLink />'));

// ---- The switch and the voices --------------------------------------------------------------------------------------
const voices = (extra: Partial<Voiceprints> = {}): Voiceprints => ({
  enabled: false, setting: false, speakers: true, speaker_model: true, folder: '/fictional/voices', consent_version: 1, consent_text: '', min_seconds: 30,
  prints: [], moved: [], ...extra,
});
const isOn = (html: string) => /<input id="recognize-voices"[^>]*checked=""/.test(html);
const off = render(<RememberedVoices data={voices()} error={null} refetch={noop} />);
check('the switch shows the setting itself: off', off.includes('id="recognize-voices"') && !isOn(off), off);
const on = render(<RememberedVoices data={voices({ setting: true, enabled: true })} error={null} refetch={noop} />);
check('the switch shows the setting itself: on', isOn(on), on);
const noSpeakers = render(<RememberedVoices data={voices({ speakers: false })} error={null} refetch={noop} />);
check('without Tell speakers apart it says so and links right to it', noSpeakers.includes('First turn on Tell speakers apart') && noSpeakers.includes('href="/settings/speakers"'), noSpeakers);
const noModel = render(<RememberedVoices data={voices({ speaker_model: false, speakers: false })} error={null} refetch={noop} />);
check('without the speaker model that comes first', noModel.includes('First download the speaker model') && !noModel.includes('First turn on'), noModel);
const failed = render(<RememberedVoices data={null} error="Fictional failure" refetch={noop} />);
check('a failed read says so, with Retry beside the switch', failed.includes('The voices could not be read.') && failed.includes('Fictional failure') && failed.includes(`>${en.retry}<`), failed);

// ---- What is kept and where -----------------------------------------------------------------------------------------
const stored = render(<VoicesStoredInfo folder="/fictional/voices" />);
const fold = stored.indexOf('<details');
check('it says what is kept and that it stays on this computer', stored.includes('What is kept, and where') && stored.includes('not the recording') && stored.includes('stays on this computer'), stored);
check('the backup caveat is there and stays in view, outside the folded details', stored.includes('Time Machine') && fold > 0 && stored.indexOf('Time Machine') < fold, stored);
check('the folder this computer really uses is shown, folded away', stored.indexOf('/fictional/voices') > fold && !stored.includes('~/.gtd'), stored);
const usual = render(<VoicesStoredInfo folder={null} />);
check('until it is read, the usual folder is shown as the usual one', usual.includes('usually kept in') && usual.includes('~/.gtd/voiceprints'), usual);
check('the part has a heading for screen readers', /<section aria-labelledby="voices-stored"/.test(stored) && /<h3 id="voices-stored"/.test(stored), stored);
const whole = render(<VoiceSettings />);
check('while the voices load, what is kept and where is already there', whole.includes('What is kept, and where') && whole.includes('Loading'), whole);

// ---- The ways there -------------------------------------------------------------------------------------------------
const manage = render(<ManageVoicesLink />);
check('Manage voices links to Settings > Voices', manage.includes('href="/settings/voices"') && manage.includes('>Manage voices<'), manage);
const card = render(<StakeholderVoiceCard id="STK-0002" name="Kim Park" headingLevel={2} />);
check('a stakeholder\'s Voice offers Manage voices in every state (here: still loading)', card.includes('href="/settings/voices"') && card.includes('>Manage voices<'), card);

// ---- Every language has the words -----------------------------------------------------------------------------------
const keys = ['voices', 'voiceSettings.intro', 'voiceSettings.storedTitle', 'voiceSettings.stored', 'voiceSettings.backups', 'voiceSettings.whichFolder',
  'voiceSettings.folder', 'voiceSettings.folderDefault', 'voiceSettings.movedHere', 'voiceSettings.movedLink', 'voicesToLearn.manageVoices',
  'rememberedVoices.openTranscription', 'rememberedVoices.needsSpeakerModel', 'rememberedVoices.needsSpeakers', 'rememberedVoices.couldNotBeRead',
  'speakerNaming.inSettingsVoices', 'server.voicesOffModel', 'server.voicesOffSpeakers', 'server.voicesOffSwitch'] as const;
for (const [name, catalog] of Object.entries({ en: en as Record<string, unknown>, ja, es, pt })) {
  const missing = keys.filter((k) => typeof catalog[k] !== 'string' || !(catalog[k] as string).trim());
  check(`${name} has every Voices string`, missing.length === 0, missing.join(','));
  const movedLink = String(catalog['voiceSettings.movedLink']);
  const pointing = ['voiceTag.recognizeKnownVoicesIsOff', 'server.voicesOffSwitch', 'server.voicesOffSpeakers', 'server.voicesOffModel'];
  const stale = pointing.filter((k) => !String(catalog[k]).includes(movedLink));
  check(`${name}: messages about the switch point to Settings > Voices`, stale.length === 0, stale.join(','));
  check(`${name}: the consent dialog sends your own voice to Settings > Voices`, String(catalog['speakerNaming.inSettingsVoices']).includes(movedLink.split(' > ')[1]!));
}

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nAll Voices settings checks passed');
