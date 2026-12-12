import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { ContextUpdateService, withCorrectionsLock } from '../src/services/contextUpdateService';
import { MeetingHistoryService } from '../src/services/meetingHistoryService';
import { checkSelectionForMeeting, resolveMeeting, type MeetingSelection } from '../src/services/meetingSources';
import { readFolder } from '../src/services/meetingFolder';
import { enableLegacyUpgrades, MAX_FAILURES, nudgedMeetings, RETRY_MS, runningLegacyUpgrades, setLegacyUpgradeDefaults, upgradeLegacyMeetings } from '../src/services/legacyMeetingUpgrade';
import { copyFits, spareBytes, type DiskReader } from '../src/utils/diskSpace';
import { parseMarkdown, stringifyMarkdown } from '../src/utils/markdown';

/**
 * Meetings kept before meeting folders get their own folder from a background job, never from opening them. All data
 * is fictional; the disk is injected, so no test depends on the host's free space.
 */

async function workspace(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-legacy-upgrade-'));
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
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const GB = 1024 ** 3;
const roomy: DiskReader = async () => ({ free: 500 * GB, total: 1000 * GB });
const full: DiskReader = async () => ({ free: 3 * GB, total: 100 * GB });
const clock = (iso: string) => () => new Date(iso);
const run = (disk: DiskReader = roomy, at = '2026-12-01T10:00:00.000Z') => upgradeLegacyMeetings({ disk, now: clock(at), pause: async () => {} });

const WAV = 'RIFF fictional recorded audio';
const CALL = '[00:00:00 → 00:00:05] Speaker 1\n  Ask Dual Lane for a quote.\n\n[00:00:05 → 00:00:09] Speaker 2\n  Fictional words back.\n';
const SYNC = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Taro Yamada>Pilot on track.</v>\n';
const AGENDA = '# Fictional agenda shared by both meetings';
const ID = 'CU-2026-0001';
const materials = (ws: string) => path.join(ws, 'context-updates', ID, 'materials');

/**
 * A digest done by an earlier version, with its files kept and no meeting folders: MQ-2026-0003, a recording with
 * numbered speaker turns and a name given in the queue; MQ-2026-0004, an uploaded transcript. One agenda file belongs
 * to both.
 */
async function legacyDigest(ws: string, extra: Record<string, unknown> = {}): Promise<void> {
  const files: Record<string, string> = {
    'MQ-2026-0003-call.wav': WAV, 'MQ-2026-0003-call.transcript.md': CALL, 'MQ-2026-0004-sync.vtt': SYNC, 'agenda.md': AGENDA,
  };
  await fsp.mkdir(materials(ws), { recursive: true });
  for (const [name, content] of Object.entries(files)) await fsp.writeFile(path.join(materials(ws), name), content);
  await fsp.writeFile(path.join(ws, 'context-updates', ID, 'update.md'), stringifyMarkdown('', {
    schema_version: '1.0', id: ID, type: 'context-update', title: 'Fictional digest', status: 'done', source_date: '2026-10-27',
    created_at: '2026-10-27T18:00:00.000Z', updated_at: '2026-10-28T09:00:00.000Z', applied_at: '2026-10-28T09:00:00.000Z',
    origin: 'meetings', kind: 'daily-digest', keep_materials: true, keep_meeting_text: true,
    materials: Object.keys(files).map((name) => ({ name, size: 1, type: 'text/plain' })),
    digest_meetings: [
      {
        id: 'MQ-2026-0003', title: 'Recorded call', meeting_date: '2026-10-27',
        files: [{ source: 'call.wav', file: 'MQ-2026-0003-call.wav', sha256: sha(WAV) }, { source: 'agenda.md', file: 'agenda.md', sha256: sha(AGENDA) }],
        recordings: [{ source: 'call.wav', source_sha256: sha(WAV), transcript: 'MQ-2026-0003-call.transcript.md', transcript_sha256: sha(CALL), complete: true, file: 'MQ-2026-0003-call.wav', speaker_names: [{ label: 'Speaker 1', name: 'Jane Doe' }] }],
      },
      {
        id: 'MQ-2026-0004', title: 'Pilot sync', meeting_date: '2026-10-27',
        files: [{ source: 'sync.vtt', file: 'MQ-2026-0004-sync.vtt', sha256: sha(SYNC) }, { source: 'agenda.md', file: 'agenda.md', sha256: sha(AGENDA) }],
      },
    ],
    transcripts: [{ file: 'MQ-2026-0003-call.transcript.md', source: 'MQ-2026-0003-call.wav', source_sha256: sha(WAV), sha256: sha(CALL), complete: true, kind: 'audio' }],
    meeting_records: [
      { id: 'M-01', title: 'Recorded call', meeting_date: '2026-10-27', meeting: 'MQ-2026-0003', source: 'MQ-2026-0003-call.transcript.md', attendees: [{ name: 'Jane Doe' }], decisions: [] },
      { id: 'M-02', title: 'Pilot sync', meeting_date: '2026-10-27', meeting: 'MQ-2026-0004', source: 'MQ-2026-0004-sync.vtt', attendees: [{ name: 'Taro Yamada' }], decisions: [] },
    ],
    ...extra,
  }));
}

/** Every file of the update's materials with its bytes' hash: what an upgrade must never change. */
async function snapshot(ws: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await fsp.readdir(materials(ws))).sort()) out.push(`${name} ${sha(await fsp.readFile(path.join(materials(ws), name), 'utf-8'))}`);
  return out;
}

