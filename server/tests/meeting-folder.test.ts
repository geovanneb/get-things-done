import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService } from '../src/services/contextUpdateService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { SystemCleanupService, parseSettings, MEETING_TRASH_DAYS } from '../src/services/systemCleanupService';
import { resolveMeeting } from '../src/services/meetingSources';
import { startCorrection } from '../src/services/meetingCorrectionService';
import { place, readFolder } from '../src/services/meetingFolder';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';
import { trashDir } from '../src/services/trash';

/** A throwaway fictional workspace; services read its path from ESB_WORKSPACE_PATH. */
async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-meeting-folder-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  for (const d of ['tasks/active', 'tasks/archive', 'context-updates', '.situation-board/routines', '.situation-board/trash']) {
    await fsp.mkdir(path.join(dir, d), { recursive: true });
  }
  return dir;
}

const updates = new ContextUpdateService();
const history = new MeetingHistoryService();
const cleanup = new SystemCleanupService();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const vtt = (who: string, words: string) => `WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v ${who}>${words}</v>\n`;
const A = vtt('Jane Doe', 'Budget next week.');
const B = vtt('Taro Yamada', 'Pilot on track.');

/** A digest of two queued meetings, as an analysis leaves it: MQ-2026-0001 (a transcript), MQ-2026-0002 (a transcript and a photo). */
async function digest(ws: string, id: string, extra: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(ws, 'context-updates', id);
  const files: Record<string, string> = {
    'meetings.md': '# Meetings in this digest', 'MQ-2026-0001-a.vtt': A, 'MQ-2026-0001-a.transcript.md': 'copy a budget',
    'MQ-2026-0002-b.vtt': B, 'MQ-2026-0002-b.transcript.md': 'copy b pilot', 'MQ-2026-0002-board.png': 'png',
  };
  await fsp.mkdir(path.join(dir, 'materials'), { recursive: true });
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(dir, 'materials', name), content);
  await fsp.writeFile(path.join(dir, 'update.md'), stringifyMarkdown('', {
    schema_version: '1.0', id, type: 'context-update', title: `Fictional ${id}`, status: 'in_review', source_date: '2026-10-27',
    created_at: '2026-10-27T18:00:00.000Z', updated_at: '2026-10-28T09:00:00.000Z', origin: 'meetings', kind: 'daily-digest',
    materials: Object.keys(files).map((name) => ({ name, size: 1, type: 'text/plain' })),
    digest_meetings: [
      { id: 'MQ-2026-0001', title: 'Weekly sync', meeting_date: '2026-10-27', files: [{ source: 'a.vtt', file: 'MQ-2026-0001-a.vtt', sha256: sha(A) }] },
      { id: 'MQ-2026-0002', title: 'Pilot review', meeting_date: '2026-10-27', files: [{ source: 'b.vtt', file: 'MQ-2026-0002-b.vtt', sha256: sha(B) }, { source: 'board.png', file: 'MQ-2026-0002-board.png', sha256: sha('png') }] },
    ],
    transcripts: [
      { file: 'MQ-2026-0001-a.transcript.md', source: 'MQ-2026-0001-a.vtt', source_sha256: sha(A), sha256: sha('copy a budget'), complete: true, kind: 'webvtt' },
      { file: 'MQ-2026-0002-b.transcript.md', source: 'MQ-2026-0002-b.vtt', source_sha256: sha(B), sha256: sha('copy b pilot'), complete: true, kind: 'webvtt' },
    ],
    meeting_records: [
      { id: 'M-01', title: 'Weekly sync', meeting_date: '2026-10-27', meeting: 'MQ-2026-0001', source: 'MQ-2026-0001-a.vtt', attendees: [{ name: 'Jane Doe' }], decisions: ['Fictional decision'] },
      { id: 'M-02', title: 'Pilot review', meeting_date: '2026-10-27', meeting: 'MQ-2026-0002', source: 'MQ-2026-0002-b.vtt', attendees: [{ name: 'Taro Yamada' }], decisions: [] },
    ],
    ...extra,
  }));
}

