import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { WritePairing, writeCallsFromMessage, toolResultsFromMessage } from '../src/services/runSteps';
import { confirmedDeliverable, deliverableForName } from '../src/services/taskRunner';

// Stream-json lines in the shape Claude Code prints (fictional ids and paths).
const call = (id: string, name: string, input: Record<string, unknown>, parent: string | null = null) =>
  ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, extra: Record<string, unknown> = {}, parent: string | null = null) =>
  ({ type: 'user', parent_tool_use_id: parent, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'secret text', ...extra }] } });

test('only a write whose result says success is confirmed; is_error left out is success, any other value is not', () => {
  const p = new WritePairing();
  assert.deepEqual(p.feed(call('a', 'Write', { file_path: 'x/DEL-01.md' })), []);
  assert.deepEqual(p.feed(result('a')), ['x/DEL-01.md'], 'omitted is_error: success');
  p.feed(call('b', 'Edit', { file_path: 'x/b.md' }));
  assert.deepEqual(p.feed(result('b', { is_error: false })), ['x/b.md']);
  p.feed(call('c', 'Write', { file_path: 'x/c.md' }));
  assert.deepEqual(p.feed(result('c', { is_error: true })), [], 'an error result');
  p.feed(call('d', 'Write', { file_path: 'x/d.md' }));
  assert.deepEqual(p.feed(result('d', { is_error: 'no' })), [], 'a malformed flag');
  p.feed(call('e', 'NotebookEdit', { notebook_path: 'x/e.ipynb' }));
  assert.deepEqual(p.feed(result('e')), ['x/e.ipynb']);
});

test('a result with no call, a call heard twice, a read and a call with no result confirm nothing', () => {
  const p = new WritePairing();
  assert.deepEqual(p.feed(result('nobody')), []);
  p.feed(call('dup', 'Write', { file_path: 'x/1.md' }));
  p.feed(call('dup', 'Write', { file_path: 'x/2.md' }));
  assert.deepEqual(p.feed(result('dup')), [], 'the same id twice is never trusted');
  p.feed(call('r', 'Read', { file_path: 'x/r.md' }));
  assert.deepEqual(p.feed(result('r')), [], 'not a write');
  p.feed(call('silent', 'Write', { file_path: 'x/s.md' }));
  assert.deepEqual(p.feed({ type: 'result', subtype: 'success' }), [], 'nothing inferred from silence');
  assert.deepEqual(p.feed(result('a', {}, 'other-parent')), []);
});

test('calls and results pair within their parent; a malformed parent is ignored, never merged into the main scope', () => {
  const p = new WritePairing();
  p.feed(call('same', 'Write', { file_path: 'x/main.md' }));
  p.feed(call('same', 'Write', { file_path: 'x/sub.md' }, 'agent-1'));
  assert.deepEqual(p.feed(result('same', {}, 'agent-1')), ['x/sub.md']);
  assert.deepEqual(p.feed(result('same')), ['x/main.md']);
  const q = new WritePairing();
  q.feed(call('m', 'Write', { file_path: 'x/m.md' }));
  assert.deepEqual(q.feed({ ...result('m'), parent_tool_use_id: 42 }), [], 'a parent that is not an id');
  assert.deepEqual(q.feed({ ...result('m'), parent_tool_use_id: 'p'.repeat(300) }), [], 'an oversized parent');
  assert.deepEqual(q.feed(result('m')), ['x/m.md'], 'the real result still pairs');
});

test('an id shared with another tool, a replayed result and an id reused after its result confirm nothing', () => {
  const p = new WritePairing();
  p.feed(call('a', 'Write', { file_path: 'x/a.md' }));
  p.feed(call('a', 'Read', { file_path: 'x/other.md' }));
  assert.deepEqual(p.feed(result('a')), [], 'the success could be the read\'s');
  p.feed(call('b', 'Write', { file_path: 'x/b.md' }));
  assert.deepEqual(p.feed(result('b')), ['x/b.md']);
  assert.deepEqual(p.feed(result('b')), [], 'a replayed result');
  p.feed(call('b', 'Write', { file_path: 'x/b2.md' }));
  assert.deepEqual(p.feed(result('b')), [], 'an id reused after its result');
});

test('a result heard before its call never confirms that call later; the same id in another parent still pairs', () => {
  const p = new WritePairing();
  assert.deepEqual(p.feed(result('early')), []);
  p.feed(call('early', 'Write', { file_path: 'x/early.md' }));
  assert.deepEqual(p.feed(result('early')), [], 'the stale success is not this write\'s');
  p.feed(call('early', 'Write', { file_path: 'x/sub.md' }, 'agent-2'));
  assert.deepEqual(p.feed(result('early', {}, 'agent-2')), ['x/sub.md']);
});