async function upgradesOf(ws: string): Promise<{ meeting: string; result: string; skipped: { name: string; reason: string }[] }[]> {
  const data = parseMarkdown(await fsp.readFile(path.join(ws, 'context-updates', ID, 'update.md'), 'utf-8')).data as Record<string, unknown>;
  return (data['meeting_upgrades'] as never) ?? [];
}

async function editUpdate(ws: string, fn: (d: Record<string, unknown>) => void): Promise<void> {
  const file = path.join(ws, 'context-updates', ID, 'update.md');
  const parsed = parseMarkdown(await fsp.readFile(file, 'utf-8'));
  fn(parsed.data as Record<string, unknown>);
  await fsp.writeFile(file, stringifyMarkdown(parsed.content, parsed.data));
}

const exists = (p: string) => fsp.lstat(p).then(() => true, () => false);
const folderOf = (ws: string, id: string) => path.join(ws, 'meetings', id);

test('opening an older meeting copies nothing: it says it is getting ready and asks the job to do it next', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const before = await snapshot(ws);
  const reads: string[] = [];
  const original = fs.createReadStream;
  const spy = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof fs.createReadStream>) => { reads.push(String(args[0])); return original(...args); });
  const first = await history.detail('MQ-2026-0003');
  await history.detail('MQ-2026-0003');
  spy.mock.restore();
  assert.deepEqual(first.upgrade, { state: 'pending' });
  assert.equal(nudgedMeetings()[0], 'MQ-2026-0003', 'the job does this meeting next');
  assert.equal(await exists(path.join(ws, 'meetings')), false, 'no folder, no draft');
  assert.deepEqual(reads.filter((r) => r.endsWith('.wav')), [], 'its recording is never read');
  assert.deepEqual(await snapshot(ws), before);
  // Meanwhile the old reader works as before.
  assert.match(await history.text('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /Dual Lane/);
  const call = first.sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([call.playable, call.retranscribable, first.versions.length], [true, false, 0]);
});

test('the job upgrades each older meeting once, from copies of its own verified files, and leaves the update as it was', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const before = await snapshot(ws);
  // Pinned for a task while the meeting was still read from its update.
  const resolved = await resolveMeeting('MQ-2026-0003');
  const pinned = { ...resolved, sources: resolved.sources.filter((s) => s.path.endsWith('call.transcript.md')) };
  assert.deepEqual(pinned.sources.map((s) => s.path), ['context-updates/CU-2026-0001/materials/MQ-2026-0003-call.transcript.md']);

  const results = await run();
  assert.deepEqual(results.map((r) => [r.meeting, r.result]).sort(), [['MQ-2026-0003', 'installed'], ['MQ-2026-0004', 'installed']]);
  assert.deepEqual(await snapshot(ws), before, 'nothing in the update was changed, moved or removed');

  const call = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(call.state === 'ok');
  assert.deepEqual(call.version.files, [{ name: 'MQ-2026-0003-call.transcript.md', sha256: sha(CALL) }], 'the shared agenda is not its alone');
  assert.deepEqual(call.manifest.audio, [{ name: 'MQ-2026-0003-call.wav', sha256: sha(WAV) }]);
  assert.notEqual((await fsp.stat(path.join(call.audioDir, 'MQ-2026-0003-call.wav'))).ino, (await fsp.stat(path.join(materials(ws), 'MQ-2026-0003-call.wav'))).ino, 'a copy, never a link');
  assert.deepEqual(call.manifest.migration, {
    update_id: ID, meeting: 'MQ-2026-0003', at: '2026-12-01T10:00:00.000Z',
    sources: [{ name: 'MQ-2026-0003-call.transcript.md', sha256: sha(CALL) }, { name: 'MQ-2026-0003-call.wav', sha256: sha(WAV) }],
    skipped: [{ name: 'agenda.md', reason: 'shared' }],
  });
  const sync = await readFolder(ws, 'MQ-2026-0004');
  assert.ok(sync.state === 'ok');
  assert.deepEqual(sync.version.files.map((f) => f.name), ['MQ-2026-0004-sync.vtt']);
  assert.deepEqual((await upgradesOf(ws)).map((u) => [u.meeting, u.result]), [['MQ-2026-0003', 'installed'], ['MQ-2026-0004', 'installed']]);
  const data = parseMarkdown(await fsp.readFile(path.join(ws, 'context-updates', ID, 'update.md'), 'utf-8')).data as Record<string, unknown>;
  assert.equal(data['meeting_folders'], undefined, 'never set for the whole update: opening a sibling converts or releases nothing');

  // Run again: nothing to do, nothing rewritten.
  const manifest = await fsp.readFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'meeting.json'), 'utf-8');
  assert.deepEqual(await run(), []);
  assert.equal(await fsp.readFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'meeting.json'), 'utf-8'), manifest);
  assert.deepEqual((await fsp.readdir(path.join(ws, 'meetings'))).sort(), ['MQ-2026-0003', 'MQ-2026-0004'], 'no draft left behind');

  // The pin still resolves: its old path is still there with its bytes, and the meeting still holds them.
  assert.equal(sha(await fsp.readFile(path.join(ws, pinned.sources[0]!.path), 'utf-8')), pinned.sources[0]!.sha256);
  const selection: MeetingSelection = { id: 'S-001', at: '2026-11-01T00:00:00.000Z', meetings: [pinned], problems: [] };
  const check = await checkSelectionForMeeting(selection, 'MQ-2026-0003', await resolveMeeting('MQ-2026-0003'));
  assert.deepEqual(check.sources.map((s) => [s.path, s.state]), [[pinned.sources[0]!.path, 'ok']]);

  // The shared file stays readable from the update for both meetings, and says why it was left there.
  for (const id of ['MQ-2026-0003', 'MQ-2026-0004']) {
    const detail = await history.detail(id);
    assert.deepEqual(detail.upgrade, { state: 'done', problem: null, skipped: [{ file: 'agenda.md', kind: 'notes', reason: 'shared' }] });
    assert.equal(detail.sources.find((s) => s.file === 'agenda.md')!.state, 'present');
    assert.equal(await history.text(id, 'agenda.md'), AGENDA);
  }
});

