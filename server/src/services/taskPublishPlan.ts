import { createHash } from 'node:crypto';
import { validReport, type ReportReceipt } from './draftReport';
import { hasTextInSample } from '../utils/textOutput';

// Pure model only. A trusted collector would have to provide complete inventories,
// reject linked ancestors and decode the frozen task with the workspace parser.
// The caller must also compare all copied inputs outside the task.
// Paths are task-relative. The staging area starts empty, separate from all inputs.
type Entry = { path: string; kind: 'file' | 'directory' | 'unsafe'; bytes?: Uint8Array };
type Snapshot = { revision: string; entries: readonly Entry[] };
type Row = {
  id: string; template_ref: string; format: string; status: string;
  file_path?: string; fill_file?: string;
};
export interface PublishInput {
  reports?: readonly ReportReceipt[];
  outcome: { clean: boolean; denials: number };
  task: {
    id: string; status: string; updated_at: string; rows: readonly Row[];
    requests: readonly { id: string; status: string; requested_at: string }[];
  };
  baseline: Snapshot;
  afterRun: Snapshot;
  current: Snapshot;
  staged: readonly Entry[]; // <row id>/<name> or executions/<timestamp>.md
  started: number;
  finished: number;
}

const MiB = 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const alias = (path: string) => path.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
const safe = (name: string) => !!name && !name.startsWith('.') && !/[. ]$/.test(name)
  && !/[\\/:"<>|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}]/u.test(name) && Buffer.byteLength(name) <= 255
  && Buffer.from(name).toString() === name;

function inventory(entries: readonly Entry[]) {
  const files = new Map<string, string>();
  const names = new Set<string>();
  let total = 0;
  if (entries.length > 2000) return null;
  for (const { path, kind, bytes } of entries) {
    if (path.length > 1024 || !path.split('/').every(safe) || names.has(alias(path))) return null;
    names.add(alias(path));
    if (kind === 'directory' && bytes === undefined) files.set(path, 'directory');
    else if (kind === 'file' && bytes && (total += bytes.length) <= 64 * MiB) files.set(path, digest(bytes));
    else return null;
  }
  for (const path of files.keys()) {
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && files.get(path.slice(0, slash)) !== 'directory') return null;
  }
  return files;
}

function text(entry: Entry, limit: number) {
  if (entry.kind !== 'file' || !entry.bytes?.length || entry.bytes.length > limit) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes).replace(/\s+/g, '');
  } catch {
    return '';
  }
}

function logTime(name: string) {
  const iso = name.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.md$/, 'T$1:$2:$3.$4Z');
  const time = Date.parse(iso);
  return iso !== name && Number.isFinite(time) && new Date(time).toISOString() === iso ? time : NaN;
}

