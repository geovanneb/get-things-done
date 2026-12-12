import assert from 'node:assert/strict';
import { deleteFolderMessage, rowSentences } from './meetingUpgrade';
import { translator, type Translate } from '../../../server/src/i18n/messages';
// Catalogs imported statically: a dynamic import (loadCatalog) breaks under tsx on Node 20.
import { en } from '../../../server/src/i18n/en';
import ja from '../../../server/src/i18n/ja';
import es from '../../../server/src/i18n/es-419';
import pt from '../../../server/src/i18n/pt-BR';

// Under tsx a default export can arrive wrapped once more: the catalog itself either way.
const catalog = <T>(m: T): T => ((m as { default?: T }).default ?? m);
const locales: [string, Translate][] = [['en', translator(en, 'en')], ['ja', translator(catalog(ja), 'ja')], ['es-419', translator(catalog(es), 'es-419')], ['pt-BR', translator(catalog(pt), 'pt-BR')]];
for (const [locale, t] of locales.slice(1)) assert.notEqual(t('meetingDetail.upgradePending'), en['meetingDetail.upgradePending'], `${locale} is its own catalog`);

for (const [locale, t] of locales) {
  // A changed readable copy is shown on its recording's row: the sentence names the transcript, never the recording.
  const row = { file: 'MQ-2026-0003-call.wav', kind: 'recording' };
  const changedCopy = rowSentences(t, [{ file: row.file, kind: 'transcript', reason: 'changed' }], row);
  assert.deepEqual(changedCopy, [t('meetingDetail.upgradeChangedTranscript')], locale);
  assert.notEqual(changedCopy[0], t('meetingDetail.upgradeChangedRecording'), locale);
  assert.deepEqual(rowSentences(t, [{ file: row.file, kind: 'recording', reason: 'changed' }], row), [t('meetingDetail.upgradeChangedRecording')], locale);
  // Each reason once per row, and nothing for another row.
  assert.deepEqual(rowSentences(t, [{ file: 'agenda.md', kind: 'notes', reason: 'shared' }, { file: 'agenda.md', kind: 'notes', reason: 'shared' }], { file: 'agenda.md', kind: 'notes' }), [t('meetingDetail.upgradeShared')], locale);
  assert.deepEqual(rowSentences(t, [{ file: 'agenda.md', kind: 'notes', reason: 'shared' }], row), [], locale);
  // Both delete confirmations are whole sentences in the language: no English fragment slips in.
  const alone = deleteFolderMessage(t, { msg: '', onlyCopy: '', folders: false });
  const withFolders = deleteFolderMessage(t, { msg: '', onlyCopy: '', folders: true });
  assert.notEqual(alone, withFolders, locale);
  for (const text of [alone, withFolders]) {
    assert.ok(!/\bgoes\b/.test(text) || locale === 'en', `${locale}: ${text}`);
    assert.ok(!text.includes('{'), `${locale}: ${text}`);
    assert.ok(text.includes('.situation-board/trash/'), locale);
  }
}
console.log('meeting upgrade texts: ok');