test('after the upgrade, the controls follow the bytes that survived', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  await run();
  const detail = await history.detail('MQ-2026-0003');
  const call = detail.sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([call.playable, call.retranscribable, call.readable], [true, true, true], 'its own copy: Play and Transcribe again');
  assert.deepEqual(detail.versions.map((v) => [v.id, v.made_from, v.current]), [['v1', 'review', true]]);
  // Names for that recording, from what the queue saved; no clean stretches survived, so no voice to remember yet.
  assert.equal(detail.originals.length, 1);
  const o = detail.originals[0]!;
  assert.deepEqual([o.recording, o.audio, o.audio_kept, o.timings], ['call.wav', 'MQ-2026-0003-call.wav', true, false]);
  assert.deepEqual(o.labels.map((l) => [l.label, l.can_remember]), [['Speaker 1', false], ['Speaker 2', false]]);
  assert.deepEqual(o.names, [{ label: 'Speaker 1', name: 'Jane Doe' }]);
  // An uploaded transcript alone: read from its folder, no recording, nothing to name.
  const sync = await history.detail('MQ-2026-0004');
  assert.deepEqual([sync.versions.length, sync.originals.length, sync.sources.some((s) => s.retranscribable)], [1, 0, false]);
  assert.match(await history.file('MQ-2026-0004', 'MQ-2026-0004-sync.vtt'), /meetings[/\\]MQ-2026-0004[/\\]v1[/\\]/);
});

test('with too little free disk space, only the text is upgraded, and the recording says why', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  assert.deepEqual((await run(full)).find((r) => r.meeting === 'MQ-2026-0003')?.result, 'installed');
  const call = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(call.state === 'ok');
  assert.deepEqual([call.version.files.map((f) => f.name), call.manifest.audio], [['MQ-2026-0003-call.transcript.md'], []]);
  assert.equal(await exists(path.join(call.audioDir, 'MQ-2026-0003-call.wav')), false);
  const detail = await history.detail('MQ-2026-0003');
  assert.deepEqual(detail.upgrade, { state: 'done', problem: null, skipped: [{ file: 'agenda.md', kind: 'notes', reason: 'shared' }, { file: 'MQ-2026-0003-call.wav', kind: 'recording', reason: 'no_room' }] });
  const wav = detail.sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([wav.playable, wav.retranscribable], [true, false], 'still plays from its update; no Transcribe again without its own copy');
  // Its transcript can still be named: tied to the recording the queue saved, even without the audio here.
  assert.deepEqual(detail.originals.map((o) => [o.recording, o.audio_kept]), [['call.wav', false]]);
});

test('a transcript changed since review is left as it was, and says so', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const changed = SYNC.replace('Pilot on track.', 'Changed after the review.');
  await fsp.writeFile(path.join(materials(ws), 'MQ-2026-0004-sync.vtt'), changed);
  const results = await run();
  assert.deepEqual(results.find((r) => r.meeting === 'MQ-2026-0004'), {
    meeting: 'MQ-2026-0004', update_id: ID, result: 'nothing',
    skipped: [{ name: 'MQ-2026-0004-sync.vtt', reason: 'changed' }, { name: 'agenda.md', reason: 'shared' }],
  });
  assert.equal(await exists(folderOf(ws, 'MQ-2026-0004')), false, 'never an empty meeting, nor the changed text as the reviewed one');
  const detail = await history.detail('MQ-2026-0004');
  assert.equal(detail.upgrade?.state, 'done');
  assert.ok(detail.upgrade?.state === 'done' && detail.upgrade.skipped.some((s) => s.file === 'MQ-2026-0004-sync.vtt' && s.reason === 'changed'));
  assert.match(await history.text('MQ-2026-0004', 'MQ-2026-0004-sync.vtt'), /Changed after the review/, 'the old reader still reads it');
  assert.deepEqual(await run(), [], 'tried once');
});