async function change(ws: string, id: string, fn: (d: Record<string, unknown>) => void): Promise<void> {
  const file = path.join(ws, 'context-updates', id, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  fn(parsed.data as Record<string, unknown>);
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
}

const exists = (p: string) => fsp.lstat(p).then(() => true, () => false);
const v1 = (ws: string, id: string) => path.join(ws, 'meetings', id, 'v1');

test('once its review is done, each meeting\'s kept text moves to its own folder, listed with its hashes', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  const done = await updates.close('CU-2026-0001');
  assert.equal(done.meeting_folders, true, 'said in update.md, so a later read knows where the text went');

  assert.equal(await exists(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials')), false, 'nothing of it is left in context-updates/');
  assert.deepEqual((await fsp.readdir(v1(ws, 'MQ-2026-0001'))).sort(), ['MQ-2026-0001-a.transcript.md', 'MQ-2026-0001-a.vtt']);
  assert.deepEqual((await fsp.readdir(v1(ws, 'MQ-2026-0002'))).sort(), ['MQ-2026-0002-b.transcript.md', 'MQ-2026-0002-b.vtt'], 'text only: no photo');
  const folder = await readFolder(ws, 'MQ-2026-0001');
  assert.equal(folder.state, 'ok');
  if (folder.state !== 'ok') return;
  assert.deepEqual([folder.manifest.update_id, folder.manifest.current, folder.version.made_from], ['CU-2026-0001', 'v1', 'review']);
  assert.deepEqual(folder.version.files.map((f) => [f.name, f.sha256]).sort(), [['MQ-2026-0001-a.transcript.md', sha('copy a budget')], ['MQ-2026-0001-a.vtt', sha(A)]]);
  assert.deepEqual((await fsp.readdir(path.join(ws, 'meetings'))).sort(), ['MQ-2026-0001', 'MQ-2026-0002'], 'no draft left behind');

  // Read where it is now; the history and its files look as they did.
  const detail = await history.detail('MQ-2026-0002');
  assert.deepEqual(detail.sources.map((s) => [s.name, s.state, s.sha256]), [['b.vtt', 'present', sha(B)], ['board.png', 'missing', sha('png')]]);
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget', 'through its readable copy');
  assert.equal((await history.textWithDigest('MQ-2026-0001', 'MQ-2026-0001-a.vtt')).sha256, sha('copy a budget'), 'with the hash of the file it was read from');
  assert.match(await history.file('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), /meetings[/\\]MQ-2026-0001[/\\]v1[/\\]MQ-2026-0001-a\.vtt$/);
  await assert.rejects(history.file('MQ-2026-0001', 'MQ-2026-0002-b.vtt'), (err: { statusCode?: number }) => err.statusCode === 404, 'never another meeting\'s file');
  await assert.rejects(history.file('MQ-2026-0001', '../meeting.json'), /Invalid file name/);
  const found = await history.search('pilot');
  assert.deepEqual(found.results.map((r) => r.id), ['MQ-2026-0002']);
});

test('an update that keeps its files still gives its meetings their folders, and leaves its files as they were', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001', { keep_materials: true });
  const materials = path.join(ws, 'context-updates', 'CU-2026-0001', 'materials');
  const before = (await fsp.readdir(materials)).sort();
  const done = await updates.close('CU-2026-0001');
  assert.deepEqual([done.keep_materials, done.meeting_folders], [true, true]);

  // Without the folder its meeting could not be named or transcribed again: no first version to work on.
  for (const id of ['MQ-2026-0001', 'MQ-2026-0002']) {
    const folder = await readFolder(ws, id);
    assert.equal(folder.state, 'ok', `${id} has its folder`);
    if (folder.state === 'ok') assert.deepEqual([folder.manifest.current, folder.version.made_from], ['v1', 'review']);
  }
  assert.deepEqual((await fsp.readdir(materials)).sort(), before, 'every kept file stays, the photo and meetings.md too');
  assert.equal(await fsp.readFile(path.join(materials, 'MQ-2026-0001-a.transcript.md'), 'utf-8'), 'copy a budget');
  assert.match(await history.file('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), /meetings[/\\]MQ-2026-0001[/\\]v1[/\\]/, 'read from its folder');
  assert.equal((await history.detail('MQ-2026-0001')).versions.length, 1);
  assert.deepEqual((await history.search('pilot')).results.map((r) => r.id), ['MQ-2026-0002'], 'found once, not once per copy');

  // Opened again: nothing changes. Released later: the files go, the folders stay as they are.
  await updates.get('CU-2026-0001');
  assert.deepEqual((await fsp.readdir(materials)).sort(), before);
  const folderBefore = await fsp.readFile(path.join(ws, 'meetings', 'MQ-2026-0001', 'meeting.json'), 'utf-8');
  await updates.keepMaterials('CU-2026-0001', false);
  assert.equal(await exists(materials), false, 'released: nothing of it is left in context-updates/');
  assert.equal(await fsp.readFile(path.join(ws, 'meetings', 'MQ-2026-0001', 'meeting.json'), 'utf-8'), folderBefore);
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
});

test('releasing kept files removes only what its folder still holds as listed; a deleted meeting shows none of them', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001', { keep_materials: true });
  await updates.close('CU-2026-0001');
  const materials = path.join(ws, 'context-updates', 'CU-2026-0001', 'materials');
  // Weeks later the folder's copy was edited, and the other one removed: the files in materials/ are the good copies.
  await fsp.writeFile(path.join(v1(ws, 'MQ-2026-0001'), 'MQ-2026-0001-a.transcript.md'), 'edited by hand');
  await fsp.rm(path.join(v1(ws, 'MQ-2026-0002'), 'MQ-2026-0002-b.vtt'));
  await updates.keepMaterials('CU-2026-0001', false);
  assert.deepEqual((await fsp.readdir(materials)).sort(), ['MQ-2026-0001-a.transcript.md', 'MQ-2026-0002-b.vtt'], 'only the copies the folders still hold as listed went');
  assert.equal(await fsp.readFile(path.join(materials, 'MQ-2026-0001-a.transcript.md'), 'utf-8'), 'copy a budget');

  // A meeting deleted while its update keeps its files: its page offers none of them, as opening one refuses.
  const ws2 = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws2, 'CU-2026-0002', { keep_materials: true });
  await updates.close('CU-2026-0002');
  await updates.trashMeeting('CU-2026-0002', 'MQ-2026-0001');
  assert.equal(await exists(path.join(ws2, 'context-updates', 'CU-2026-0002', 'materials', 'MQ-2026-0001-a.vtt')), true, 'the update keeps its original');
  const detail = await history.detail('MQ-2026-0001');
  assert.deepEqual(detail.sources.map((s) => s.state), ['unavailable']);
  await assert.rejects(history.file('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), (err: { statusCode?: number }) => err.statusCode === 410);
});

test('a done update that kept its files before meetings got folders gets them the next time it is opened', async (t) => {
  const ws = await workspace(t);
  await digest(ws, 'CU-2026-0001', { status: 'done', applied_at: '2026-10-28T10:00:00.000Z', keep_materials: true, keep_meeting_text: true, meeting_folders: true });
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false, 'as an earlier version left it');
  await updates.get('CU-2026-0001');
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'ok');
  assert.equal((await readFolder(ws, 'MQ-2026-0002')).state, 'ok');
  assert.equal(await exists(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials', 'MQ-2026-0002-board.png')), true, 'kept files stay');
});

test('a file is placed only with the bytes its update recorded, copied or linked alike', async (t) => {
  const ws = await workspace(t);
  const from = path.join(ws, 'changed.md');
  await fsp.writeFile(from, 'changed fictional text');
  for (const how of ['copy', 'link'] as const) {
    assert.equal(await place(from, path.join(ws, `wrong-${how}.md`), sha('original fictional text'), how), null, `${how}: never relabelled as the recorded text`);
    assert.equal(await place(from, path.join(ws, `right-${how}.md`), sha('changed fictional text'), how), sha('changed fictional text'));
  }
  assert.notEqual((await fsp.stat(path.join(ws, 'right-copy.md'))).ino, (await fsp.stat(from)).ino, 'text is its own copy');

  // A transcript changed in materials/ after the update recorded it: its meeting keeps its text where it was.
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await fsp.writeFile(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials', 'MQ-2026-0001-a.transcript.md'), 'changed after the review');
  await updates.close('CU-2026-0001');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false, 'no folder holds the changed text as the reviewed one');
  assert.equal(await fsp.readFile(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials', 'MQ-2026-0001-a.transcript.md'), 'utf-8'), 'changed after the review', 'left in materials/');
  assert.equal((await readFolder(ws, 'MQ-2026-0002')).state, 'ok', 'the other meeting moves as usual');
});

test('a meeting kept before meeting folders stays in its update and is read there', async (t) => {
  const ws = await workspace(t);
  // Done by an earlier version: meeting text kept, but no meeting_folders.
  await digest(ws, 'CU-2026-0001', { status: 'done', applied_at: '2026-10-28T09:00:00.000Z', keep_meeting_text: true });
  await updates.get('CU-2026-0001');
  assert.equal(await exists(path.join(ws, 'meetings')), false, 'nothing is moved by reading it');
  assert.ok(await exists(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials', 'MQ-2026-0001-a.vtt')));
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
  assert.match((await resolveMeeting('MQ-2026-0001')).sources[0]!.path, /^context-updates\/CU-2026-0001\/materials\//);
});

test('a move that stopped half way is finished by the next read, and a draft is never read as a meeting', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');
  // As if the dashboard stopped after the folder was renamed into place, before materials/ was cleaned up.
  const materials = path.join(ws, 'context-updates', 'CU-2026-0001', 'materials');
  await fsp.mkdir(materials, { recursive: true });
  await fsp.writeFile(path.join(materials, 'MQ-2026-0001-a.vtt'), A);
  // And a draft of another move that never finished.
  await fsp.mkdir(path.join(ws, 'meetings', '.MQ-2026-0001.0000.draft', 'v1'), { recursive: true });
  await fsp.writeFile(path.join(ws, 'meetings', '.MQ-2026-0001.0000.draft', 'v1', 'MQ-2026-0001-a.vtt'), 'not this');

  await updates.get('CU-2026-0001');
  assert.equal(await exists(path.join(materials, 'MQ-2026-0001-a.vtt')), false, 'the folder already holds it, so the copy here goes');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
  assert.deepEqual((await history.list()).map((m) => m.id).sort(), ['MQ-2026-0001', 'MQ-2026-0002']);
});

test('a folder of another update, or a damaged one, is never used: the text stays in the update', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  // Someone else's folder under the first meeting's id, and a damaged one under the second's.
  await fsp.mkdir(v1(ws, 'MQ-2026-0001'), { recursive: true });
  await fsp.writeFile(v1(ws, 'MQ-2026-0001') + '/MQ-2026-0001-a.vtt', 'other text');
  const other = { schema: 1, id: 'MQ-2026-0001', update_id: 'CU-2026-0009', current: 'v1', versions: [{ id: 'v1', at: '2026-10-01T00:00:00.000Z', made_from: 'review', files: [{ name: 'MQ-2026-0001-a.vtt', sha256: sha('other text') }] }] };
  await fsp.writeFile(path.join(ws, 'meetings', 'MQ-2026-0001', 'meeting.json'), JSON.stringify(other));
  await fsp.mkdir(path.join(ws, 'meetings', 'MQ-2026-0002'), { recursive: true });
  await fsp.writeFile(path.join(ws, 'meetings', 'MQ-2026-0002', 'meeting.json'), '{ not json');

  await updates.close('CU-2026-0001');
  const materials = path.join(ws, 'context-updates', 'CU-2026-0001', 'materials');
  assert.deepEqual((await fsp.readdir(materials)).sort(), ['MQ-2026-0001-a.transcript.md', 'MQ-2026-0001-a.vtt', 'MQ-2026-0002-b.transcript.md', 'MQ-2026-0002-b.vtt'], 'kept as before');
  assert.equal(await fsp.readFile(v1(ws, 'MQ-2026-0001') + '/MQ-2026-0001-a.vtt', 'utf-8'), 'other text', 'the other folder is left as it is');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget', 'read from the update, never from the other folder');
  assert.equal(await history.text('MQ-2026-0002', 'MQ-2026-0002-b.vtt'), 'copy b pilot');
});

test('a version or recordings folder that is a link is never read as the meeting\'s, current or older', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');
  const dir = path.join(ws, 'meetings', 'MQ-2026-0001');
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-outside-'));
  t.after(() => fsp.rm(outside, { recursive: true, force: true }));
  await fsp.writeFile(path.join(outside, 'MQ-2026-0001-a.transcript.md'), 'FICTIONAL OUTSIDE MARKER');
  await fsp.writeFile(path.join(outside, 'MQ-2026-0001-a.vtt'), 'FICTIONAL OUTSIDE MARKER');
  const swap = async (sub: string) => {
    await fsp.rename(path.join(dir, sub), path.join(ws, `saved-${sub}`));
    // A junction on Windows, which needs no extra rights; a plain folder link elsewhere.
    await fsp.symlink(outside, path.join(dir, sub), 'junction');
    return async () => { await fsp.unlink(path.join(dir, sub)); await fsp.rename(path.join(ws, `saved-${sub}`), path.join(dir, sub)); };
  };

  const back = await swap('v1');
  const folder = await readFolder(ws, 'MQ-2026-0001');
  assert.deepEqual([folder.state, folder.state === 'damaged' && folder.reason], ['damaged', 'its v1 folder is a link, or not a folder']);
  await assert.rejects(history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'));
  await back();
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');

  // An older version, not the current one, and the recordings folder: the same.
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'meeting.json'), 'utf-8'));
  await fsp.cp(path.join(dir, 'v1'), path.join(dir, 'v2'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'meeting.json'), JSON.stringify({ ...manifest, current: 'v2', versions: [...manifest.versions, { ...manifest.versions[0], id: 'v2' }] }));
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'ok');
  const older = await swap('v1');
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'damaged');
  await older();
  const audio = await swap('audio');
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'damaged');
  await audio();
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'ok');
});

test('a task pinned before the review follows its meeting\'s text into the folder by its bytes', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  const before = await resolveMeeting('MQ-2026-0001');
  await updates.close('CU-2026-0001');
  const after = await resolveMeeting('MQ-2026-0001');
  assert.deepEqual(before.sources.map((s) => s.sha256), after.sources.map((s) => s.sha256), 'the same bytes');
  assert.match(before.sources[0]!.path, /^context-updates\/CU-2026-0001\/materials\//);
  assert.match(after.sources[0]!.path, /^meetings\/MQ-2026-0001\/v1\//);
});

test('a correction started after the move pins the meeting\'s folder, and its speakers can still be corrected', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await change(ws, 'CU-2026-0001', (d) => {
    const r = (d['meeting_records'] as Record<string, unknown>[])[0]!;
    r['speakers'] = [{ label: 'Speaker 1', source: 'MQ-2026-0001-a.vtt', person: { name: 'Jane Doe' }, reason: 'Named in the call.' }];
  });
  const revision = (await updates.get('CU-2026-0001')).meeting_records[0]!.revision;
  await updates.saveMeetingRecords('CU-2026-0001', { 'M-01': { confirmation: 'confirmed', revision } });
  await updates.close('CU-2026-0001');
  assert.ok(await exists(v1(ws, 'MQ-2026-0001')));

  const started = await startCorrection('MQ-2026-0001');
  const env = started.correction!;
  assert.deepEqual(env.sources.map((s) => s.path).sort(), ['meetings/MQ-2026-0001/v1/MQ-2026-0001-a.transcript.md']);
  // The analysis renames the speaker: the review checks the original transcript where it is kept now.
  const base = (await updates.get('CU-2026-0001')).meeting_records[0]!;
  await change(ws, started.id, (d) => {
    d['status'] = 'in_review';
    d['analyzed_at'] = new Date().toISOString();
    d['meeting_records'] = [{
      id: base.id, title: base.title, meeting_date: base.meeting_date, meeting: env.meeting, source: base.source, amends: env.base,
      attendees: base.attendees, decisions: base.decisions, open_questions: base.open_questions, action_items: [],
      speakers: [{ label: 'Speaker 1', source: 'MQ-2026-0001-a.vtt', person: { name: 'Jane Do' }, reason: 'Spelled as in the call.' }],
      corrections: [{ field: 'speakers', before: 'Jane Doe', after: 'Jane Do', reason: 'Spelled as in the call.', sure: true }],
    }];
  });
  const review = (await updates.get(started.id)).correction_review!;
  assert.ok(!review.blocked.some((b) => /not one of this meeting's files/.test(b)), review.blocked.join('; '));
});

test('deleting one meeting moves its whole folder to the trash; restoring puts it back; deleting the update takes the folders too', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');

  await history.remove('MQ-2026-0001');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false);
  const [entry] = await fsp.readdir(trashDir(ws));
  assert.match(entry!, /-MQ-2026-0001$/);
  assert.deepEqual((await fsp.readdir(path.join(trashDir(ws), entry!, 'v1'))).sort(), ['MQ-2026-0001-a.transcript.md', 'MQ-2026-0001-a.vtt']);
  assert.equal((await history.detail('MQ-2026-0001')).sources[0]!.state, 'unavailable');
  await assert.rejects(history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), (err: { statusCode?: number }) => err.statusCode === 410);

  // A folder of that meeting there again: restoring would overwrite it, so nothing is restored.
  await fsp.mkdir(path.join(ws, 'meetings', 'MQ-2026-0001'));
  await assert.rejects(history.restore('MQ-2026-0001'), (err: { statusCode?: number }) => err.statusCode === 409);
  await fsp.rmdir(path.join(ws, 'meetings', 'MQ-2026-0001'));
  await history.restore('MQ-2026-0001');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
  assert.deepEqual(await fsp.readdir(trashDir(ws)), []);

  await updates.remove('CU-2026-0001');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false);
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0002')), false);
  const trashed = await fsp.readdir(trashDir(ws));
  assert.ok(trashed.some((n) => n.endsWith('-MQ-2026-0001')) && trashed.some((n) => n.endsWith('-MQ-2026-0002')) && trashed.some((n) => n.endsWith('-CU-2026-0001')));
});

