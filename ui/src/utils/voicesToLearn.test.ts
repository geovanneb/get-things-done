import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newerThan, notNowMark, readNotNow, saveNotNow, visibleVoices, voiceToLearnUrls } from './voicesToLearn';
import type { VoiceToLearn } from '@/types';
import { personWords } from './voiceprints';
import { en } from '../../../server/src/i18n/en';
import ja from '../../../server/src/i18n/ja';
import es419 from '../../../server/src/i18n/es-419';
import ptBR from '../../../server/src/i18n/pt-BR';
import { translator, type Catalog } from '../../../server/src/i18n/messages';
import type { Locale } from '../../../server/src/i18n/locale';

/** A server catalog imported from this ES module package can arrive wrapped in `default`. */
const catalog = (imported: unknown): Catalog => ((imported as { default?: Catalog }).default ?? imported) as Catalog;

const sha = (c: string) => c.repeat(64);
const item = (ref: string, meeting: string, date: string, extra: Partial<VoiceToLearn> = {}): VoiceToLearn => ({
  ref, name: ref === 'STK-0001' ? 'Jane Doe' : 'Kim Park', meeting, title: `Fictional ${meeting}`, meeting_date: date,
  source: { kind: 'queue', meeting, file: 'call.wav', transcript_sha256: sha('a') }, label: 'Speaker 1', seconds: 12,
  audio_file: 'call.wav', transcript_file: 'call.transcript.md', others: 0, adding: false, seconds_needed: null, again: false, ...extra,
});

/** A fictional browser storage. */
function storage(): Map<string, string> {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
  return m;
}

test('people are shown newest meeting first, ties as the server orders them', () => {
  const shown = visibleVoices([item('STK-0002', 'MQ-2026-0003', '2026-11-03'), item('STK-0001', 'MQ-2026-0004', '2026-11-04'), item('STK-0003', 'MQ-2026-0005', '2026-11-04')]);
  assert.deepEqual(shown.map((i) => i.ref), ['STK-0003', 'STK-0001', 'STK-0002']);
  assert.deepEqual(visibleVoices([]), []);
});

test('Not now holds until a genuinely newer meeting of that person', () => {
  const kim = item('STK-0002', 'MQ-2026-0004', '2026-11-04');
  const marks = { 'STK-0002': notNowMark(kim) };
  assert.deepEqual(visibleVoices([kim], marks), []);
  // The same recording, now in the meeting's folder, or transcribed again: the same meeting, still put off.
  assert.deepEqual(visibleVoices([item('STK-0002', 'MQ-2026-0004', '2026-11-04', { source: { kind: 'folder', meeting: 'MQ-2026-0004', version: 'v2', transcript_sha256: sha('b') } })], marks), []);
  // Its recording removed, so an older meeting comes first: still put off.
  assert.deepEqual(visibleVoices([item('STK-0002', 'MQ-2026-0001', '2026-11-01')], marks), []);
  // A newer meeting: back. Another person is never affected.
  assert.deepEqual(visibleVoices([item('STK-0002', 'MQ-2026-0009', '2026-11-09'), item('STK-0001', 'MQ-2026-0001', '2026-11-01')], marks).map((i) => i.meeting), ['MQ-2026-0009', 'MQ-2026-0001']);
  assert.equal(newerThan({ meeting_date: '2026-11-04', meeting: 'MQ-2026-0005' }, marks['STK-0002']), true, 'same day, a later meeting');
});