// The normalized projection uses canonical UTC timestamps with milliseconds.
function moment(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

type Refusal = 'run_not_clean' | 'over_budget' | 'invalid_snapshot' | 'inputs_changed' | 'changed_meanwhile' | 'unsupported_task'
  | 'invalid_stage' | 'invalid_log' | 'invalid_output' | 'unchanged' | 'name_taken';
const refuse = (reason: Refusal) => ({ ok: false as const, reason });

// A proposal is neither authorization to write nor proof of successful publication.
// No task text comes from staging. Apply only the listed edits to the frozen revision.
export function planTaskPublication(input: PublishInput) {
  if (input.outcome?.clean !== true || input.outcome.denials !== 0) return refuse('run_not_clean');
  const { task, baseline, afterRun, current, staged, started, finished } = input;
  const frozen = inventory(baseline.entries);
  if (!baseline.revision || !frozen || !frozen.has('task.md') || frozen.get('task.md') === 'directory'
    || frozen.get('task.md') === digest(Buffer.alloc(0))) return refuse('invalid_snapshot');
  const matches = (snapshot: Snapshot) => {
    const other = inventory(snapshot.entries);
    return snapshot.revision === baseline.revision && other?.size === frozen.size
      && [...frozen].every(([path, hash]) => other.get(path) === hash);
  };
  if (!matches(afterRun)) return refuse('inputs_changed');
  if (!matches(current)) return refuse('changed_meanwhile');

  const pdfRows = task.rows.filter(r => r.format === 'pdf');
  if (pdfRows.length !== (input.reports?.length ?? 0) || pdfRows.length > 3
    || (pdfRows.length && task.status === 'in_progress')) return refuse('unsupported_task');
  const open = task.requests.filter(r => r.status === 'open');
  const rework = task.status === 'in_progress';
  const eligible = rework
    ? open.length === 1 && task.rows.length === 1
    : ['ready', 'backlog'].includes(task.status) && task.requests.length === 0;
  if (!eligible || !/^TASK-\d{4}-\d{4}$/.test(task.id) || !task.rows.length || task.rows.length > 50
    || new Set(task.requests.map(r => r.id)).size !== task.requests.length
    || task.requests.some(r => !r.id.trim() || !(moment(r.requested_at) <= started)
      || !['open', 'addressed'].includes(r.status))
    || !Number.isFinite(new Date(finished).getTime()) || !Number.isSafeInteger(finished)
    || !Number.isSafeInteger(started) || !(moment(task.updated_at) <= started && started <= finished
      && moment(task.updated_at) < finished)) return refuse('unsupported_task');

  const occupied = new Set([...frozen.keys()].map(alias));
  for (const dir of ['deliverables', 'backups', 'executions']) {
    if (occupied.has(alias(dir)) && frozen.get(dir) !== 'directory') return refuse('invalid_snapshot');
  }
  const children = (dir: string) => [...frozen.keys()].filter(p => p.startsWith(dir + '/'));
  const previous = children('deliverables');
  const logs = children('executions');
  const history = baseline.entries.filter(e => e.path.startsWith('executions/') || e.path.startsWith('backups/'));
  if (history.some(e => e.path.split('/').length !== 2 || !e.bytes?.length
    || e.bytes.length > (e.path.startsWith('executions/') ? MiB : 5 * MiB))) return refuse('invalid_snapshot');
  if (children('backups').length + Number(rework) > 200) return refuse('invalid_snapshot');
  if (previous.length !== Number(rework) || logs.length >= 200 || (!rework && logs.length)) return refuse('invalid_snapshot');

  if (staged.length !== task.rows.length + 1) return refuse('invalid_stage');
  const byId = new Map<string, Entry>();
  let total = 0;
  for (const entry of staged) {
    const parts = entry.path.split('/');
    if (parts.length !== 2 || !safe(parts[1]) || byId.has(parts[0]) || !entry.bytes
      || (total += entry.bytes.length) > 32 * MiB) return refuse('invalid_stage');
    byId.set(parts[0], entry);
  }
  const log = byId.get('executions');
  if (!log || !text(log, MiB) || occupied.has(alias(log.path))) return refuse('invalid_log');
  const at = logTime(log.path.split('/')[1]);
  if (!(started <= at && at <= finished)) return refuse('invalid_log');

  const prefix = 'tasks/active/' + task.id + '/';
  const ids = new Set<string>(['EXECUTIONS']);
  const outputs = [];
  let archive: { source: string; destination: string; sha256: string; retireOriginal: boolean } | undefined;
  for (const row of task.rows) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(row.id) || ids.has(alias(row.id)) || !row.template_ref.trim()
      || !['md', 'html', 'pdf'].includes(row.format) || row.fill_file !== undefined
      || (rework ? row.status !== 'complete' : row.status !== 'pending' || row.file_path !== undefined))
      return refuse('unsupported_task');
    ids.add(alias(row.id));
    const file = byId.get(row.id);
    if (!file?.bytes || file.kind !== 'file' || !file.path.toLowerCase().endsWith('.' + row.format))
      return refuse('invalid_output');
    const content = row.format === 'pdf' ? '' : text(file, 5 * MiB);
    if (row.format === 'pdf') {
      const receipt = input.reports?.find(r => r.id === row.id);
      if (!validReport(receipt, row.id, row.template_ref, file.bytes)) return refuse('invalid_output');
    } else if (!content || !hasTextInSample(file.bytes)) return refuse('invalid_output');
    const destination = 'deliverables/' + file.path.split('/')[1];
    if (rework) {
      const source = previous[0];
      const old = baseline.entries.find(e => e.path === source)!;
      const original = text(old, 5 * MiB);
      if (!original || row.file_path !== prefix + source || !source.toLowerCase().endsWith('.' + row.format))
        return refuse('invalid_snapshot');
      if (original === content) return refuse('unchanged');
      const originalName = source.split('/')[1];
      // Same-name updates can recur. Reserve a distinct, reviewable name for
      // each version. Renames still archive the original under its own name.
      const backupName = source === destination
        ? log.path.split('/')[1].slice(0, -3) + '-' + originalName : originalName;
      if (!safe(backupName)) return refuse('name_taken');
      const backup = 'backups/' + backupName;
      if (occupied.has(alias(backup))) return refuse('name_taken');
      archive = { source, destination: backup, sha256: frozen.get(source)!, retireOriginal: source !== destination };
    }
    if (destination !== archive?.source && occupied.has(alias(destination))) return refuse('name_taken');
    occupied.add(alias(destination));
    outputs.push({ id: row.id, source: file.path, destination, sha256: digest(file.bytes),
      mode: destination === archive?.source ? 'replace' as const : 'create' as const });
  }
  // Reserve space for the new log and artifacts. An archived original remains
  // in the inventory even after it leaves deliverables/.
  const existingBytes = baseline.entries.reduce((sum, e) => sum + (e.bytes?.length ?? 0), 0);
  const missingDirs = ['executions', 'deliverables', ...(rework ? ['backups'] : [])].filter(d => !frozen.has(d));
  if (existingBytes + total > 64 * MiB || frozen.size + staged.length + missingDirs.length > 2000)
    return refuse('over_budget');
  const updated_at = new Date(finished).toISOString();
  return {
    // Check the proposed final view first. Archive before replacement or
    // retirement, verify outputs and log, then commit task metadata last.
    outputCheck: 'required' as const,
    ok: true as const, revision: baseline.revision, taskSha256: frozen.get('task.md')!,
    directories: missingDirs, archive, outputs, log: { destination: log.path, sha256: digest(log.bytes!) },
    edits: {
      status: 'in_review' as const, updated_at,
      rows: outputs.map(o => ({ id: o.id, status: 'complete' as const, file_path: prefix + o.destination })),
      request: rework ? { id: open[0].id, status: 'addressed' as const, addressed_at: updated_at } : undefined,
    },
  };
}