test('deleting a meeting writes its restore note before anything moves, and a failed move is undone', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');
  const folder = path.join(ws, 'meetings', 'MQ-2026-0001');
  const notes = async () => ((parseMarkdown(await fsp.readFile(path.join(ws, 'context-updates', 'CU-2026-0001', 'update.md'), 'utf-8')).data as Record<string, unknown>)['deleted_meetings'] ?? []) as { trash: string }[];

  // The note cannot be written: nothing moves.
  // Every instance's writer: the history deletes through its own instance of the service.
  const service = ContextUpdateService.prototype as unknown as { write: (...args: unknown[]) => Promise<void> };
  const write = service.write;
  service.write = async () => { throw new Error('Fictional write failure'); };
  try {
    await assert.rejects(history.remove('MQ-2026-0001'), /Fictional write failure/);
  } finally {
    service.write = write;
  }
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'ok', 'still in its folder');
  assert.deepEqual(await fsp.readdir(trashDir(ws)), []);

  // The move fails after the note was written: the note goes again and the folder stays.
  await fsp.rm(trashDir(ws), { recursive: true });
  await fsp.writeFile(trashDir(ws), 'not a folder');
  await assert.rejects(history.remove('MQ-2026-0001'));
  assert.deepEqual(await notes(), []);
  assert.equal((await readFolder(ws, 'MQ-2026-0001')).state, 'ok');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
  await fsp.rm(trashDir(ws));
  await fsp.mkdir(trashDir(ws));

  // Moved: the note names the very trash entry.
  await history.remove('MQ-2026-0001');
  const [entry] = await fsp.readdir(trashDir(ws));
  assert.deepEqual((await notes()).map((n) => n.trash), [entry]);
  assert.equal(await exists(folder), false);
  await history.restore('MQ-2026-0001');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
});