test('a hash recorded twice with different values, or a recording no transcript names, is not trusted', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  await editUpdate(ws, (d) => {
    const meetings = d['digest_meetings'] as { files: { file: string; sha256: string }[]; recordings?: unknown[] }[];
    meetings[1]!.files.push({ file: 'MQ-2026-0004-sync.vtt', sha256: sha('another reviewed text') } as never);
    delete meetings[0]!.recordings;
    d['transcripts'] = [];
  });
  const results = await run();
  assert.deepEqual(results.find((r) => r.meeting === 'MQ-2026-0004')?.skipped, [{ name: 'MQ-2026-0004-sync.vtt', reason: 'unverified' }, { name: 'agenda.md', reason: 'shared' }]);
  const call = results.find((r) => r.meeting === 'MQ-2026-0003')!;
  // Without its recording entry the transcript has no recorded hash either: nothing is certain, nothing is installed.
  assert.equal(call.result, 'nothing');
  assert.ok(call.skipped.some((s) => s.name === 'MQ-2026-0003-call.wav' && s.reason === 'unverified'));
});

test('an upgrade interrupted before its folder is in place is tried again; one after is settled by its receipt', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const before = await snapshot(ws);
  // The draft is complete, but the dashboard stops before renaming it into place.
  const rename = fs.promises.rename;
  const spy = t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.MQ-2026-0003.') && String(from).endsWith('.draft')) throw Object.assign(new Error('stopped'), { code: 'EIO' });
    return rename(from, to);
  });
  const first = await run();
  spy.mock.restore();
  assert.equal(first.find((r) => r.meeting === 'MQ-2026-0003')?.result, 'retry');
  assert.equal(await exists(folderOf(ws, 'MQ-2026-0003')), false);
  assert.deepEqual((await fsp.readdir(path.join(ws, 'meetings'))).filter((n) => n.startsWith('.')), [], 'its draft is gone');
  assert.deepEqual((await upgradesOf(ws)).map((u) => u.meeting), ['MQ-2026-0004'], 'nothing recorded for it');
  assert.equal((await history.detail('MQ-2026-0003')).upgrade?.state, 'pending');
  assert.deepEqual(await snapshot(ws), before);

  // Asked again at once (a page polling): it waits for its retry time instead of using up its attempts.
  assert.deepEqual((await run(roomy, '2026-12-01T10:01:00.000Z')).map((r) => [r.meeting, r.result]), [['MQ-2026-0003', 'later']]);
  assert.deepEqual((await run(roomy, '2026-12-01T10:10:00.000Z')).map((r) => [r.meeting, r.result]), [['MQ-2026-0003', 'installed']]);

  // Stopped after the rename, before update.md said so: the receipt and bytes settle it, with no second copy.
  const manifest = await fsp.readFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'meeting.json'), 'utf-8');
  await editUpdate(ws, (d) => { d['meeting_upgrades'] = (d['meeting_upgrades'] as { meeting: string }[]).filter((u) => u.meeting !== 'MQ-2026-0003'); });
  const [again, twice] = await Promise.all([
    updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy }),
    updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy }),
  ]);
  assert.deepEqual([again.result, twice.result].sort(), ['installed', 'waiting'], 'two at once: one settles it, the other finds it done');
  assert.equal(await fsp.readFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'meeting.json'), 'utf-8'), manifest);
  assert.deepEqual((await upgradesOf(ws)).filter((u) => u.meeting === 'MQ-2026-0003').length, 1);

  // A folder that no longer holds what its receipt lists is reported, and left exactly as it is.
  await fsp.writeFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'v1', 'MQ-2026-0003-call.transcript.md'), 'damaged');
  await editUpdate(ws, (d) => { d['meeting_upgrades'] = (d['meeting_upgrades'] as { meeting: string }[]).filter((u) => u.meeting !== 'MQ-2026-0003'); });
  assert.equal((await run()).find((r) => r.meeting === 'MQ-2026-0003')?.result, 'blocked');
  assert.equal(await fsp.readFile(path.join(folderOf(ws, 'MQ-2026-0003'), 'v1', 'MQ-2026-0003-call.transcript.md'), 'utf-8'), 'damaged');
  assert.deepEqual(await snapshot(ws), before, 'the update still holds the reviewed copy');
  // And the reader uses that copy, not the damaged folder.
  assert.match(await history.text('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /Dual Lane/);
  assert.match(await history.file('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /context-updates[/\\]CU-2026-0001[/\\]materials[/\\]/);
  assert.deepEqual((await history.detail('MQ-2026-0003')).upgrade, { state: 'done', problem: 'blocked', skipped: [] });
});

test('a meeting in the trash is left alone until it is restored; a modern update is never touched', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  await history.remove('MQ-2026-0003');
  const results = await run();
  assert.deepEqual(results.map((r) => r.meeting), ['MQ-2026-0004']);
  assert.equal(await exists(folderOf(ws, 'MQ-2026-0003')), false);
  assert.equal((await history.detail('MQ-2026-0003')).upgrade, null, 'a meeting in the trash is not getting ready');

  await history.restore('MQ-2026-0003');
  assert.deepEqual((await run()).map((r) => [r.meeting, r.result]), [['MQ-2026-0003', 'installed']]);

  // Deleted for good: never brought back, even with its files still in the update.
  const ws2 = await workspace(t);
  await legacyDigest(ws2);
  await history.remove('MQ-2026-0003');
  await history.purge('MQ-2026-0003');
  assert.deepEqual((await run()).map((r) => r.meeting), ['MQ-2026-0004']);
  assert.equal(await exists(folderOf(ws2, 'MQ-2026-0003')), false);

  // An update with meeting folders already has its own way: the job lists nothing of it.
  const ws3 = await workspace(t);
  await legacyDigest(ws3, { meeting_folders: true });
  assert.deepEqual(await updates.legacyMeetings(), []);
});

test('the free space rule keeps room to spare and takes at most a quarter of what is free', () => {
  assert.equal(spareBytes(20 * GB), 2 * GB, 'at least 2 GB');
  assert.equal(spareBytes(100 * GB), 5 * GB, '5% of the disk');
  assert.equal(spareBytes(1000 * GB), 10 * GB, 'at most 10 GB');
  assert.equal(copyFits({ free: 100 * GB, total: 1000 * GB }, 25 * GB), true);
  assert.equal(copyFits({ free: 100 * GB, total: 1000 * GB }, 26 * GB), false, 'more than a quarter of what is free');
  assert.equal(copyFits({ free: 12 * GB, total: 1000 * GB }, 2.5 * GB), false, 'it would eat into the spare 10 GB');
  assert.equal(copyFits(null, 1), false, 'a disk that cannot be read has no room');
});

/** Drops a meeting's recorded outcome, as if the dashboard stopped before writing it. */
const forget = (ws: string, meeting: string) => editUpdate(ws, (d) => { d['meeting_upgrades'] = ((d['meeting_upgrades'] ?? []) as { meeting: string }[]).filter((u) => u.meeting !== meeting); });

test('a name in the update that is not one plain file name is never looked up, copied or removed', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  // Fictional bytes outside materials/, with the hash the edited record claims for them.
  const outside = path.join(ws, 'context-updates', ID, 'outside.md');
  await fsp.writeFile(outside, 'outside text');
  await editUpdate(ws, (d) => {
    const meetings = d['digest_meetings'] as { files: { source: string; file: string; sha256: string }[] }[];
    meetings[1]!.files.push({ source: 'x.md', file: '../outside.md', sha256: sha('outside text') });
  });
  const touched: string[] = [];
  for (const name of ['lstat', 'readFile', 'copyFile', 'rm', 'open'] as const) {
    const original = fs.promises[name] as (...a: unknown[]) => unknown;
    t.mock.method(fs.promises, name, (...args: unknown[]) => { touched.push(String(args[0])); return original(...args); });
  }
  const results = await run();
  t.mock.restoreAll();
  assert.ok(touched.every((p) => !p.endsWith(`${path.sep}outside.md`)), 'never read, copied or removed');
  assert.equal(await fsp.readFile(outside, 'utf-8'), 'outside text');
  const sync = results.find((r) => r.meeting === 'MQ-2026-0004')!;
  assert.equal(sync.result, 'installed');
  assert.ok(sync.skipped.some((x) => x.name === 'outside.md' && x.reason === 'unsafe'));
  const folder = await readFolder(ws, 'MQ-2026-0004');
  assert.ok(folder.state === 'ok' && !folder.version.files.some((f) => f.name.includes('outside')));
});

