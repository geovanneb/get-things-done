/**
 * Which source a speaker label in a transcript belongs to, and whether clicking it names that speaker there.
 * Run with `npm run test:speaker-labels --workspace=ui`.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compactRowGate, consentStillAllowed, heldNaming, labelTarget, namingLabels, namingSourceKey, queueNaming, readTranscript } from './speakerLabels';
import { consentWording, speakerEvidence } from './voiceprints';
import { transcriptParts, transcriptTurns } from './transcriptReading';
import { placeBy } from '../components/common/Popover';
import { translator } from '../../../server/src/i18n/messages';
import { en } from '../../../server/src/i18n/en';
import * as jaModule from '../../../server/src/i18n/ja';
import * as esModule from '../../../server/src/i18n/es-419';
import * as ptModule from '../../../server/src/i18n/pt-BR';
// Static imports, not loadCatalog: its dynamic import fails under tsx on Node 20. A catalog's default export can
// arrive wrapped once more by the CommonJS interop, so it is unwrapped the way loadCatalog does.
type Catalog = typeof en;
const unwrap = (m: unknown): Catalog => {
  let c = m as { default?: unknown };
  while (c && typeof c.default === 'object' && c.default !== null) c = c.default as { default?: unknown };
  return c as Catalog;
};
const catalogs: Record<Locale, Catalog> = { en, ja: unwrap(jaModule), 'es-419': unwrap(esModule), 'pt-BR': unwrap(ptModule) };
import type { Locale } from '../../../server/src/i18n/locale';
import type { OriginalSpeakers, QueuedMeeting, VersionSpeakers } from '@/types';

const files = (f: unknown[]) => f as QueuedMeeting['files'];
const meeting = (f: unknown[], inDigest = false) => ({ id: 'MQ-2026-0001', in_digest: inDigest, files: files(f) }) as QueuedMeeting;
const sha = (c: string) => c.repeat(64);

// ---- One key per source: every part a write is bound to ---------------------------------------------------------
const a = namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('a') });
const b = namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'b.wav', transcript_sha256: sha('a') });
assert.notEqual(a, b, 'two recordings sharing one transcript (same hash, same "Speaker 1") are two sources');
assert.notEqual(
  namingSourceKey({ kind: 'queue', meeting: 'MQ-1', file: 'a.wav', transcript_sha256: sha('a') }),
  namingSourceKey({ kind: 'queue', meeting: 'MQ-1', file: 'a.wav', transcript_sha256: sha('b') }),
  'a queue transcript made again at the same file is a new source',
);
assert.notEqual(
  namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', transcript_sha256: sha('a') }),
  namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v2', transcript_sha256: sha('a') }),
  'a version is its own source',
);
assert.equal(a, namingSourceKey({ kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('a') }), 'the same source, the same key');

// ---- Whether a label names, or is only read ---------------------------------------------------------------------
const writable = { labels: ['Speaker 1', 'Speaker 3'], editable: true, verified: true };
assert.equal(labelTarget('Speaker 3', writable), 'name', 'a label of the source names that speaker');
assert.equal(labelTarget('Speaker 2', writable), 'read', 'a label the source does not list is only read');
assert.equal(labelTarget('Kim Park', writable), 'read', 'a name an imported file gave a speaker is only read');
assert.equal(labelTarget('Speaker 3', { ...writable, editable: false }), 'read', 'read-only source (in a digest, deleted): plain text');
assert.equal(labelTarget('Speaker 3', { ...writable, verified: false }), 'read', 'a text that is not the source\'s transcript names nothing');
assert.equal(labelTarget('Speaker 3', null), 'read', 'no source (a live draft, notes, an old layout): plain text');
assert.equal(labelTarget(undefined, writable), 'read', 'a line without a speaker');

// ---- The labels to name --------------------------------------------------------------------------------------------
assert.deepEqual(namingLabels(['Speaker 1'], ['Speaker 1', 'Speaker 2'], false), ['Speaker 1'], 'the server\'s list wins');
assert.deepEqual(namingLabels(undefined, ['Speaker 2', 'Speaker 1', 'Speaker 2'], true), ['Speaker 2', 'Speaker 1'], 'else the verified text\'s, once each');
assert.deepEqual(namingLabels(undefined, ['Speaker 1'], false), [], 'an unverified text gives none');

// ---- A queued meeting --------------------------------------------------------------------------------------------
const done = { name: 'a.wav', recording: { status: 'done', transcript: 'a.transcript.md', transcript_sha256: sha('b'), speaker_names: { transcript_sha256: sha('b'), names: [] } } };
const live = { name: 'b.wav', recording: { status: 'running', draft: { transcript: 'b.live.md', transcript_sha256: sha('c') } } };
const q = queueNaming(meeting([done, live, { name: 'notes.txt' }]), 'a.wav');
assert.deepEqual(q?.source, { kind: 'queue', meeting: 'MQ-2026-0001', file: 'a.wav', transcript_sha256: sha('b') }, 'the recording and the hash of its final transcript');
assert.equal(q?.editable, true);
assert.equal(queueNaming(meeting([done], true), 'a.wav')?.editable, false, 'in a digest: only read');
assert.equal(queueNaming(meeting([done, live]), 'b.wav'), null, 'a live draft: only read');
assert.equal(queueNaming(meeting([done, { name: 'notes.txt' }]), 'notes.txt'), null, 'notes: only read');

// ---- A reviewed meeting ------------------------------------------------------------------------------------------
const label = (l: string) => ({ label: l, seconds: 10, can_remember: true });
const version = { recording: 'a.wav', transcript: 't.md', transcript_sha256: sha('d'), labels: [label('Speaker 1')], names: [], suggestions: [], model_sha256: null, audio_kept: true } as VersionSpeakers;
const original = { recording: 'a.wav', file: 'a.wav', audio: null, transcript: 't.md', transcript_sha256: sha('e'), labels: [label('Speaker 2')], names: [], audio_kept: false, timings: false, shown: true } as OriginalSpeakers;
assert.deepEqual(heldNaming({ meeting: 'M-1', deleted: false, version: { id: 'v2', speakers: version }, original: null }),
  { kind: 'version', source: { kind: 'folder', meeting: 'M-1', version: 'v2', transcript_sha256: sha('d') }, editable: true, labels: ['Speaker 1'] }, 'a version: version and hash');
assert.deepEqual(heldNaming({ meeting: 'M-1', deleted: false, version: null, original }),
  { kind: 'original', source: { kind: 'folder', meeting: 'M-1', version: 'v1', recording: 'a.wav', transcript_sha256: sha('e') }, editable: true, labels: ['Speaker 2'] }, 'the original: v1, the recording as queued and the hash');
assert.equal(heldNaming({ meeting: 'M-1', deleted: true, version: null, original })?.editable, false, 'a deleted meeting: only read');
assert.equal(heldNaming({ meeting: 'M-1', deleted: false, version: null, original: null }), null, 'no folder (an older layout): only read');

// ---- A consent stays for the person shown, while their voice may still be remembered ------------------------------
const kim = { label: 'Speaker 1', named: { label: 'Speaker 1', name: 'Kim Park', ref: 'STK-0001' } };
assert.equal(consentStillAllowed(kim, [{ ...kim, canRemember: true }]), true, 'still the same person, still allowed');
assert.equal(consentStillAllowed(kim, [{ ...kim, canRemember: false }]), false, 'a refresh put the meeting in a digest (or recognition is off): no request');
assert.equal(consentStillAllowed(kim, [{ label: 'Speaker 1', named: { label: 'Speaker 1', name: 'Lee', ref: 'STK-0002' }, canRemember: true }]), false, 'the speaker was named someone else meanwhile');
assert.equal(consentStillAllowed(kim, [{ label: 'Speaker 1', named: undefined, canRemember: false }]), false, 'the name was cleared');
assert.equal(consentStillAllowed(kim, []), false, 'the speaker is gone (another transcript)');

// ---- Where the popover goes: never past an edge ------------------------------------------------------------------
const view = { width: 1280, height: 600 };
assert.deepEqual(placeBy({ top: 100, bottom: 120, left: 40 }, { width: 400, height: 300 }, view), { top: 126, left: 40, maxHeight: 466 }, 'under the label when it fits');
assert.deepEqual(placeBy({ top: 500, bottom: 520, left: 40 }, { width: 400, height: 300 }, view), { top: 194, left: 40, maxHeight: 486 }, 'above it when only that fits');
const squeezed = placeBy({ top: 300, bottom: 320, left: 40 }, { width: 400, height: 400 }, view);
assert.ok(squeezed.top >= 8 && squeezed.top + Math.min(400, squeezed.maxHeight) <= 592, `neither fits: inside the window, its body scrolls (${JSON.stringify(squeezed)})`);
assert.equal(placeBy({ top: 100, bottom: 120, left: 1200 }, { width: 400, height: 100 }, view).left, 872, 'kept off the right edge');

// ---- The text a source is checked against: bytes before decoding ------------------------------------------------
const writer = '# Transcript: a.wav\n\n```text\n[00:00:01 → 00:00:04] Speaker 1\n  Fictional words, é.\n\n[00:00:05 → 00:00:07] Speaker 2\n  Other words.\n```\n';
const bytes = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const fixtures: [string, Buffer][] = [
  ['UTF-8 with LF (what the app writes)', Buffer.from(writer, 'utf8')],
  ['UTF-8 with a byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(writer, 'utf8')])],
  ['UTF-8 with CRLF', Buffer.from(writer.replace(/\n/g, '\r\n'), 'utf8')],
];
const stale = hex(Buffer.from('an older transcript'));
const checks: Promise<void>[] = fixtures.map(async ([what, file]) => {
  // The queue sends the file as it is.
  const read = await readTranscript(bytes(file), hex(file), null);
  assert.equal(read.verified, true, `${what}: the queue's file is its transcript`);
  assert.deepEqual(transcriptParts(read.text)?.map((p) => p.speaker), ['Speaker 1', 'Speaker 2'], `${what}: its labels are read`);
  assert.deepEqual(transcriptTurns(read.text)?.map((p) => p.text), ['Fictional words, é.', 'Other words.'], `${what}: its lines are read`);
  assert.equal(speakerEvidence(transcriptParts(read.text)!).get('Speaker 1')?.first.text, 'Fictional words, é.');
  assert.equal((await readTranscript(bytes(file), stale, null)).verified, false, `${what}: against an older saved hash, read-only`);
});
// A reviewed meeting's text is decoded by the server: it sends the hash of the file it read.
const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(writer, 'utf16le')]);
checks.push((async () => {
  const served = Buffer.from(writer, 'utf8');
  const read = await readTranscript(bytes(served), hex(utf16), hex(utf16));
  assert.equal(read.verified, true, 'UTF-16 decoded by the server: verified by the hash it sends');
  assert.equal(transcriptParts(read.text)?.length, 2);
  assert.equal((await readTranscript(bytes(served), stale, hex(utf16))).verified, false, 'a file changed since: read-only');
  assert.equal((await readTranscript(bytes(served), null, hex(utf16))).verified, false, 'nothing to check against: read-only');
})());

// ---- The summary line, in every language --------------------------------------------------------------------------
const locales: Locale[] = ['en', 'ja', 'es-419', 'pt-BR'];
const expected: Record<string, string[]> = {
  en: ['0 of 1 speaker named', '1 of 1 speaker named', '1 of 2 speakers named', '2 of 2 speakers named', '0 of 0 speakers named'],
  ja: ['1 人中 0 人命名済み', '1 人中 1 人命名済み', '2 人中 1 人命名済み', '2 人中 2 人命名済み', '0 人中 0 人命名済み'],
  'es-419': ['Hablantes nombrados: 0 de 1', 'Hablantes nombrados: 1 de 1', 'Hablantes nombrados: 1 de 2', 'Hablantes nombrados: 2 de 2', 'Hablantes nombrados: 0 de 0'],
  'pt-BR': ['Falantes nomeados: 0 de 1', 'Falantes nomeados: 1 de 1', 'Falantes nomeados: 1 de 2', 'Falantes nomeados: 2 de 2', 'Falantes nomeados: 0 de 0'],
};
for (const locale of locales) {
  checks.push(Promise.resolve(catalogs[locale]).then((catalog) => {
    const t = translator(catalog, locale);
    const got = [[0, 1], [1, 1], [1, 2], [2, 2], [0, 0]].map(([named, count]) => t('voiceprints.namedOfSpeakers', { count: count!, named: named! }));
    assert.deepEqual(got, expected[locale], `${locale}: zero, one, partial, all`);
    // The consent box and the check before it, in the viewer's language, for another person and for yourself.
    const say = (key: 'speakerNaming.iAgreeThatMyVoice' | 'speakerNaming.personAgreed', vars?: { person: string }) => (key === 'speakerNaming.personAgreed' ? t(key, { person: vars?.person ?? '' }) : t('speakerNaming.iAgreeThatMyVoice'));
    const server = 'Kim Park agreed that their voice is remembered on this computer, to suggest their name in transcripts. It stays on this computer and can be forgotten at any time.';
    const other = consentWording({ me: false, person: 'Kim Park', consentText: '{person} agreed …', consentVersion: 1, t: say });
    assert.ok(other.includes('Kim Park'), `${locale}: names the person`);
    if (locale === 'en') assert.equal(other, server, 'English is the wording the server records');
    else assert.ok(!other.includes('agreed that their voice'), `${locale}: not the English wording`);
    assert.equal(consentWording({ me: true, person: 'Me', consentText: '', consentVersion: 1, t: say }), t('speakerNaming.iAgreeThatMyVoice'));
    assert.equal(consentWording({ me: false, person: 'Kim Park', consentText: 'New wording for {person}.', consentVersion: 2, t: say }), 'New wording for Kim Park.', 'a newer wording is shown as sent');
    for (const key of ['speakerNaming.checkFromSaid', 'speakerNaming.checkFrom'] as const) {
      const line = t(key, { strong: 'Speaker 2', words: 'Fictional words', person: 'Kim Park' });
      assert.ok(line.includes('Speaker 2') && line.includes('Kim Park') && (key === 'speakerNaming.checkFrom' || line.includes('Fictional words')), `${locale}: ${key}`);
    }
  }));
}

// A row on its own acts only once the voice can be checked: the verified transcript gave its first words.
assert.deepEqual(compactRowGate({ evidence: false, read: false, error: false }), { act: false, failed: false }, 'still reading: nothing yet');
assert.deepEqual(compactRowGate({ evidence: false, read: true, error: false }), { act: false, failed: true }, 'another text: nothing to check, say so');
assert.deepEqual(compactRowGate({ evidence: false, read: false, error: true }), { act: false, failed: true }, 'the transcript is gone');
assert.deepEqual(compactRowGate({ evidence: true, read: true, error: false }), { act: true, failed: false });

void Promise.all(checks).then(() => console.log('speaker labels: all checks passed'), (err) => { console.error(err); process.exit(1); });