test('a meeting whose move to the trash stopped after its note is restored, never deleted for good, and can be deleted again', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');
  // As a crash between the note and the move leaves it: the note names an entry that was never made.
  const trash = `${new Date('2026-10-29T10:00:00.000Z').toISOString().replace(/[:.]/g, '-')}-00000000-0000-4000-8000-000000000001-MQ-2026-0001`;
  await change(ws, 'CU-2026-0001', (d) => { d['deleted_meetings'] = [{ meeting: 'MQ-2026-0001', at: '2026-10-29T10:00:00.000Z', files: ['MQ-2026-0001-a.vtt'], trash, by: 'user', folder: true }]; });
  assert.equal((await history.list()).find((m) => m.id === 'MQ-2026-0001')!.deleted?.in_trash, true, 'shown as deleted, with Restore');

  await history.purge('MQ-2026-0001');
  assert.equal((await history.list()).find((m) => m.id === 'MQ-2026-0001')!.deleted, null, 'deleting for good what never reached the trash restores it instead');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');

  await change(ws, 'CU-2026-0001', (d) => { d['deleted_meetings'] = [{ meeting: 'MQ-2026-0001', at: '2026-10-29T10:00:00.000Z', files: ['MQ-2026-0001-a.vtt'], trash, by: 'user', folder: true }]; });
  await history.restore('MQ-2026-0001');
  assert.equal(await history.text('MQ-2026-0001', 'MQ-2026-0001-a.vtt'), 'copy a budget');
  await history.remove('MQ-2026-0001');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false, 'and it can be deleted again');
});