test('a release while the copy runs sends the meeting back to planning; one after it keeps the verified copies', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  // Released after the draft was written, before it is put in place: the recording is gone from the update.
  const result = await updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy, afterCopy: async () => { await updates.keepMaterials(ID, false); } });
  assert.equal(result.result, 'waiting', 'what was copied is no longer what the update keeps');
  assert.equal(await exists(folderOf(ws, 'MQ-2026-0003')), false);
  assert.equal(await exists(path.join(materials(ws), 'MQ-2026-0003-call.wav')), false, 'the release did what it says');
  assert.deepEqual((await fsp.readdir(path.join(ws, 'meetings'))).filter((n) => n.startsWith('.')), [], 'no draft left');
  // Planned again: the text alone, as the update now keeps it.
  const again = await updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy });
  assert.equal(again.result, 'installed');
  const folder = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(folder.state === 'ok');
  assert.deepEqual([folder.version.files.map((f) => f.name), folder.manifest.audio], [['MQ-2026-0003-call.transcript.md'], []]);

  // Released after publication: the folder keeps its verified copies, and a pin made on the update's path still resolves.
  const ws2 = await workspace(t);
  await legacyDigest(ws2);
  const resolved = await resolveMeeting('MQ-2026-0003');
  const pinned = { ...resolved, sources: resolved.sources.filter((s) => s.path.endsWith('call.transcript.md')) };
  await run();
  await updates.keepMaterials(ID, false);
  assert.equal(await exists(path.join(materials(ws2), 'MQ-2026-0003-call.wav')), false);
  const check = await checkSelectionForMeeting({ id: 'S-001', at: '2026-11-01T00:00:00.000Z', meetings: [pinned], problems: [] }, 'MQ-2026-0003', await resolveMeeting('MQ-2026-0003'));
  assert.deepEqual(check.sources.map((s) => [s.state, s.current_path]), [['ok', 'meetings/MQ-2026-0003/v1/MQ-2026-0003-call.transcript.md']]);
  assert.match(await history.audio('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /meetings[/\\]MQ-2026-0003[/\\]audio[/\\]/);
});

