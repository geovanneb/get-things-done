import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { stringifyMarkdown, parseMarkdown } from '../src/utils/markdown';
import { taskInventory } from '../src/services/taskInventory';
import { checkProposedTask } from '../src/services/proposedTask';
import { acknowledgePublication, publicationState, publishDraft } from '../src/services/draftPublication';
import { stageTaskDraft, decideDraft, previewDraft } from '../src/services/taskDraft';
import type { PublishInput } from '../src/services/taskPublishPlan';
import { writeOwner } from '../src/services/taskOwner';

const id = 'TASK-2026-0001';
const run = 'c'.repeat(32);
const skip = process.platform === 'win32';

async function fixture(t: TestContext, update = false) {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'draft-'));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const root = path.join(ws, 'tasks', 'active', id);
  const task = path.join(root, 'task.md');
  const old = 'deliverables/old.md';
  const updated_at = '2026-12-19T10:00:00.000Z';
  const row = { id: 'DEL-01', template_ref: 'memo', format: 'md', status: update ? 'complete' : 'pending',
    ...(update ? { file_path: 'tasks/active/' + id + '/' + old } : {}) };
  const requests = update ? [{ id: 'change', requested_at: updated_at, status: 'open', request_id: 'once', feedback: 'Expand' }] : [];
  const status = update ? 'in_progress' : 'ready';
  const raw = stringifyMarkdown('Body', { id, status, updated_at, deliverables: [row], change_requests: requests });
  await fs.mkdir(path.join(root, 'deliverables'), { recursive: true });
  await fs.mkdir(path.join(root, 'executions'));
  await fs.mkdir(path.join(root, 'backups'));
  await fs.writeFile(task, raw);
  if (update) await fs.writeFile(path.join(root, old), 'old');
  const baseline = await taskInventory(ws, id);
  const input: PublishInput = {
    outcome: { clean: true, denials: 0 }, task: { id, status, updated_at, rows: [row], requests },
    started: Date.parse(updated_at), finished: Date.parse(updated_at) + 2000,
    baseline, current: baseline, afterRun: baseline,
    staged: [
      { path: 'DEL-01/new.md', kind: 'file', bytes: Buffer.from('new') },
      { path: 'executions/2026-12-19T10-00-01-000Z.md', kind: 'file', bytes: Buffer.from('log') },
    ],
  };
  const proposal = await checkProposedTask(input);
  assert.ok(proposal.ok);
  return { ws, root, task, raw, input, hash: proposal.candidateSha256 };
}

test('preview and discard leave task files alone, confirmation is one-shot and scoped', { skip }, async t => {
  const { ws, input, task, raw } = await fixture(t);
  await stageTaskDraft(ws, run, input);
  const draft = await previewDraft(ws, id);
  assert.ok(draft);
  assert.equal(draft.files[0].text, 'new');
  assert.equal(await previewDraft(ws + '-other', id), null);
  await assert.rejects(decideDraft(ws, id, run, 'f'.repeat(64), draft.candidateSha256, 'publish'));
  await assert.rejects(decideDraft(ws, id, run, draft.token, '0'.repeat(64), 'publish'));
  await decideDraft(ws, id, run, draft.token, draft.candidateSha256, 'discard');
  assert.equal(await fs.readFile(task, 'utf8'), raw);
  await assert.rejects(decideDraft(ws, id, run, draft.token, draft.candidateSha256, 'publish'));
});

for (const rework of [false, true]) test('reviewed files and metadata agree after publish: ' + rework, { skip }, async t => {
  const { ws, root, input, task } = await fixture(t, rework);
  await stageTaskDraft(ws, run, input);
  const draft = await previewDraft(ws, id);
  assert.ok(draft);
  await decideDraft(ws, id, run, draft.token, draft.candidateSha256, 'publish');
  assert.equal(await publicationState(ws, id), 'none');
  assert.equal(await fs.readFile(path.join(root, 'deliverables/new.md'), 'utf8'), 'new');
  if (rework) assert.equal(await fs.readFile(path.join(root, 'backups/old.md'), 'utf8'), 'old');
  assert.equal(parseMarkdown(await fs.readFile(task, 'utf8')).data.status, 'in_review');
  assert.equal(await previewDraft(ws, id), null);
});

