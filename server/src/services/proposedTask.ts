import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseMarkdown, parseMarkdownAsText, stringifyFrontmatter } from '../utils/markdown';
import { validReport } from './draftReport';
import { checkOutputView, logDate, textFindings } from './outputCheck';
import { planTaskPublication, type PublishInput } from './taskPublishPlan';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const invalid = { ok: false, reason: 'invalid_task' } as const;
type Fields = Record<string, unknown>;
const record = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const present = (v: unknown): v is string => typeof v === 'string' && !!v.trim();

// The snapshot collector normalizes timestamps to UTC. Check the original text too:
// an unquoted February 30 may already have rolled over in the parsed task.
function instant(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return '';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const iso = new Date(ms).toISOString();
  return iso === (value.includes('.') ? value : value.slice(0, -1) + '.000Z') ? iso : '';
}

/** Build a candidate from frozen bytes only. A caller must still recheck ownership,
 * cancellation, the full inventories and all hashes at publication time. */
export async function checkProposedTask(input: PublishInput) {
  const plan = planTaskPublication(input);
  if (!plan.ok) return plan;
  try {
    const frozen = input.baseline.entries.find(e => e.path === 'task.md')!.bytes!;
    if (frozen.length > 5 * 1024 * 1024 || plan.revision !== plan.taskSha256.slice(0, 32)) return invalid;
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(frozen);
    const parsed = parseMarkdown(raw);
    const original = parseMarkdownAsText(raw);
    const { task, staged } = input;
    if (!original || original.content !== parsed.content || parsed.data.id !== task.id
      || parsed.data.status !== task.status || instant(original.data.updated_at) !== task.updated_at) return invalid;
    const rows: unknown = parsed.data.deliverables;
    if (!Array.isArray(rows) || rows.length !== task.rows.length) return invalid;
    const deliverables: Fields[] = [];
    for (const [i, expected] of task.rows.entries()) {
      const row = rows[i];
      if (!record(row) || row.id !== expected.id || row.template_ref !== expected.template_ref
        || row.status !== expected.status || row.file_path !== expected.file_path || row.fill_file !== undefined
        || typeof row.format !== 'string' || row.format.toLowerCase() !== expected.format) return invalid;
      deliverables.push({ ...row, ...plan.edits.rows[i] });
    }

    const requests: unknown = parsed.data.change_requests === undefined ? [] : parsed.data.change_requests;
    const dates = original.data.change_requests ?? [];
    if (!Array.isArray(requests) || !Array.isArray(dates) || requests.length !== task.requests.length) return invalid;
    const seen = new Set<string>();
    const history: Fields[] = [];
    for (const [i, expected] of task.requests.entries()) {
      const r = requests[i];
      if (!record(r) || r.id !== expected.id || r.status !== expected.status || !present(r.feedback)
        || !present(r.request_id) || seen.has(r.request_id) || instant(dates[i]?.requested_at) !== expected.requested_at)
        return invalid;
      seen.add(r.request_id);
      if (r.status === 'open') {
        if (r.addressed_at !== undefined || r.id !== plan.edits.request?.id) return invalid;
        history.push({ ...r, ...plan.edits.request });
      } else {
        const at = instant(dates[i]?.addressed_at);
        if (!at || at < expected.requested_at || Date.parse(at) > input.started) return invalid;
        history.push(r);
      }
    }
    const data: Fields = { ...parsed.data, deliverables, status: plan.edits.status, updated_at: plan.edits.updated_at };
    if (parsed.data.change_requests !== undefined) data.change_requests = history;
    if (task.status !== 'in_progress' && data.start_date === undefined) data.start_date = new Date(input.started).toISOString();
    // As with a dashboard save, frontmatter is serialized again (comments and
    // quoting can change). The task body must survive byte for byte.
    const candidate = stringifyFrontmatter(data) + parsed.content;
    const bytes = Buffer.from(candidate);
    if (bytes.length > 5 * 1024 * 1024) return invalid;
    const roundTrip = parseMarkdown(candidate);
    if (!isDeepStrictEqual(roundTrip.data, data) || roundTrip.content !== parsed.content) return invalid;

    if (plan.archive) {
      const { source, destination, sha256, retireOriginal } = plan.archive;
      const output = plan.outputs.find(o => task.rows.some(row => row.id === o.id
        && row.file_path === 'tasks/active/' + task.id + '/' + source));
      if (!output) return invalid;
      const old = input.baseline.entries.find(e => e.path === source);
      if (!old?.bytes || sha(old.bytes) !== sha256 || input.baseline.entries.some(e => e.path === destination)
        || retireOriginal !== (output.destination !== source)) return invalid;
    }
    const files = new Map(staged.map(e => [e.path, e.bytes!]));
    const log = files.get(plan.log.destination);
    const at = logDate(plan.log.destination.slice('executions/'.length));
    if (!log || sha(log) !== plan.log.sha256 || !at) return invalid;
    const visited = new Set<string>();
    const view = await checkOutputView(roundTrip.data, async (path, id, format) => {
      if (visited.has(id)) return [{ code: 'link_unverified', deliverable: id }];
      visited.add(id);
      const output = plan.outputs.find(o => o.id === id);
      const file = output && files.get(output.source);
      if (!output || !file || path !== 'tasks/active/' + task.id + '/' + output.destination
        || sha(file) !== output.sha256 || (format !== 'md' && format !== 'html' && format !== 'pdf')
        || !path.toLowerCase().endsWith('.' + format))
        return [{ code: 'link_unverified', deliverable: id }];
      if (format === 'pdf') {
        const row = task.rows.find(r => r.id === id)!;
        return validReport(input.reports?.find(r => r.id === id), id, row.template_ref, file)
          ? [] : [{ code: 'pdf_damaged', deliverable: id }];
      }
      return textFindings(file, id, format);
    }, async () => ({ at }));
    if (view.status !== 'in_review' || view.findings.length || visited.size !== plan.outputs.length
      || plan.outputs.some(o => !visited.has(o.id))) return invalid;
    return { ...plan, outputCheck: 'passed' as const, candidate, candidateSha256: sha(bytes) };
  } catch {
    return invalid;
  }
}