test('a trash in the middle of the copy, or while an earlier upgrade is checked, leaves the meeting alone; checking holds no global lock', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const trashed = await updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy, afterCopy: async () => { await history.remove('MQ-2026-0003'); } });
  assert.equal(trashed.result, 'waiting');
  assert.equal(await exists(folderOf(ws, 'MQ-2026-0003')), false, 'never installed under a tombstone');
  await history.restore('MQ-2026-0003');
  await run();
  await forget(ws, 'MQ-2026-0003');
  // The bytes of an earlier upgrade are checked with no lock held: a correction elsewhere can start meanwhile.
  let tookLock = false;
  const settled = await updates.upgradeLegacyMeeting(ID, 'MQ-2026-0003', { disk: roomy, afterCopy: async () => { await withCorrectionsLock(async () => { tookLock = true; }); } });
  assert.deepEqual([settled.result, tookLock], ['installed', true]);
});

test('an upgraded meeting in the trash keeps what stayed in its update until it is deleted for good', async (t) => {
  const ws = await workspace(t);
  // Meeting text kept, files not: a done update's cleanup removes what no kept meeting has.
  await legacyDigest(ws, { keep_materials: false });
  await fsp.writeFile(path.join(materials(ws), 'MQ-2026-0004-notes.md'), 'Fictional notes with no recorded hash');
  await editUpdate(ws, (d) => {
    (d['digest_meetings'] as { files: { source: string; file: string; sha256: string }[] }[])[1]!.files.push({ source: 'notes.md', file: 'MQ-2026-0004-notes.md', sha256: '' });
  });
  const results = await run();
  assert.ok(results.find((r) => r.meeting === 'MQ-2026-0004')!.skipped.some((x) => x.name === 'MQ-2026-0004-notes.md' && x.reason === 'unverified'));
  await history.remove('MQ-2026-0004');
  await history.detail('MQ-2026-0004');
  await history.detail('MQ-2026-0003');
  assert.ok(await exists(path.join(materials(ws), 'MQ-2026-0004-notes.md')), 'kept while the meeting can be restored');
  await history.restore('MQ-2026-0004');
  assert.equal(await history.text('MQ-2026-0004', 'MQ-2026-0004-notes.md'), 'Fictional notes with no recorded hash', 'back with it');
  await history.remove('MQ-2026-0004');
  await history.purge('MQ-2026-0004');
  assert.equal(await exists(path.join(materials(ws), 'MQ-2026-0004-notes.md')), false, 'deleted for good with it');
  assert.ok(await exists(path.join(materials(ws), 'agenda.md')), 'the shared file stays for the other meeting');
});

test('opening one meeting first keeps the speakers its digest handed over for a sibling still to be upgraded', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const handoff = { schema: 1, update_id: ID, meetings: [{ meeting: 'MQ-2026-0003', recordings: [{
    source: { name: 'call.wav', sha256: sha(WAV) }, audio: { name: 'MQ-2026-0003-call.wav', sha256: sha(WAV) },
    transcript: { name: 'MQ-2026-0003-call.transcript.md', sha256: sha(CALL) },
    names: [{ label: 'Speaker 1', name: 'Jane Doe' }, { label: 'Speaker 2', name: 'Taro Yamada' }], voices: [],
  }] }] };
  await fsp.writeFile(path.join(ws, 'context-updates', ID, '.meeting-speakers.json'), JSON.stringify(handoff));
  await history.detail('MQ-2026-0004');
  assert.ok(await exists(path.join(ws, 'context-updates', ID, '.meeting-speakers.json')), 'not retired while its meeting waits');
  await run();
  const detail = await history.detail('MQ-2026-0003');
  assert.deepEqual(detail.originals[0]!.names, [{ label: 'Speaker 1', name: 'Jane Doe' }, { label: 'Speaker 2', name: 'Taro Yamada' }]);
  await history.detail('MQ-2026-0003');
  assert.equal(await exists(path.join(ws, 'context-updates', ID, '.meeting-speakers.json')), false, 'retired once both upgrades ended');
});

test('only a folder with a complete receipt of this meeting counts as upgraded', async (t) => {
  const cases: [string, (m: Record<string, unknown>) => void][] = [
    ['no receipt', (m) => { delete m['migration']; }],
    ['a receipt that cannot be read', (m) => { m['migration'] = { meeting: 'MQ-2026-0003' }; }],
    ['an empty receipt', (m) => { (m['migration'] as Record<string, unknown>)['sources'] = []; }],
    ['a receipt missing a file', (m) => { const r = m['migration'] as { sources: unknown[] }; r.sources = r.sources.slice(0, 1); }],
  ];
  for (const [what, edit] of cases) {
    const ws = await workspace(t);
    await legacyDigest(ws);
    await run();
    const file = path.join(folderOf(ws, 'MQ-2026-0003'), 'meeting.json');
    const manifest = JSON.parse(await fsp.readFile(file, 'utf-8')) as Record<string, unknown>;
    edit(manifest);
    await fsp.writeFile(file, JSON.stringify(manifest));
    await forget(ws, 'MQ-2026-0003');
    assert.equal((await run()).find((r) => r.meeting === 'MQ-2026-0003')?.result, 'blocked', what);
    assert.match(await history.file('MQ-2026-0003', 'MQ-2026-0003-call.wav'), /materials/, `${what}: read from the update`);
  }
});

