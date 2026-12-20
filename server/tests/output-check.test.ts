import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { checkTaskOutputs, inputsFingerprint, logDate } from '../src/services/outputCheck';
import { buildZip } from '../src/utils/zip';
import { stringifyMarkdown } from '../src/utils/markdown';
import { compoundFile } from './helpers/compoundFile';

/** A throwaway fictional workspace with one active task; the service reads the path from ESB_WORKSPACE_PATH. */
async function workspace(t: { after: (fn: () => unknown) => void }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-output-check-'));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH; else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const task = path.join(dir, 'tasks', 'active', 'TASK-2026-0001');
  await fsp.mkdir(path.join(task, 'deliverables'), { recursive: true });
  await fsp.mkdir(path.join(task, 'executions'), { recursive: true });
  const write = (data: Record<string, unknown>) => fsp.writeFile(path.join(task, 'task.md'), stringifyMarkdown('Body', { id: 'TASK-2026-0001', status: 'in_review', ...data }));
  const file = (rel: string, content: string | Buffer) => fsp.mkdir(path.dirname(path.join(task, rel)), { recursive: true }).then(() => fsp.writeFile(path.join(task, rel), content));
  return { dir, task, write, file };
}

/** A tiny but complete PDF: header, one page object, a cross-reference table, startxref and %%EOF. */
const MINI_PDF = [
  '%PDF-1.4',
  '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
  '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
  '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj',
  'xref', '0 4', '0000000000 65535 f ', 'trailer << /Size 4 /Root 1 0 R >>', 'startxref', '120', '%%EOF', '',
].join('\n');

const zip = (...names: string[]) => buildZip(names.map((name) => ({ name, data: Buffer.from('<x/>'), modified: new Date(0) })));
const rel = (name: string) => `tasks/active/TASK-2026-0001/deliverables/${name}`;
const codes = (r: Awaited<ReturnType<typeof checkTaskOutputs>>) => r.findings.map((f) => f.code);

test('finished work with real files and a log has no findings', async (t) => {
  const ws = await workspace(t);
  await ws.file('deliverables/deck.pptx', zip('[Content_Types].xml', 'ppt/presentation.xml'));
  await ws.file('deliverables/deck.pdf', MINI_PDF);
  await ws.file('deliverables/notes.md', '# Notes\n');
  await ws.file('executions/2026-12-01T10-00-00Z.md', 'log');
  await ws.write({ deliverables: [
    { id: 'DEL-01', status: 'complete', format: 'pptx', file_path: rel('deck.pptx') },
    { id: 'DEL-02', status: 'complete', format: 'pdf', file_path: rel('deck.pdf') },
    { id: 'DEL-03', status: 'complete', format: 'md', file_path: rel('notes.md') },
    { id: 'DEL-04', status: 'cancelled', format: 'pdf' },
  ] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.findings, []);
  assert.equal(r.status, 'in_review');
  assert.deepEqual(r.deliverables, ['DEL-01', 'DEL-02', 'DEL-03'], 'cancelled rows are left out');
  assert.deepEqual(r.latest_log, { at: '2026-12-01T10:00:00.000Z' });
});

test('each problem with a listed file gets its own plain code', async (t) => {
  const ws = await workspace(t);
  await ws.file('deliverables/empty.pdf', '');
  await ws.file('deliverables/blank.md', '  \n\n');
  await ws.file('deliverables/fake.pdf', 'not a pdf');
  await ws.file('deliverables/deck.docx', zip('ppt/presentation.xml'));
  await ws.file('deliverables/odd.pptx', zip('other/thing.xml'));
  await ws.file('deliverables/named.pdf', '%PDF-1.4');
  await ws.file('task-notes.md', 'not a deliverable');
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [
    { id: 'DEL-01', status: 'pending', format: 'pdf' },
    { id: 'DEL-02', status: 'complete', format: 'pdf' },
    { id: 'DEL-03', status: 'complete', format: 'pdf', file_path: rel('missing.pdf') },
    { id: 'DEL-04', status: 'complete', format: 'pdf', file_path: rel('empty.pdf') },
    { id: 'DEL-05', status: 'complete', format: 'md', file_path: rel('blank.md') },
    { id: 'DEL-06', status: 'complete', format: 'pdf', file_path: rel('fake.pdf') },
    { id: 'DEL-07', status: 'complete', format: 'docx', file_path: rel('deck.docx') },
    { id: 'DEL-08', status: 'complete', format: 'pptx', file_path: rel('odd.pptx') },
    { id: 'DEL-09', status: 'complete', format: 'pptx', file_path: rel('named.pdf') },
    { id: 'DEL-10', status: 'complete', format: 'md', file_path: 'tasks/active/TASK-2026-0001/task-notes.md' },
    { id: 'DEL-11', status: 'complete', format: 'md', file_path: 'tasks/active/TASK-2026-0001/task.md' },
    { id: 'DEL-12', status: 'complete', format: 'pdf', file_path: '/etc/passwd' },
    { id: 'DEL-13', status: 'complete', format: 'pdf', file_path: 'tasks/active/TASK-2026-0001/deliverables/../task.md' },
    { id: 'DEL-14', status: 'complete', format: 'pdf', file_path: 'tasks/active/TASK-2026-0002/deliverables/x.pdf' },
  ] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.findings.map((f) => [('deliverable' in f) ? f.deliverable : '', f.code]), [
    ['DEL-01', 'not_complete'],
    ['DEL-02', 'no_file_path'],
    ['DEL-03', 'file_missing'],
    ['DEL-04', 'file_empty'],
    ['DEL-05', 'file_empty'],
    ['DEL-06', 'wrong_format'],
    ['DEL-07', 'wrong_format'],
    ['DEL-08', 'format_unverified'],
    ['DEL-09', 'wrong_format'],
    ['DEL-10', 'link_unverified'],
    ['DEL-11', 'link_unverified'],
    ['DEL-12', 'link_unverified'],
    ['DEL-13', 'link_unverified'],
    ['DEL-14', 'link_unverified'],
  ]);
  // Nothing from the files or the paths comes back.
  assert.ok(!JSON.stringify(r).includes('passwd') && !JSON.stringify(r).includes(ws.dir));
});