for (const phase of ['prepared', 'archived', 'outputs', 'log', 'task', 'complete']) {
  test('interruption at ' + phase + ' preserves originals and requires exact review', { skip }, async t => {
    const { ws, input, hash, task, raw } = await fixture(t, true);
    await assert.rejects(publishDraft(ws, input, hash, async step => {
      if (phase === step) throw new Error('interrupt');
    }), /interrupt/);
    const observed = await publicationState(ws, id);
    assert.ok(typeof observed !== 'string');
    assert.equal(observed.state, phase === 'prepared' ? 'unchanged' : ['task', 'complete'].includes(phase) ? 'saved' : 'partial');
    const journal = path.join(ws, '.situation-board', 'publications', id);
    assert.equal(await fs.readFile(path.join(journal, 'original.md'), 'utf8'), raw);
    assert.equal(await fs.readFile(path.join(journal, 'previous'), 'utf8'), 'old');
    await assert.rejects(publishDraft(ws, input, hash));
    await assert.rejects(acknowledgePublication(ws, id, 'wrong', observed.inventory));
    const before = await fs.readFile(task, 'utf8');
    await acknowledgePublication(ws, id, observed.attempt, observed.inventory);
    assert.equal(await fs.readFile(task, 'utf8'), before);
    assert.equal(await publicationState(ws, id), 'none');
  });
}

test('never overwrites a late collision or saves metadata over a competing edit', { skip }, async t => {
  for (const phase of ['archived', 'log']) {
    const { ws, input, hash, root, task } = await fixture(t);
    const target = phase === 'log' ? task : path.join(root, 'deliverables/new.md');
    await assert.rejects(publishDraft(ws, input, hash, async step => {
      if (step === phase) await fs.writeFile(target, 'editor');
    }));
    assert.equal(await fs.readFile(target, 'utf8'), 'editor');
  }
});

test('a new owner, changed attachment, hard link or symlink refuses publication', { skip }, async t => {
  for (const kind of ['owner', 'file', 'hard', 'symbolic']) {
    const { ws, input, hash, task, root, raw } = await fixture(t);
    const file = path.join(root, 'attachment');
    if (kind === 'owner') await writeOwner(ws, id, 'codex', 'editor');
    if (kind === 'file') await fs.writeFile(file, 'new');
    if (kind === 'hard') await fs.link(task, file);
    if (kind === 'symbolic') await fs.symlink(task, file);
    await assert.rejects(publishDraft(ws, input, hash));
    assert.equal(await fs.readFile(task, 'utf8'), raw);
    assert.equal(await publicationState(ws, id), 'none');
  }
});

test('a same-name revision reserves its dated backup without replacing an older backup', { skip }, async t => {
  const { ws, input, root } = await fixture(t, true);
  await fs.writeFile(path.join(root, 'backups/old.md'), 'older');
  input.current = input.baseline = input.afterRun = await taskInventory(ws, id);
  input.staged = [{ ...input.staged[0], path: 'DEL-01/old.md' }, input.staged[1]];
  const plan = await checkProposedTask(input);
  assert.ok(plan.ok);
  await publishDraft(ws, input, plan.candidateSha256);
  assert.equal(await fs.readFile(path.join(root, 'backups/old.md'), 'utf8'), 'older');
  assert.equal(await fs.readFile(path.join(root, 'backups/2026-12-19T10-00-01-000Z-old.md'), 'utf8'), 'old');
  assert.equal(await fs.readFile(path.join(root, 'deliverables/old.md'), 'utf8'), 'new');
});

test('an abandoned preparation does not block a later save and a damaged journal is preserved', { skip }, async t => {
  const { ws, input, hash } = await fixture(t);
  const parent = path.join(ws, '.situation-board/publications');
  await fs.mkdir(path.join(parent, 'pending-unfinished'), { recursive: true });
  assert.equal(await publicationState(ws, id), 'none');
  await fs.mkdir(path.join(parent, id));
  await fs.writeFile(path.join(parent, id, 'intent.json'), '{');
  const state = await publicationState(ws, id);
  assert.ok(typeof state !== 'string' && state.state === 'damaged');
  await acknowledgePublication(ws, id, state.attempt, state.inventory);
  assert.equal(await fs.readFile(path.join(parent, 'history-' + state.attempt, 'intent.json'), 'utf8'), '{');
  await publishDraft(ws, input, hash);
});
