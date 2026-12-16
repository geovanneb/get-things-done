/**
 * The speakers above the transcript, in a DOM (happy-dom): open while a speaker can still be named, still open once
 * the last one is named (so its Remember voice stays in view), and folded for a meeting whose speakers are all named.
 * The server is a fake `fetch`; all names are fictional. Run with `npm run test:dom --workspace=ui`.
 */
import { cleanup, fakeFetch, render, settle } from '@/test/dom';
import { SpeakerNamingPanel, SpeakerNamingProvider } from './SpeakerNaming';
import type { SpeakerName, VoiceSource, Voiceprints } from '@/types';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const SHA = 'b'.repeat(64);
const transcript = ['```text', '[00:00:01 → 00:00:04] Speaker 1', '  Fictional opening words.', '[00:00:05 → 00:00:09] Speaker 2', '  Fictional reply.', '```', ''].join('\n');
const voices: Voiceprints = { enabled: true, setting: true, speakers: true, speaker_model: true, folder: '~/.gtd/voiceprints', consent_version: 1, consent_text: '{person} agreed.', min_seconds: 10, prints: [], moved: [] };
const fakeServer = () => fakeFetch({
  '/api/stakeholders?type=people': [
    { id: 'STK-0001', name: 'Avery Stone', role: 'Design lead', organization: 'Northwind' },
    { id: 'STK-0002', name: 'Blake Rivera', role: 'Finance', organization: 'Contoso' },
  ],
  '/api/voiceprints': voices,
  '/t/transcript.md': () => new Response(transcript, { status: 200, headers: { 'X-Source-SHA256': SHA } }),
});
fakeServer();

const source: VoiceSource = { kind: 'queue', meeting: 'MQ-2026-0001', file: 'recording.webm', transcript_sha256: SHA };
const panel = (names: SpeakerName[]) => (
  <SpeakerNamingProvider source={source} labels={['Speaker 1', 'Speaker 2']} names={names} rememberable={['Speaker 1', 'Speaker 2']} editable transcriptUrl="/t/transcript.md" onName={async () => {}} onChanged={() => {}}>
    <SpeakerNamingPanel nameableBelow />
  </SpeakerNamingProvider>
);
const list = () => document.querySelector<HTMLElement>('ul[aria-label="Speakers of this transcript"]');
const allNamed: SpeakerName[] = [{ label: 'Speaker 1', name: 'Avery Stone', ref: 'STK-0001' }, { label: 'Speaker 2', name: 'Blake Rivera', ref: 'STK-0002' }];

const view = await render(panel([]));
await settle();
check('open above the transcript while speakers are not named, also when the transcript can be named line by line', Boolean(list()));

await view.rerender(panel(allNamed));
await settle();
check('still open once the last speaker is named', Boolean(list()));
const text = list()?.textContent ?? '';
check('each named stakeholder offers to remember their voice, in words', text.includes("Remember Avery Stone's voice?") && text.includes("Remember Blake Rivera's voice?"), text.slice(0, 200));
await cleanup();

fakeServer();
await render(panel(allNamed));
await settle();
check('a meeting whose speakers are all named starts folded', list() === null);
await cleanup();

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll speaker panel DOM checks passed');