test('a meeting kept in its update\'s materials whose files moved halfway is restored whole', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001');
  await updates.close('CU-2026-0001');
  // Kept before meeting folders: its text is in materials/, and goes to the trash file by file.
  const materials = path.join(ws, 'context-updates', 'CU-2026-0001', 'materials');
  await fsp.mkdir(materials, { recursive: true });
  for (const name of await fsp.readdir(v1(ws, 'MQ-2026-0001'))) await fsp.copyFile(path.join(v1(ws, 'MQ-2026-0001'), name), path.join(materials, name));
  await fsp.rm(path.join(ws, 'meetings', 'MQ-2026-0001'), { recursive: true });
  // One file reached the trash entry, the other did not: a crash in the middle of the move.
  const trash = `${new Date('2026-10-29T10:00:00.000Z').toISOString().replace(/[:.]/g, '-')}-00000000-0000-4000-8000-000000000002-CU-2026-0001-MQ-2026-0001`;
  await fsp.mkdir(path.join(trashDir(ws), trash));
  await fsp.rename(path.join(materials, 'MQ-2026-0001-a.vtt'), path.join(trashDir(ws), trash, 'MQ-2026-0001-a.vtt'));
  const key = (await history.list()).find((m) => m.id === 'MQ-2026-0001')!;
  assert.ok(key);
  await change(ws, 'CU-2026-0001', (d) => { d['deleted_meetings'] = [{ meeting: 'MQ-2026-0001', at: '2026-10-29T10:00:00.000Z', files: ['MQ-2026-0001-a.vtt', 'MQ-2026-0001-a.transcript.md'], trash, by: 'user' }]; });

  await history.restore('MQ-2026-0001');
  assert.deepEqual((await fsp.readdir(materials)).filter((n) => n.startsWith('MQ-2026-0001')).sort(), ['MQ-2026-0001-a.transcript.md', 'MQ-2026-0001-a.vtt']);
  assert.deepEqual(await fsp.readdir(trashDir(ws)), []);
});