test('a file that cannot be read now is tried again, never decided; a changed recording says so', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const lstat = fs.promises.lstat;
  let failing = true;
  t.mock.method(fs.promises, 'lstat', async (p: fs.PathLike, ...rest: unknown[]) => {
    if (failing && String(p).endsWith('MQ-2026-0004-sync.vtt')) throw Object.assign(new Error('busy'), { code: 'EIO' });
    return (lstat as (...a: unknown[]) => Promise<fs.Stats>)(p, ...rest);
  });
  const first = await run();
  failing = false;
  t.mock.restoreAll();
  assert.equal(first.find((r) => r.meeting === 'MQ-2026-0004')?.result, 'retry');
  assert.equal((await upgradesOf(ws)).some((u) => u.meeting === 'MQ-2026-0004'), false, 'nothing recorded for good');
  assert.equal((await run(roomy, '2026-12-01T10:10:00.000Z')).find((r) => r.meeting === 'MQ-2026-0004')?.result, 'installed');

  // A recording changed since review, with its transcript changed too: nothing to install, and the recording says why.
  const ws2 = await workspace(t);
  await legacyDigest(ws2);
  await fsp.writeFile(path.join(materials(ws2), 'MQ-2026-0003-call.wav'), 'RIFF other fictional audio');
  await fsp.writeFile(path.join(materials(ws2), 'MQ-2026-0003-call.transcript.md'), 'changed');
  const call = (await run()).find((r) => r.meeting === 'MQ-2026-0003')!;
  assert.equal(call.result, 'nothing');
  assert.ok(call.skipped.some((x) => x.name === 'MQ-2026-0003-call.wav' && x.reason === 'changed'), JSON.stringify(call.skipped));
  assert.ok((await upgradesOf(ws2)).find((u) => u.meeting === 'MQ-2026-0003')!.skipped.some((x) => x.name === 'MQ-2026-0003-call.wav' && x.reason === 'changed'));
});

test('the scheduled job: a page nudges it, polling never uses up retries, and failures survive a restart', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  let now = new Date('2026-12-01T10:00:00.000Z');
  setLegacyUpgradeDefaults({ disk: roomy, now: () => now, pause: async () => {} });
  enableLegacyUpgrades(true);
  t.after(() => { enableLegacyUpgrades(false); setLegacyUpgradeDefaults({}); });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.MQ-2026-0003.') && String(from).endsWith('.draft')) throw Object.assign(new Error('stopped'), { code: 'EIO' });
    return rename(from, to);
  });
  const state = path.join(ws, '.situation-board', 'legacy-meeting-upgrades.json');
  const count = async () => (JSON.parse(await fsp.readFile(state, 'utf-8')) as { failures: Record<string, { count: number }> }).failures[`${ID}/MQ-2026-0003`]?.count ?? 0;
  const poll = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await history.detail('MQ-2026-0003');
      await runningLegacyUpgrades();
    }
  };
  // Opening the page starts the job through the scheduler: the sibling is upgraded, the failing meeting tried once.
  await poll(5);
  assert.equal((await history.detail('MQ-2026-0004')).upgrade?.state, 'done');
  assert.equal(await count(), 1, 'five polls, one attempt');
  for (let attempt = 2; attempt <= MAX_FAILURES; attempt++) {
    now = new Date(now.getTime() + RETRY_MS + 1000);
    await poll(3);
    // The count lives in the workspace, not in this process: a restart reads it as it is.
    if (attempt < MAX_FAILURES) assert.equal(await count(), attempt);
  }
  assert.equal(await count(), 0, 'forgotten once the outcome is recorded');
  assert.deepEqual((await history.detail('MQ-2026-0003')).upgrade, { state: 'done', problem: 'failed', skipped: [] });
  assert.ok(await exists(path.join(materials(ws), 'MQ-2026-0003-call.wav')), 'left as it was');
});

test('the update schema describes every outcome the dashboard records, and refuses others', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  await fsp.writeFile(path.join(materials(ws), 'MQ-2026-0004-sync.vtt'), SYNC.replace('Pilot', 'Changed'));
  await run();
  await updates.giveUpLegacyUpgrade(ID, 'MQ-2026-0003').catch(() => {});
  const { default: Ajv } = await import('ajv');
  const schema = JSON.parse(await fsp.readFile(path.join(__dirname, '..', '..', 'templates', 'workspace', '.schemas', 'context-update.schema.json'), 'utf-8')) as { properties: Record<string, unknown> };
  const validate = new Ajv({ strict: false, allErrors: true }).compile(schema.properties['meeting_upgrades'] as object);
  const recorded = await upgradesOf(ws);
  assert.deepEqual(recorded.map((u) => u.result).sort(), ['installed', 'nothing']);
  const at = '2026-12-01T10:00:00.000Z';
  const all = [...recorded, { meeting: 'M-01', at, result: 'blocked', skipped: [] }, { meeting: 'M-02', at, result: 'failed', skipped: [] }];
  assert.equal(validate(all), true, JSON.stringify(validate.errors));
  assert.equal(validate([{ meeting: 'M-01', at, result: 'done', skipped: [] }]), false, 'an unknown outcome');
  assert.equal(validate([{ meeting: 'M-01', at, result: 'installed', skipped: [{ name: 'a.md', reason: 'other' }] }]), false, 'an unknown reason');
});