test('a PDF that is only a header, cut short or without an end is reported as damaged', async (t) => {
  const ws = await workspace(t);
  await ws.file('deliverables/header.pdf', '%PDF-');
  await ws.file('deliverables/cut.pdf', MINI_PDF.slice(0, 120));
  await ws.file('deliverables/noend.pdf', MINI_PDF.replace('%%EOF', ''));
  await ws.file('deliverables/noxref.pdf', MINI_PDF.replace('startxref', 'nothing').replace('\nxref\n', '\n'));
  await ws.file('deliverables/nooffset.pdf', MINI_PDF.replace('startxref\n120\n', 'startxref\n'));
  await ws.file('deliverables/glued.pdf', MINI_PDF.replace('startxref\n120', 'xstartxref\n120'));
  await ws.file('deliverables/trailing.pdf', MINI_PDF + '\n'.repeat(200));
  await ws.file('deliverables/crlf.pdf', MINI_PDF.replace(/\n/g, '\r\n'));
  await ws.file('deliverables/cr.pdf', MINI_PDF.replace(/\n/g, '\r'));
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [
    { id: 'DEL-01', status: 'complete', format: 'pdf', file_path: rel('header.pdf') },
    { id: 'DEL-02', status: 'complete', format: 'pdf', file_path: rel('cut.pdf') },
    { id: 'DEL-03', status: 'complete', format: 'pdf', file_path: rel('noend.pdf') },
    { id: 'DEL-04', status: 'complete', format: 'pdf', file_path: rel('noxref.pdf') },
    { id: 'DEL-05', status: 'complete', format: 'pdf', file_path: rel('trailing.pdf') },
    { id: 'DEL-06', status: 'complete', format: 'pdf', file_path: rel('nooffset.pdf') },
    { id: 'DEL-07', status: 'complete', format: 'pdf', file_path: rel('glued.pdf') },
    { id: 'DEL-08', status: 'complete', format: 'pdf', file_path: rel('crlf.pdf') },
    { id: 'DEL-09', status: 'complete', format: 'pdf', file_path: rel('cr.pdf') },
  ] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.findings.map((f) => [('deliverable' in f) ? f.deliverable : '', f.code]), [
    ['DEL-01', 'pdf_damaged'],
    ['DEL-02', 'pdf_damaged'],
    ['DEL-03', 'pdf_damaged'],
    ['DEL-04', 'pdf_damaged'],
    ['DEL-06', 'pdf_damaged'],
    ['DEL-07', 'pdf_damaged'],
  ], 'a few blank lines after %%EOF, CRLF and CR line ends are fine');
});