test('System cleanup moves old meetings\' folders to the trash, and removes the update only once they are gone', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  await digest(ws, 'CU-2026-0001', { created_at: '2026-01-05T00:00:00.000Z' });
  await updates.close('CU-2026-0001');
  // Only the first one's record was confirmed? No: neither is, so the update can go once its meetings have.
  const now = new Date('2027-05-01T12:00:00');
  const settings = parseSettings({ rules: { context_updates: { enabled: true, older_than_days: 1 } } }, await cleanup.readSettings());
  const plan = await cleanup.plan(settings, now);
  assert.deepEqual(plan.items.filter((i) => i.type === 'meetings').map((i) => i.id).sort(), ['MQ-2026-0001', 'MQ-2026-0002']);
  assert.ok(!plan.items.some((i) => i.type === 'context_updates'), 'it waits while its meetings keep text in their folders');

  await cleanup.update({ rules: { context_updates: { enabled: true, older_than_days: 1 } } });
  assert.equal((await cleanup.runNow(now)).status, 'ok');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false, 'moved to the trash, whole');
  const later = new Date(now.getTime() + (MEETING_TRASH_DAYS + 1) * 86_400_000);
  await cleanup.runNow(later);
  await cleanup.runNow(later);
  assert.equal(await exists(path.join(ws, 'context-updates', 'CU-2026-0001')), false, 'then the update goes');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0001')), false, 'and no folder of it is left');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0002')), false);
});

