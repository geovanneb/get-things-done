/**
 * Unit tests for server messages in the interface language. Run with `npm run test:server-text --workspace=ui`.
 * Catalogs are imported statically: loading one on demand breaks under tsx on Node 20.
 */
import assert from 'node:assert/strict';
import { en } from '../../../server/src/i18n/en';
import jaModule from '../../../server/src/i18n/ja';
import { translator } from '../../../server/src/i18n/messages';
import { setCurrentLanguage } from './current';
import { cleanupItemTitle, routineRunNotice, runText, saidText, serverText, sourceMissingText, type SaidPart } from './serverText';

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
assert.deepEqual(runText(run), { text: 'The analysis did not finish. The update is now "Ready to analyze". Run the analysis again, or run the command in Claude Code yourself to see what happens.', quote: 'API Error: 529' });
// An older record, or a key this page does not know: the message as sent, with its quote inside.
assert.deepEqual(runText({ message: english }), { text: english, quote: null });
assert.equal(saidText([{ key: 'server.run.noSuchKey' }], 'As sent.'), 'As sent.');
assert.equal(saidText([], 'As sent.'), 'As sent.');
// Damaged parts from a hand-edited state file never break the page: the message as sent.
for (const damaged of ['x', [null], [{}], [{ key: 'server.run.stopped', values: 'x' }], [{ key: 'server.digest.made', values: { update: 'CU-2026-0001' } }], [{ key: 'server.run.updateNow', values: { status: { nested: true } } }], [{ key: 'constructor' }]]) {
  assert.equal(saidText(damaged, 'As sent.'), 'As sent.', JSON.stringify(damaged));
  assert.deepEqual(runText({ message: 'As sent.', message_parts: damaged }), { text: 'As sent.', quote: null });
}
// Parts that no longer make the message (left by an earlier run, or another catalog) never stand for it.
assert.equal(saidText([{ key: 'server.digest.noneQueued' }], 'No meetings ready for a digest.'), 'No meetings ready for a digest.');
assert.deepEqual(runText({ ...run, message: 'Stopped.' }), { text: 'Stopped.', quote: null });