test('a linked deliverables folder or file is not followed', { skip: process.platform === 'win32' }, async (t) => {
  const ws = await workspace(t);
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-output-outside-'));
  t.after(() => fsp.rm(outside, { recursive: true, force: true }));
  await fsp.writeFile(path.join(outside, 'secret.pdf'), '%PDF-1.4');
  await fsp.symlink(path.join(outside, 'secret.pdf'), path.join(ws.task, 'deliverables', 'link.pdf'));
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [{ id: 'DEL-01', status: 'complete', format: 'pdf', file_path: rel('link.pdf') }] });
  assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['link_unverified']);
});

test('an encrypted Office file is reported as such, and another compound file as the wrong format', async (t) => {
  const ws = await workspace(t);
  await ws.file('deliverables/locked.docx', compoundFile(['\u0006DataSpaces', 'EncryptionInfo', 'EncryptedPackage']));
  await ws.file('deliverables/old.docx', compoundFile(['WordDocument']));
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [
    { id: 'DEL-01', status: 'complete', format: 'docx', file_path: rel('locked.docx') },
    { id: 'DEL-02', status: 'complete', format: 'docx', file_path: rel('old.docx') },
  ] });
  assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['office_encrypted', 'wrong_format']);
});

test('no rows, no log, open feedback and a log older than the feedback', async (t) => {
  const ws = await workspace(t);
  await ws.write({ deliverables: [] });
  assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['no_rows', 'no_run_log']);

  await ws.file('executions/2026-12-01T10-00-00Z.md', 'log');
  await ws.file('executions/2026-12-20T10-00-00Z.md', '', ); // empty: ignored
  await ws.write({ deliverables: [], change_requests: [
    { id: 'CR-1', requested_at: '2026-12-05T00:00:00Z', feedback: 'x', status: 'open' },
    { id: 'CR-2', requested_at: '2026-12-02T00:00:00Z', feedback: 'y', status: 'addressed' },
    { id: 'CR-3', requested_at: '2026-12-03T00:00:00Z', feedback: 'z', status: 'maybe' },
  ] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.findings, [
    { code: 'no_rows' },
    { code: 'open_change_requests', count: 1 },
    { code: 'unknown_change_requests', count: 1 },
    { code: 'log_before_feedback' },
  ]);
  assert.deepEqual(r.latest_log, { at: '2026-12-01T10:00:00.000Z' });

  // A newer dated log answers the date question; a touched old one would not (its name is what counts).
  await ws.file('executions/2026-12-06T09-00-00Z.md', 'log');
  assert.ok(!codes(await checkTaskOutputs('TASK-2026-0001')).includes('log_before_feedback'));
});

test('an undated log alone cannot show it is newer than the feedback', async (t) => {
  const ws = await workspace(t);
  await ws.file('executions/run-notes.md', 'log');
  await ws.write({ deliverables: [], change_requests: [{ id: 'CR-1', requested_at: '2026-12-05T00:00:00Z', feedback: 'x', status: 'addressed' }] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.latest_log, { at: null });
  assert.deepEqual(codes(r), ['no_rows', 'log_before_feedback']);
});

test('unusual ids are not echoed, unsafe task ids and missing tasks are refused', async (t) => {
  const ws = await workspace(t);
  await ws.write({ deliverables: [{ id: '<b>x</b>', status: 'pending' }, 'not an object'] });
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(r.deliverables, ['#1', '#2']);
  await assert.rejects(checkTaskOutputs('../TASK-2026-0001'));
  await assert.rejects(checkTaskOutputs('TASK-2026-0099'), (err: Error & { status?: number }) => err.status === 404);
  // Archived tasks are not checked.
  await fsp.mkdir(path.join(ws.dir, 'tasks', 'archive', 'TASK-2026-0050'), { recursive: true });
  await fsp.writeFile(path.join(ws.dir, 'tasks', 'archive', 'TASK-2026-0050', 'task.md'), stringifyMarkdown('', { id: 'TASK-2026-0050' }));
  await assert.rejects(checkTaskOutputs('TASK-2026-0050'), (err: Error & { status?: number }) => err.status === 404);
});

test('run logs are dated by their names, including the form the app writes, with milliseconds', () => {
  assert.equal(logDate('2026-12-01T10-00-00Z.md'), '2026-12-01T10:00:00.000Z');
  assert.equal(logDate('2026-12-16T13-11-00-144Z.md'), '2026-12-16T13:11:00.144Z');
  assert.equal(logDate('2026-12-01.md'), '2026-12-01T00:00:00.000Z');
  assert.equal(logDate('run-notes.md'), null);
  assert.equal(logDate('2026-13-45T99-00-00-000Z.md'), null);
});

test('unquoted YAML dates in change requests count too', async (t) => {
  const ws = await workspace(t);
  await ws.file('executions/2026-12-01T10-00-00Z.md', 'log');
  // Written by hand, as an assistant might: the reader returns an unquoted timestamp as a Date.
  await fsp.writeFile(path.join(ws.task, 'task.md'), [
    '---', 'id: TASK-2026-0001', 'status: in_review', 'updated_at: 2026-12-06T00:00:00Z', 'deliverables: []', 'change_requests:',
    '  - id: CR-1', '    requested_at: 2026-12-05T00:00:00Z', '    feedback: x', '    status: addressed', '---', 'Body', '',
  ].join('\n'));
  const r = await checkTaskOutputs('TASK-2026-0001');
  assert.deepEqual(codes(r), ['no_rows', 'log_before_feedback']);
  assert.equal(r.updated_at, '2026-12-06T00:00:00.000Z');
});

test('a status the app does not write is not echoed', async (t) => {
  const ws = await workspace(t);
  await ws.write({ status: '/Users/someone/private', deliverables: [] });
  assert.equal((await checkTaskOutputs('TASK-2026-0001')).status, 'unknown');
});

test('a pipe in place of a deliverable or the task file is never opened', { skip: process.platform === 'win32' }, async (t) => {
  const ws = await workspace(t);
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [path.join(ws.task, 'deliverables', 'pipe.pdf')]);
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [{ id: 'DEL-01', status: 'complete', format: 'pdf', file_path: rel('pipe.pdf') }] });
  assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['link_unverified']);
  await fsp.rm(path.join(ws.task, 'task.md'));
  execFileSync('mkfifo', [path.join(ws.task, 'task.md')]);
  await assert.rejects(checkTaskOutputs('TASK-2026-0001'));
});

