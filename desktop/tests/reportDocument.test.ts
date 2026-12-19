import assert from 'node:assert/strict';
import test from 'node:test';
import { reportDocument } from '../src/reportDocument';

const title = { kind: 'title', text: 'Report' };
const p = (text: string) => ({ kind: 'paragraph', text });

test('untrusted report text never becomes page markup, style or a resource', () => {
  const markup = reportDocument([title, p('<img src="https://invalid.test/"> & </style><script>alert(1)</script>')]);
  assert.ok(markup);
  assert.doesNotMatch(markup, /<img|<script/);
  assert.match(markup, /&lt;img src=&quot;/);
  assert.match(markup, /default-src 'none'/);
});

test('only the bounded, plain report template is available', () => {
  for (const bad of [null, [], [title], [p('body'), title], [title, title],
    [title, p(' ')], [title, p('x\u202e')], [title, p('x\u0000')], [title, p('\ud800')],
    [title, { ...p('x'), style: 'url(file:///)' }], [title, { kind: 'constructor', text: 'x' }],
    [title, p('x'.repeat(4001))], [title, p('x\n'.repeat(250))], [title, ...Array(100).fill(p('x'))],
    [title, ...Array(3).fill(p('例'.repeat(4000)))]]) assert.equal(reportDocument(bad), null);
  assert.ok(reportDocument([title, ...Array(99).fill(p('x'))]));
  assert.ok(reportDocument([title, p('x'.repeat(4000))]));
});

import { reportChannel } from '../src/reportChannel';

test('only matching requests cancel, interrupted or failed jobs never send bytes or error text', async () => {
  const key = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  const replies: unknown[] = [];
  const channel = reportChannel(async (_blocks, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return Buffer.from('discard');
  }, reply => replies.push(reply));
  channel.receive({ type: 'render-report', key: 'bad' });
  channel.receive({ type: 'render-report', key });
  channel.receive({ type: 'cancel-report', key: other });
  channel.receive({ type: 'render-report', key: other });
  assert.deepEqual(replies, [{ type: 'report-result', key: other }]);
  channel.receive({ type: 'cancel-report', key });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies[1], { type: 'report-result', key, bytes: undefined });
  channel.receive({ type: 'render-report', key });
  channel.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replies.length, 2);
});