/** A digest of one recorded meeting made with Keep recordings on: its audio, its transcript, and a photo. */
async function recordedDigest(ws: string, id: string, extra: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(ws, 'context-updates', id);
  const wav = 'RIFF fictional audio';
  const transcript = '# Fictional recorded call\n\nSpeaker 1: Ask Dual Lane for a quote.\n';
  const files: Record<string, string> = { 'meetings.md': '# Meetings', 'MQ-2026-0003-call.wav': wav, 'MQ-2026-0003-call.transcript.md': transcript, 'MQ-2026-0003-photo.png': 'png' };
  await fsp.mkdir(path.join(dir, 'materials'), { recursive: true });
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(dir, 'materials', name), content);
  await fsp.writeFile(path.join(dir, 'update.md'), stringifyMarkdown('', {
    schema_version: '1.0', id, type: 'context-update', title: `Fictional ${id}`, status: 'in_review', source_date: '2026-10-27',
    created_at: '2026-10-27T18:00:00.000Z', updated_at: '2026-10-28T09:00:00.000Z', origin: 'meetings', kind: 'daily-digest', keep_recordings: true,
    materials: Object.keys(files).map((name) => ({ name, size: 1, type: 'text/plain' })),
    digest_meetings: [{
      id: 'MQ-2026-0003', title: 'Recorded call', meeting_date: '2026-10-27',
      files: [{ source: 'call.wav', file: 'MQ-2026-0003-call.wav', sha256: sha(wav) }, { source: 'photo.png', file: 'MQ-2026-0003-photo.png', sha256: sha('png') }],
      recordings: [{ source: 'call.wav', source_sha256: sha(wav), transcript: 'MQ-2026-0003-call.transcript.md', transcript_sha256: sha(transcript), complete: true, file: 'MQ-2026-0003-call.wav' }],
    }],
    transcripts: [{ file: 'MQ-2026-0003-call.transcript.md', source: 'MQ-2026-0003-call.wav', source_sha256: sha(wav), sha256: sha(transcript), complete: true, kind: 'audio' }],
    meeting_records: [{ id: 'M-01', title: 'Recorded call', meeting_date: '2026-10-27', meeting: 'MQ-2026-0003', source: 'MQ-2026-0003-call.transcript.md', attendees: [{ name: 'Jane Doe' }], decisions: [] }],
    ...extra,
  }));
}

