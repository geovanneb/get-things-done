/**
 * Settings > Voices: the deep link into it, the pointer left in Settings > Transcription, the plain-words "what is kept
 * and where", and the Meetings page's way there. Rendered to static HTML, so it runs in plain Node. The catalogs are
 * imported statically: loading them by locale does not work under tsx on Node 20.
 * Run with `npm run test:voice-settings --workspace=ui`.
 */
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { en } from '../../../../server/src/i18n/en';
import jaModule from '../../../../server/src/i18n/ja';
import esModule from '../../../../server/src/i18n/es-419';
import ptModule from '../../../../server/src/i18n/pt-BR';
import { SETTINGS_SECTIONS, linkedSettingsSection, opensAdvanced, settingsPath } from '../../utils/settingsSections';
import { VoicesToLearnManageLink } from '../meetings/VoicesToLearn';
import { VoicesMovedPointer, VoicesStoredInfo } from './VoiceSettings';

// tsx can hand a default export over wrapped once more in `default`.
const unwrap = (m: unknown) => ((m as { default?: unknown }).default ?? m) as Record<string, unknown>;
const [ja, es, pt] = [jaModule, esModule, ptModule].map(unwrap);

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}
const render = (node: React.ReactNode) => renderToStaticMarkup(<StaticRouter location="/settings">{node}</StaticRouter>);

// ---- The way in -----------------------------------------------------------------------------------------------------
check('Voices is a part of Settings, right after Transcription',
  SETTINGS_SECTIONS.indexOf('voices') === SETTINGS_SECTIONS.indexOf('transcription') + 1, SETTINGS_SECTIONS.join(','));
check('its deep link is /settings/voices', settingsPath('voices') === '/settings/voices');
check('/settings/voices opens the Voices part', linkedSettingsSection('voices', '') === 'voices');
check('the older #hash links keep working', linkedSettingsSection(undefined, '#transcription') === 'transcription');
check('a mistyped part is ignored, the hash still counts', linkedSettingsSection('voicez', '') === '' && linkedSettingsSection('voicez', '#updates') === 'updates');
check('Voices is not under Advanced; the workspace checks are', !opensAdvanced('voices') && opensAdvanced('workspace-checks') && opensAdvanced('advanced'));

// ---- The pointer in Settings > Transcription ------------------------------------------------------------------------
const pointer = render(<VoicesMovedPointer />);
check('Transcription says the voices moved, in plain words', pointer.includes('Recognize known voices and the remembered voices are now in'), pointer);
check('the pointer links to Settings > Voices', pointer.includes('href="/settings/voices"') && pointer.includes('>Settings &gt; Voices</a>'), pointer);

// Where they are placed: the Transcription card shows the pointer and no longer the voices; Settings has the Voices
// part, with the id the deep link scrolls to, and a route for /settings/<part>.
const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const transcription = source('./TranscriptionSettings.tsx');
check('Settings > Transcription shows the pointer instead of the voices', transcription.includes('<VoicesMovedPointer />') && !transcription.includes('<RememberedVoices'));
const settings = source('../../views/SettingsView.tsx');
check('Settings has a Voices part under the id the link opens', /<div id="voices">\s*<Card title=\{t\('voices'\)\}>\s*<VoiceSettings \/>/.test(settings));
check('the app routes /settings/<part> to Settings', source('../../App.tsx').includes('<Route path="settings/:section" element={<SettingsView />} />'));

// ---- What is kept and where -----------------------------------------------------------------------------------------
const stored = render(<VoicesStoredInfo />);
check('it says what is kept and that it stays on this computer', stored.includes('What is kept, and where') && stored.includes('not the recording') && stored.includes('stays on this computer'), stored);
check('the backup caveat stays in view, outside the folded details', stored.indexOf('Time Machine') < stored.indexOf('<details'), stored);
check('the folder path is folded away', stored.indexOf('~/.gtd/voiceprints') > stored.indexOf('<details'), stored);
check('the part has a heading for screen readers', /<section aria-labelledby="voices-stored"/.test(stored) && /<h3 id="voices-stored"/.test(stored), stored);

// ---- The Meetings page's way there ----------------------------------------------------------------------------------
const manage = render(<VoicesToLearnManageLink />);
check('the Voices to learn card links to Manage voices', manage.includes('href="/settings/voices"') && manage.includes('>Manage voices<'), manage);

// ---- Every language has the words ------------------------------------------------------------------------------------
const keys = ['voices', 'voiceSettings.intro', 'voiceSettings.storedTitle', 'voiceSettings.stored', 'voiceSettings.backups', 'voiceSettings.whichFolder',
  'voiceSettings.folder', 'voiceSettings.movedHere', 'voiceSettings.movedLink', 'voicesToLearn.manageVoices', 'rememberedVoices.openTranscription'] as const;
for (const [name, catalog] of Object.entries({ en, ja, es, pt })) {
  const missing = keys.filter((k) => typeof (catalog as Record<string, unknown>)[k] !== 'string' || !(catalog as Record<string, string>)[k].trim());
  check(`${name} has every Voices string`, missing.length === 0, missing.join(','));
  const tag = String((catalog as Record<string, unknown>)['voiceTag.recognizeKnownVoicesIsOff']);
  check(`${name}: a stakeholder's Voice section points to Settings > Voices`, tag.includes(String((catalog as Record<string, unknown>)['voiceSettings.movedLink'])), tag);
}

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nAll Voices settings checks passed');
