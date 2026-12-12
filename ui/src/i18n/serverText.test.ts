/**
 * Unit tests for server messages in the interface language. Run with `npm run test:server-text --workspace=ui`.
 * Catalogs are imported statically: loading one on demand breaks under tsx on Node 20.
 */
import assert from 'node:assert/strict';
import { en } from '../../../server/src/i18n/en';
import jaModule from '../../../server/src/i18n/ja';
import { translator } from '../../../server/src/i18n/messages';
import { setCurrentLanguage } from './current';
import { cleanupItemTitle, runText, saidText, serverText, sourceMissingText, type SaidPart } from './serverText';

// Loaded from CommonJS under tsx: the catalog may sit one `default` deeper.
const ja = ((jaModule as unknown as { default?: typeof jaModule }).default ?? jaModule) as typeof jaModule;

const english = 'The analysis did not finish. Claude Code said: "API Error: 529". The update is now "ready". Run the analysis again, or run the command in Claude Code yourself to see what happens.';
const run: { message: string; message_parts: SaidPart[] } = {
  message: english,
  message_parts: [
    { key: 'server.run.didNotFinishAnalyze' }, { key: 'server.run.claudeSaid', values: { said: 'API Error: 529' } },
    { key: 'server.run.updateNow', values: { status: 'ready' } }, { key: 'server.run.againAnalyze' },
  ],
};

setCurrentLanguage(translator(en), 'en');
// English: the app's words without the quote, and the quote apart, never mixed into them.
assert.deepEqual(runText(run), { text: 'The analysis did not finish. The update is now "ready". Run the analysis again, or run the command in Claude Code yourself to see what happens.', quote: 'API Error: 529' });
// An older record, or a key this page does not know: the message as sent, with its quote inside.
assert.deepEqual(runText({ message: english }), { text: english, quote: null });
assert.equal(saidText([{ key: 'server.run.noSuchKey' }], 'As sent.'), 'As sent.');
assert.equal(saidText([], 'As sent.'), 'As sent.');

setCurrentLanguage(translator(ja, 'ja'), 'ja');
const said = runText(run);
assert.equal(said.text, `${ja['server.run.didNotFinishAnalyze']}${ja['server.run.updateNow'].replace('{status}', 'ready')}${ja['server.run.againAnalyze']}`, 'the app\'s own words in Japanese');
assert.equal(said.quote, 'API Error: 529', 'what Claude Code said stays as it said it');
// A plural part: the digest's own count, in the interface language.
assert.equal(saidText([{ key: 'server.digest.openNotDone', values: { update: 'CU-2026-0004', count: 2 } }], 'x'), ja['server.digest.openNotDone'].other.replace('{update}', 'CU-2026-0004').replace('{count}', '2'));
// A System cleanup plan item of a meeting in the trash.
assert.equal(cleanupItemTitle({ id: 'MQ-2026-0001', title: 'Weekly call (in the trash)', in_trash: true, name: 'Weekly call' }), 'Weekly call（ゴミ箱内）');
assert.equal(cleanupItemTitle({ id: 'CU-2026-0001', title: 'Old update' }), 'Old update');
// Why a meeting's file is gone, by code; the English text when the server sent none.
assert.equal(sourceMissingText({ missing: 'Deleted: it is in the trash.', missing_reason: { code: 'in_trash' } }), ja['meetingSources.inTrash']);
assert.ok(sourceMissingText({ missing: 'x', missing_reason: { code: 'removed_when_done', update_id: 'CU-2026-0002', at: '2026-11-02T10:00:00.000Z', before_kept: true } })!.startsWith('2026年11月2日'));
assert.equal(sourceMissingText({ missing: 'Removed when CU-2026-0002 was done.' }), 'Removed when CU-2026-0002 was done.');
assert.equal(sourceMissingText({ missing: 'x', missing_reason: { code: 'not_kept_no_room' } }), ja['meetingSources.notKeptNoRoom']);
assert.ok(sourceMissingText({ missing: 'x', missing_reason: { code: 'removed_for_voices', at: '2026-11-02T10:00:00.000Z' } })!.includes('2026年11月2日'));
// Transcription errors the server sends as fixed text.
assert.equal(serverText('No speech was found in the recording.'), ja['server.noSpeechRecording']);
assert.equal(serverText("No words were found in more than a minute of speech. Whisper Large v3 may not know the meeting's language: choose another model or the language in Settings > Transcription, then try again."), ja['server.noWordsFound'].replace('{name}', 'Whisper Large v3'));

console.log('serverText: all checks passed');
