import assert from 'node:assert/strict';
import test from 'node:test';
import { reportClient } from '../src/reportClient';

test('only the matching desktop reply completes a render, and late bytes are ignored', async () => {
  const messages: Array<{ key: string; type: string }> = [];
  let reply!: (event: { data: unknown }) => void;
  const render = reportClient({
    on(_name, cb) { reply = cb; },
    postMessage(value) { messages.push(value as typeof messages[number]); },
  });
  const first = new AbortController();
  const pending = render([], first.signal);
  await assert.rejects(render([], first.signal));
  first.abort();
  await assert.rejects(pending);
  assert.equal(messages[1].type, 'cancel-report');
  assert.equal(messages[1].key, messages[0].key);
  const next = render([], new AbortController().signal);
  const respond = (key: string, bytes: unknown) => reply({ data: { type: 'report-result', key, bytes } });
  respond(messages[0].key, Buffer.from('late'));
  respond(messages[2].key, new Uint8Array([1, 2]));
  assert.deepEqual(await next, Buffer.from([1, 2]));
  const invalid = render([], new AbortController().signal);
  respond(messages[3].key, new Uint8Array(5 * 1024 * 1024 + 1));
  await assert.rejects(invalid);
});