test('past its id limit the pairing confirms nothing more for the run', () => {
  const p = new WritePairing(3);
  for (const id of ['1', '2', '3']) p.feed(call(id, 'Write', { file_path: `x/${id}.md` }));
  p.feed(call('4', 'Read', { file_path: 'x/4.md' }));
  assert.deepEqual(p.feed(result('1')), []);
  p.feed(call('5', 'Write', { file_path: 'x/5.md' }));
  assert.deepEqual(p.feed(result('5')), []);
});

test('targets with control characters or no text are never kept as targets, but their ids still block pairing', () => {
  assert.deepEqual(writeCallsFromMessage(call('a', 'Write', { file_path: 'x/\u202ea.md' })).map((c) => c.target), [null]);
  assert.deepEqual(writeCallsFromMessage(call('a', 'Write', { file_path: '  ' })).map((c) => c.target), [null]);
  const p = new WritePairing();
  p.feed(call('u', 'Write', { file_path: 'x/\u202eu.md' }));
  assert.deepEqual(p.feed(result('u')), []);
  assert.deepEqual(toolResultsFromMessage({ type: 'assistant', message: { content: [] } }), []);
});

test('a file name belongs to exactly one deliverable, in any order and case; two matches or none belong to none', () => {
  assert.equal(deliverableForName('DEL-01_260601.md', ['DEL-01', 'DEL-02']), 'DEL-01');
  assert.equal(deliverableForName('del-02.pdf', ['DEL-01', 'DEL-02']), 'DEL-02');
  assert.equal(deliverableForName('DEL-01-A.md', ['DEL-01', 'DEL-01-A']), null, 'ambiguous');
  assert.equal(deliverableForName('DEL-01-A.md', ['DEL-01-A', 'DEL-01']), null, 'ambiguous in the other order too');
  assert.equal(deliverableForName('DEL-01.md', ['DEL-01', 'DEL-01-A']), 'DEL-01');
  assert.equal(deliverableForName('DEL-01x.md', ['DEL-01']), null, 'no separator');
  assert.equal(deliverableForName('plan-overview.md', ['DEL-01']), null);
});

test('a confirmed write counts only for a regular file directly in the task\'s deliverables folder, with no link', { skip: process.platform === 'win32' }, async (t) => {
  const ws = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-saved-')));
  t.after(() => fsp.rm(ws, { recursive: true, force: true }));
  const id = 'TASK-2026-0001';
  const dir = path.join(ws, 'tasks', 'active', id, 'deliverables');
  await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'DEL-01_a.md'), 'x');
  await fsp.writeFile(path.join(dir, 'sub', 'DEL-01_b.md'), 'x');
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-saved-out-'));
  t.after(() => fsp.rm(outside, { recursive: true, force: true }));
  await fsp.writeFile(path.join(outside, 'DEL-01_c.md'), 'x');
  await fsp.symlink(path.join(outside, 'DEL-01_c.md'), path.join(dir, 'DEL-01_link.md'));
  const ids = ['DEL-01'];
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'DEL-01_a.md'), ids), 'DEL-01', 'absolute path');
  assert.equal(await confirmedDeliverable(ws, id, `tasks/active/${id}/deliverables/DEL-01_a.md`, ids), 'DEL-01', 'relative path');
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'sub', 'DEL-01_b.md'), ids), null, 'a subfolder');
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'DEL-01_link.md'), ids), null, 'a link');
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'DEL-01_missing.md'), ids), null, 'not there');
  assert.equal(await confirmedDeliverable(ws, id, path.join(outside, 'DEL-01_c.md'), ids), null, 'outside the workspace');
  assert.equal(await confirmedDeliverable(ws, id, `tasks/active/${id}/deliverables/../../../../x/DEL-01_a.md`, ids), null, 'traversal');
  // A parent step through a linked folder ("jump/..") would land on the real file while the write went elsewhere.
  await fsp.mkdir(path.join(outside, 'deep'), { recursive: true });
  await fsp.symlink(path.join(outside, 'deep'), path.join(dir, 'jump'), 'dir');
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'jump') + '/../DEL-01_a.md', ids), null, 'a parent step');
  assert.equal(await confirmedDeliverable(ws, id, `tasks/active/${id}/deliverables/./DEL-01_a.md`, ids), null, 'a dot step');
  // A hard link is another name for a file: never a deliverable's own.
  await fsp.link(path.join(dir, 'DEL-01_a.md'), path.join(dir, 'DEL-02_alias.md'));
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'DEL-02_alias.md'), ['DEL-01', 'DEL-02']), null, 'a hard link');
  assert.equal(await confirmedDeliverable(ws, id, path.join(dir, 'DEL-01_a.md'), ids), null, 'nor its other name');
  await fsp.rm(path.join(ws, 'tasks', 'active', id, 'deliverables'), { recursive: true });
  await fsp.mkdir(path.join(ws, 'tasks', 'active', id), { recursive: true });
  await fsp.symlink(outside, path.join(ws, 'tasks', 'active', id, 'deliverables'), 'dir');
  assert.equal(await confirmedDeliverable(ws, id, path.join(ws, 'tasks', 'active', id, 'deliverables', 'DEL-01_c.md'), ids), null, 'a linked folder');
});