test('with Keep recordings, a reviewed meeting\'s recording moves to its folder with its transcript, and nothing else is kept', async (t) => {
  const ws = await workspace(t);
  // The user never chose to keep meeting text: kept recordings keep their meeting's text anyway, as kept materials did.
  await recordedDigest(ws, 'CU-2026-0001');
  const done = await updates.close('CU-2026-0001');
  assert.deepEqual([done.keep_meeting_text, done.meeting_folders, done.keep_materials], [true, true, false], 'the apply command leaves materials/ alone');
  assert.equal(await exists(path.join(ws, 'context-updates', 'CU-2026-0001', 'materials')), false, 'no photo, no meetings.md left behind');
  assert.deepEqual(await fsp.readdir(path.join(ws, 'meetings', 'MQ-2026-0003', 'audio')), ['MQ-2026-0003-call.wav']);
  assert.deepEqual(await fsp.readdir(v1(ws, 'MQ-2026-0003')), ['MQ-2026-0003-call.transcript.md']);
  const folder = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(folder.state === 'ok' && folder.manifest.audio[0]!.sha256 === sha('RIFF fictional audio'));

  const detail = await history.detail('MQ-2026-0003');
  const call = detail.sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([call.kind, call.state, call.playable, call.readable], ['recording', 'present', true, true]);
  assert.match(await history.audio('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /meetings[/\\]MQ-2026-0003[/\\]audio[/\\]MQ-2026-0003-call\.wav$/);
  assert.match(await history.text('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /Dual Lane/, 'read through its transcript');
});

test('only a recording its folder holds offers Transcribe again; one played from its update says why, and opening reads no audio', async (t) => {
  const ws = await workspace(t);
  await cleanup.update({ meetings: { keep_text: true } });
  // Kept files but not Keep recordings: the audio plays from the update, its text has a folder.
  await recordedDigest(ws, 'CU-2026-0001', { keep_recordings: false, keep_materials: true });
  await updates.close('CU-2026-0001');
  const only = (await history.detail('MQ-2026-0003')).sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([only.playable, only.retranscribable], [true, false]);
  const listed = (await history.list()).find((m) => m.id === 'MQ-2026-0003')!;
  assert.equal(listed.update.keeps_files, true, 'so deleting it can say its update keeps a copy');

  const ws2 = await workspace(t);
  await recordedDigest(ws2, 'CU-2026-0002');
  await updates.close('CU-2026-0002');
  const call = (await history.detail('MQ-2026-0003')).sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([call.playable, call.retranscribable], [true, true]);
  // Released and moved: opening the meeting again reads none of its recording to check it.
  const reads: string[] = [];
  const original = fs.createReadStream;
  const spy = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof fs.createReadStream>) => { reads.push(String(args[0])); return original(...args); });
  await history.detail('MQ-2026-0003');
  await history.detail('MQ-2026-0003');
  spy.mock.restore();
  assert.deepEqual(reads.filter((r) => r.endsWith('.wav')), []);
});

test('the Meetings rule removes a kept recording with its meeting; a digest kept before stays as it was', async (t) => {
  const ws = await workspace(t);
  await recordedDigest(ws, 'CU-2026-0001', { created_at: '2026-01-05T00:00:00.000Z' });
  await updates.close('CU-2026-0001');
  // Kept by an earlier version: keep_materials, everything in the update, never removed by the Meetings rule.
  await digest(ws, 'CU-2026-0002', { status: 'done', applied_at: '2026-01-06T00:00:00.000Z', created_at: '2026-01-05T00:00:00.000Z', keep_materials: true });

  const now = new Date('2027-05-01T12:00:00');
  const plan = await cleanup.plan(await cleanup.readSettings(), now);
  assert.deepEqual(plan.items.filter((i) => i.type === 'meetings').map((i) => i.id), ['MQ-2026-0003']);
  assert.equal((await cleanup.runNow(now)).status, 'ok');
  assert.equal(await exists(path.join(ws, 'meetings', 'MQ-2026-0003')), false, 'recording and transcript went to the trash together');
  assert.equal((await history.detail('MQ-2026-0003')).sources.find((s) => s.name === 'call.wav')!.state, 'unavailable');
  assert.ok(await exists(path.join(ws, 'context-updates', 'CU-2026-0002', 'materials', 'MQ-2026-0001-a.vtt')));
});