setCurrentLanguage(translator(ja, 'ja'), 'ja');
const said = runText(run);
assert.equal(said.text, `${ja['server.run.didNotFinishAnalyze']}${ja['server.run.updateNow'].replace('{status}', ja['updateStatus.ready'])}${ja['server.run.againAnalyze']}`, 'the app\'s own words in Japanese');
assert.equal(said.quote, 'API Error: 529', 'what Claude Code said stays as it said it');
// A plural part: the digest's own count, in the interface language.
assert.equal(saidText([{ key: 'server.digest.openNotDone', values: { update: 'CU-2026-0004', count: 2 } }], 'Digest CU-2026-0004 is not done yet, so no new one was made; 2 meetings wait in the queue.'), ja['server.digest.openNotDone'].other.replace('{update}', 'CU-2026-0004').replace('{count}', '2'));
// An update's status is named as its badge names it, not by its code.
assert.equal(saidText([{ key: 'server.run.updateNow', values: { status: 'in_review' } }], 'The update is now "in_review".'), ja['server.run.updateNow'].replace('{status}', ja['shared.readyForYourReview']));
for (const odd of ['odd', 'constructor', '__proto__', 'toString']) {
  assert.equal(saidText([{ key: 'server.run.updateNow', values: { status: odd } }], `The update is now "${odd}".`), ja['server.run.updateNow'].replace('{status}', odd), `an unknown status is said as it is: ${odd}`);
}
// A fixed error the server sent as a reason is said in the interface language; an unknown one stays as it is.
const signedOut = 'Claude Code is not signed in. Open a terminal, run claude, sign in, then try again.';
assert.equal(saidText([{ key: 'server.run.waitedNotStarted', values: { reason: signedOut } }], `It waited for another run, then did not start: ${signedOut}`), ja['server.run.waitedNotStarted'].replace('{reason}', ja['server.notLoggedIn']));
assert.equal(saidText([{ key: 'server.digest.analysisNotStarted', values: { update: 'CU-2026-0003', reason: signedOut } }], `The analysis of CU-2026-0003 could not start: ${signedOut} Start it from the digest's page.`), ja['server.digest.analysisNotStarted'].replace('{update}', 'CU-2026-0003').replace('{reason}', ja['server.notLoggedIn']));
assert.equal(saidText([{ key: 'server.run.waitedNotStarted', values: { reason: 'spawn EACCES.' } }], 'It waited for another run, then did not start: spawn EACCES.'), ja['server.run.waitedNotStarted'].replace('{reason}', 'spawn EACCES.'));
// A run that failed answers 201 too: its notice is an error.
assert.deepEqual(routineRunNotice({ status: 'error', message: 'No digest was made.', said: [{ key: 'server.digest.noneMade' }] }), { text: ja['server.digest.noneMade'], error: true });
assert.deepEqual(routineRunNotice({ status: 'ok', message: 'No meetings in the queue.' }), { text: 'No meetings in the queue.', error: false });
// A System cleanup plan item of a meeting in the trash.
assert.equal(cleanupItemTitle({ id: 'MQ-2026-0001', title: 'Weekly call (in the trash)', in_trash: true, name: 'Weekly call' }), 'Weekly call（ゴミ箱内）');
assert.equal(cleanupItemTitle({ id: 'CU-2026-0001', title: 'Old update' }), 'Old update');
// Why a meeting's file is gone, by code; the English text when the server sent none.
assert.equal(sourceMissingText({ missing: 'Deleted: it is in the trash.', missing_reason: { code: 'in_trash' } }), ja['meetingSources.inTrash']);
// Local noon on the day asserted, so the day is the same in every time zone.
const removedAt = new Date(2026, 10, 2, 12).toISOString();
assert.equal(sourceMissingText({ missing: 'x', missing_reason: { code: 'removed_when_done', update_id: 'CU-2026-0002', at: removedAt, before_kept: true } }), ja['meetingSources.removedOnBeforeKept'].replace('{day}', '2026年11月2日').replace('{update_id}', 'CU-2026-0002'));
assert.equal(sourceMissingText({ missing: 'x', missing_reason: { code: 'removed_when_done', update_id: 'CU-2026-0002', at: removedAt, before_kept: false } }), ja['meetingSources.removedOn'].replace('{day}', '2026年11月2日').replace('{update_id}', 'CU-2026-0002'));
assert.equal(sourceMissingText({ missing: 'Removed when CU-2026-0002 was done.' }), 'Removed when CU-2026-0002 was done.');
assert.equal(sourceMissingText({ missing: 'x', missing_reason: { code: 'not_kept_no_room' } }), ja['meetingSources.notKeptNoRoom']);
assert.ok(sourceMissingText({ missing: 'x', missing_reason: { code: 'removed_for_voices', at: '2026-11-02T10:00:00.000Z' } })!.includes('2026年11月2日'));
// Transcription errors the server sends as fixed text.
assert.equal(serverText('No speech was found in the recording.'), ja['server.noSpeechRecording']);
assert.equal(serverText("No words were found in more than a minute of speech. Whisper Large v3 may not know the meeting's language: choose another model or the language in Settings > Transcription, then try again."), ja['server.noWordsFound'].replace('{name}', 'Whisper Large v3'));
assert.equal(serverText('Whisper Turbo (GPU) has not passed its speed test on this computer yet: run Test speed for it in Settings > Transcription, then try again.'), ja['server.untestedGpu'].replace('{name}', 'Whisper Turbo (GPU)'));

// Team review (#578): what a converted deck shows differently, and why a deck could not be converted, in Japanese.
setCurrentLanguage(translator(ja), 'ja');
assert.equal(serverText('slide 3: a chart is shown as a placeholder box'), 'スライド 3: chart は仮の枠で表示されます');
assert.equal(serverText('slide 2: a "star5" shape is drawn as a rectangle'), 'スライド 2: 図形「star5」は四角形で表示されます');
assert.equal(serverText('and 7 more differences'), 'ほかに 7 件の違いがあります');
assert.equal(serverText('The deck could not be converted: slide 2 is missing from the file.'), '資料をチームレビュー用に変換できませんでした。詳細: slide 2 is missing from the file');
assert.equal(serverText('The deck changed since it was prepared. Prepare it for team review again.'), '準備した後で資料が変わりました。もう一度チームレビュー用に準備してください。');
assert.equal(serverText('slide 1: something new'), 'slide 1: something new', 'an unknown difference stays as sent');
setCurrentLanguage(translator(en), 'en');

console.log('serverText: all checks passed');
