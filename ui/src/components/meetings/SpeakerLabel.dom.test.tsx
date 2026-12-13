/**
 * Naming a speaker from the transcript, in a DOM (happy-dom): clicking a speaker label opens the popover for that
 * speaker, from that line, and Escape gives focus back to it. The server is a fake `fetch`; all names are fictional.
 * Run with `npm run test:dom --workspace=ui`.
 */
import { allByRole, byLabel, cleanup, click, dialogTitle, fakeFetch, press, render, settle } from '@/test/dom';
import { SpeakerLabel, SpeakerNamingProvider } from './SpeakerNaming';
import type { VoiceSource, Voiceprints } from '@/types';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const SHA = 'a'.repeat(64);
const transcript = ['```text', '[00:00:01 → 00:00:04] Speaker 1', '  Fictional opening words.', '[00:00:05 → 00:00:09] Speaker 2', '  Fictional reply.', '```', ''].join('\n');
const realFetch = globalThis.fetch;
const voices: Voiceprints = { enabled: false, setting: false, speakers: false, speaker_model: false, folder: '~/.gtd/voiceprints', consent_version: 1, consent_text: '', min_seconds: 10, prints: [], moved: [] };
fakeFetch({
  '/api/stakeholders?type=people': [],
  '/api/voiceprints': voices,
  // The server says which transcript it served: this is the source's, so its labels can be named.
  '/t/transcript.md': () => new Response(transcript, { status: 200, headers: { 'X-Source-SHA256': SHA } }),
});

const source: VoiceSource = { kind: 'queue', meeting: 'MQ-2026-0001', file: 'recording.webm', transcript_sha256: SHA };
await render(
  <SpeakerNamingProvider source={source} names={[]} editable transcriptUrl="/t/transcript.md" onName={async () => {}} onChanged={() => {}}>
    <p data-line="1"><SpeakerLabel label="Speaker 1" /> Fictional opening words.</p>
    <p data-line="2"><SpeakerLabel label="Speaker 2" /> Fictional reply.</p>
    <p data-line="3"><SpeakerLabel label="Speaker 2" /> More fictional words.</p>
  </SpeakerNamingProvider>,
);
await settle();

const labelsOf = (label: string) => Array.from(document.querySelectorAll<HTMLElement>(`[aria-label="${label}, not named yet — name this speaker"]`));
const second = labelsOf('Speaker 2');
check('once the transcript is verified, each Speaker 2 line has a label button', second.length === 2, String(second.length));
check('nothing is open yet', allByRole('dialog').length === 0 && second.every((b) => b.getAttribute('aria-expanded') === 'false'));

await click(second[1]);
const dialogs = allByRole('dialog');
check('clicking a label opens one popover', dialogs.length === 1);
check('the popover is for that speaker', dialogs[0] ? dialogTitle(dialogs[0]) === 'Who is Speaker 2?' : false, dialogs[0] ? String(dialogTitle(dialogs[0])) : '');
const picker = dialogs[0] ? byLabel('Who is Speaker 2', dialogs[0]) : null;
check('it holds the picker for that speaker: an enabled select', picker instanceof HTMLSelectElement && !picker.disabled, String(picker?.outerHTML).slice(0, 120));
check('only the line it was opened from is expanded', second[1]!.getAttribute('aria-expanded') === 'true' && second[0]!.getAttribute('aria-expanded') === 'false');
check('focus is in the popover', Boolean(dialogs[0]?.contains(document.activeElement)));

await press('Escape');
check('Escape closes it', allByRole('dialog').length === 0);
check('focus goes back to the label it was opened from', document.activeElement === second[1]);

await click(labelsOf('Speaker 1')[0]);
check('another speaker opens its own popover', allByRole('dialog').length === 1 && dialogTitle(allByRole('dialog')[0]!) === 'Who is Speaker 1?');
await cleanup();
check('cleanup puts the real fetch back', globalThis.fetch === realFetch && window.fetch === realFetch);

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll speaker label DOM checks passed');