test('a recording left out for lack of room is copied later, once there is room, with the same checks', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  const before = await snapshot(ws);
  const first = await run(full);
  assert.deepEqual(first.filter((r) => r.meeting === 'MQ-2026-0003').map((r) => r.result), ['installed', 'later'], 'upgraded text only, the recording waits');
  assert.deepEqual((await run(full, '2026-12-01T11:00:00.000Z')).map((r) => r.result), ['later'], 'still no room: nothing changes');
  let detail = await history.detail('MQ-2026-0003');
  assert.deepEqual(detail.sources.find((s) => s.name === 'call.wav')!.retranscribable, false);

  assert.deepEqual((await run(roomy, '2026-12-01T12:00:00.000Z')).map((r) => [r.meeting, r.result]), [['MQ-2026-0003', 'topped_up']]);
  const folder = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(folder.state === 'ok');
  assert.deepEqual(folder.manifest.audio, [{ name: 'MQ-2026-0003-call.wav', sha256: sha(WAV) }]);
  assert.notEqual((await fsp.stat(path.join(folder.audioDir, 'MQ-2026-0003-call.wav'))).ino, (await fsp.stat(path.join(materials(ws), 'MQ-2026-0003-call.wav'))).ino, 'a copy, never a link');
  assert.deepEqual(folder.manifest.migration!.skipped, [{ name: 'agenda.md', reason: 'shared' }]);
  assert.deepEqual(folder.manifest.migration!.sources.map((s) => s.name), ['MQ-2026-0003-call.transcript.md', 'MQ-2026-0003-call.wav'], 'the receipt still covers the folder exactly');
  assert.deepEqual((await upgradesOf(ws)).find((u) => u.meeting === 'MQ-2026-0003')!.skipped, [{ name: 'agenda.md', reason: 'shared' }]);
  assert.deepEqual(await snapshot(ws), before, 'the update is as it was');
  detail = await history.detail('MQ-2026-0003');
  const wav = detail.sources.find((s) => s.name === 'call.wav')!;
  assert.deepEqual([wav.retranscribable, detail.originals[0]!.audio_kept, detail.originals[0]!.timings], [true, true, false], 'Transcribe again is now offered, to make the voice stretches');
  assert.deepEqual(await run(roomy, '2026-12-01T13:00:00.000Z'), [], 'done once');
  // A later retry after a crash finds the receipt still exact.
  await forget(ws, 'MQ-2026-0003');
  assert.equal((await run(roomy, '2026-12-01T14:00:00.000Z')).find((r) => r.meeting === 'MQ-2026-0003')?.result, 'installed');
});

test('a recording that changed or left the update meanwhile is not topped up, and says why or nothing', async (t) => {
  const ws = await workspace(t);
  await legacyDigest(ws);
  await run(full);
  await fsp.writeFile(path.join(materials(ws), 'MQ-2026-0003-call.wav'), 'RIFF other fictional audio');
  assert.deepEqual((await run(roomy, '2026-12-01T12:00:00.000Z')).map((r) => r.result), ['top_up_nothing']);
  assert.deepEqual((await upgradesOf(ws)).find((u) => u.meeting === 'MQ-2026-0003')!.skipped, [{ name: 'agenda.md', reason: 'shared' }, { name: 'MQ-2026-0003-call.wav', reason: 'changed' }]);
  assert.deepEqual(await updates.legacyTopUps(), [], 'not tried again');
  const folder = await readFolder(ws, 'MQ-2026-0003');
  assert.ok(folder.state === 'ok' && folder.manifest.audio.length === 0);

  // Released while the copy runs: nothing is added from a choice that no longer holds.
  const ws2 = await workspace(t);
  await legacyDigest(ws2);
  await run(full);
  const during = await updates.topUpLegacyRecording(ID, 'MQ-2026-0003', { disk: roomy, afterCopy: async () => { await updates.keepMaterials(ID, false); } });
  assert.deepEqual(during.result, 'waiting');
  const after = await readFolder(ws2, 'MQ-2026-0003');
  assert.ok(after.state === 'ok' && after.manifest.audio.length === 0 && !(await exists(path.join(after.audioDir, 'MQ-2026-0003-call.wav'))));
  // Now gone from the update: the meeting is no longer waiting for it, and its page no longer says it will come.
  assert.equal((await updates.topUpLegacyRecording(ID, 'MQ-2026-0003', { disk: roomy })).result, 'nothing');
  assert.deepEqual(await updates.legacyTopUps(), []);
  const skipped = (await history.detail('MQ-2026-0003')).upgrade;
  assert.ok(skipped?.state === 'done' && !skipped.skipped.some((x) => x.reason === 'no_room'));

  // A meeting in the trash is not topped up.
  const ws3 = await workspace(t);
  await legacyDigest(ws3);
  await run(full);
  await history.remove('MQ-2026-0003');
  assert.deepEqual(await updates.legacyTopUps(), []);
});