test('a folder it may not read is unreadable, and an unreadable log folder fails the check', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const ws = await workspace(t);
  await fsp.mkdir(path.join(ws.task, 'deliverables', 'locked'));
  await fsp.writeFile(path.join(ws.task, 'deliverables', 'locked', 'a.pdf'), '%PDF-1.4');
  await ws.file('executions/2026-12-01.md', 'log');
  await ws.write({ deliverables: [{ id: 'DEL-01', status: 'complete', format: 'pdf', file_path: rel('locked/a.pdf') }] });
  // Permissions are put back before the workspace is removed.
  const locked = path.join(ws.task, 'deliverables', 'locked');
  await fsp.chmod(locked, 0o000);
  try {
    assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['unreadable']);
  } finally {
    await fsp.chmod(locked, 0o755);
  }
  const logs = path.join(ws.task, 'executions');
  await fsp.chmod(logs, 0o000);
  try {
    await assert.rejects(checkTaskOutputs('TASK-2026-0001'));
  } finally {
    await fsp.chmod(logs, 0o755);
  }
});

test('the fingerprint matches the task as the task API reads it, fill-file rows included', async (t) => {
  const ws = await workspace(t);
  await ws.write({ deliverables: [
    { id: 'DEL-01', status: 'complete', format: 'pdf', file_path: rel('a.pdf') },
    { id: 'DEL-02', status: 'complete', fill_file: 'sheet.xlsx', format: 'xlsx', file_path: rel('sheet.xlsx') },
    { id: 'DEL-03', status: 'cancelled' },
  ] });
  const { TaskService } = await import('../src/services/taskService');
  const task = await new TaskService().getTask('TASK-2026-0001');
  const rows = (task.deliverables as Array<Record<string, unknown>>).filter((d) => d['status'] !== 'cancelled')
    .map((d) => [d['id'] as string, d['status'], d['file_path'], d['format']] as [string, unknown, unknown, unknown]);
  assert.equal((await checkTaskOutputs('TASK-2026-0001')).inputs, inputsFingerprint(rows));
});

test('text output checks sample bytes, including a character split at the boundary', async (t) => {
  const ws = await workspace(t);
  await ws.file('executions/2026-12-01T10-00-00Z.md', 'log');
  for (const format of ['md', 'html']) {
    const name = 'report.' + format;
    await ws.write({ deliverables: [{ id: 'DEL-01', status: 'complete', format, file_path: rel(name) }] });
    for (const content of [' '.repeat(4095) + 'x', ' '.repeat(4095) + '例']) {
      await ws.file('deliverables/' + name, content);
      assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), []);
    }
    for (const blank of [' '.repeat(4096), '\uFEFF' + ' '.repeat(4093)]) {
      await ws.file('deliverables/' + name, blank + 'x');
      assert.deepEqual(codes(await checkTaskOutputs('TASK-2026-0001')), ['file_empty']);
    }
  }
});
