import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRecordingQuiet } from '../src/recording-quiet';

const question = { id: '1765500000000-1', title: 'Still recording: quiet for 5 minutes', body: 'Has the meeting ended?', stop: 'Stop and save', keep: 'Keep recording' };

test('a question from the page is taken with its words only', () => {
  assert.deepEqual(parseRecordingQuiet({ ...question, extra: 'x' }), question);
});

test('none, or anything that does not read as a question, is no question', () => {
  assert.equal(parseRecordingQuiet(null), null);
  assert.equal(parseRecordingQuiet('quiet'), null);
  assert.equal(parseRecordingQuiet({ ...question, id: '../x' }), null);
  assert.equal(parseRecordingQuiet({ ...question, title: '' }), null);
  assert.equal(parseRecordingQuiet({ ...question, body: 'line\nbreak' }), null);
  assert.equal(parseRecordingQuiet({ ...question, keep: 'k'.repeat(41) }), null);
  assert.equal(parseRecordingQuiet({ ...question, stop: 3 }), null);
});