test('Not now is kept per workspace, bounded, and survives storage that cannot be read', () => {
  const m = storage();
  const kim = item('STK-0002', 'MQ-2026-0004', '2026-11-04');
  const saved = saveNotNow('/ws/one', readNotNow('/ws/one'), kim);
  assert.deepEqual(readNotNow('/ws/one'), saved);
  assert.deepEqual(readNotNow('/ws/two'), {}, 'another workspace has its own STK-0002');
  m.set('gtd:voices-to-learn:not-now:/ws/one', 'not json');
  assert.deepEqual(readNotNow('/ws/one'), {});
  let many = {};
  for (let i = 0; i < 205; i++) many = saveNotNow('/ws/one', many, item(`STK-${String(i).padStart(4, '0')}`, `MQ-2026-${String(i).padStart(4, '0')}`, '2026-11-04'));
  assert.equal(Object.keys(readNotNow('/ws/one')).length, 200);
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.deepEqual(readNotNow('/ws/one'), {});
  assert.ok(saveNotNow('/ws/one', {}, kim)['STK-0002'], 'still put off for this visit');
});

test('where the row reads and listens', () => {
  assert.deepEqual(voiceToLearnUrls(item('STK-0001', 'MQ-2026-0001', '')), { transcript: '/api/meeting-queue/MQ-2026-0001/transcripts/call.transcript.md', audio: '/api/meetings/MQ-2026-0001/audio/call.wav' });
  assert.deepEqual(voiceToLearnUrls({ meeting: 'MQ-2026-0051', audio_file: 'MQ-2026-0051-a b.wav', transcript_file: null }), { transcript: '/api/meetings/MQ-2026-0051/text/MQ-2026-0051-a%20b.wav', audio: '/api/meetings/MQ-2026-0051/audio/MQ-2026-0051-a%20b.wav' });
});

test('your own row says "your voice", never a localized "You" in a name slot; seconds are plural', () => {
  const catalogs: [Locale, Catalog][] = [['en', en], ['ja', catalog(ja)], ['es-419', catalog(es419)], ['pt-BR', catalog(ptBR)]];
  for (const [locale, catalog] of catalogs) {
    const t = translator(catalog, locale);
    const you = t('updateDetail.you2');
    const mine = personWords(t, { me: true, name: 'Fictional Me' });
    const theirs = personWords(t, { me: false, name: 'Kim Park' });
    const slotted = personWords(t, { me: false, name: you });
    for (const key of ['addToVoice', 'notNowFor', 'rememberTheVoiceOf'] as const) {
      assert.ok(!mine[key].includes('Fictional Me'), `${locale}: ${mine[key]}`);
      assert.notEqual(mine[key], slotted[key], `${locale}: ${key} is its own sentence, not "${you}" in the name slot`);
    }
    for (const text of [theirs.addToVoice, theirs.notNowFor, theirs.rememberTheVoiceOf]) assert.ok(text.includes('Kim Park'), `${locale}: ${text}`);
    for (const said of [true, false]) {
      const vars = { strong: 'Speaker 2', words: 'Fictional words', person: 'Kim Park' };
      const own = t(mine.checkKey(said) as 'speakerNaming.checkFromSaidYou', vars);
      const other = t(theirs.checkKey(said) as 'speakerNaming.checkFromSaid', vars);
      assert.ok(own.includes('Speaker 2') && !own.includes('Kim Park') && !own.includes('{'), `${locale}: ${own}`);
      assert.ok(other.includes('Speaker 2') && other.includes('Kim Park'), `${locale}: ${other}`);
      assert.equal(said, own.includes('Fictional words'));
    }
    const one = t('voicesToLearn.needsMore', { count: 1 });
    const many = t('voicesToLearn.needsMore', { count: 12 });
    assert.ok(one.includes('1') && many.includes('12'), locale);
    if (locale !== 'ja') assert.notEqual(one.replace('1', 'N'), many.replace('12', 'N'), `${locale}: one and many differ`);
  }
  assert.match(translator(en, 'en')('voicesToLearn.needsMore', { count: 1 }), /About 1 more second of/);
  assert.match(translator(catalog(es419), 'es-419')('voicesToLearn.needsMore', { count: 1 }), /1 segundo más/);
  assert.match(translator(catalog(ptBR), 'pt-BR')('voicesToLearn.needsMore', { count: 1 }), /1 segundo de/);
});
