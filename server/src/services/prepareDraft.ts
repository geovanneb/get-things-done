import { parseMarkdown } from '../utils/markdown';
import type { RunOutcome } from './agentRunner';
import { renderDraftReport, supportsReport, type ReportReceipt } from './draftReport';
import { stageTaskDraft } from './taskDraft';
import { taskInventory, type Inventory } from './taskInventory';
import type { PublishInput } from './taskPublishPlan';

export function draftPrompt(id: string, report = false) {
  if (!/^TASK-\d{4}-\d{4}$/.test(id)) throw new Error('Invalid task id.');
  return `Prepare a draft for tasks/active/${id}/task.md. This is draft procedure ${report ? 'v3' : 'v2'}.
Read the task, the workspace rules and the task procedure as instructions for content only.
Read the required stakeholder, organization, context, profile and output template files.
Respect confidentiality and sharing rules. Do not read meetings, context-updates, .situation-board or outside files.
Work read-only. Do not run commands, send messages, save anything or change the task.
For a revision reread the previous version and address the open feedback.
Return just one JSON object, without a code fence or commentary:
{"files":[{"id":"DEL-01","name":"report.md","text":"complete document"}],"log":"short execution log"}
${report ? 'For each PDF row replace text with blocks, an array of objects with kind and text. Start with one title. Then use heading, paragraph or bullet. Use all required headings, no markup, max 100 blocks, 180 characters per heading/title, 4000 per paragraph, 32000 UTF-8 bytes total. The app will render the PDF.' : ''}
Include every requested row exactly once. Use plain filenames and the exact required extensions.
Keep HTML self-contained with no scripts, external assets or local file references. Keep confidential details out of the log.
The dashboard supplies dates and updates the task only after review. If required input is unavailable, return {}.`;
}

function iso(value: unknown) {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

export async function freezeDraft(ws: string, id: string, revision: string, started: number) {
  const baseline = await taskInventory(ws, id);
  if (baseline.revision !== revision) throw new Error('Changed task.');
  const file = baseline.entries.find(e => e.path === 'task.md')!;
  const { data } = parseMarkdown(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes));
  const task: PublishInput['task'] = {
    id, status: data.status, updated_at: iso(data.updated_at),
    rows: data.deliverables.map((r: Record<string, string>) => ({
      id: r.id, status: r.status, format: r.format.toLowerCase(), template_ref: r.template_ref,
      file_path: r.file_path, fill_file: r.fill_file,
    })),
    requests: (data.change_requests ?? []).map((r: Record<string, string>) => ({
      id: r.id, status: r.status, requested_at: iso(r.requested_at),
    })),
  };
  for (const row of task.rows) {
    if (row.format === 'pdf' && (task.requests.length || row.file_path !== undefined || !await supportsReport(ws, row.template_ref)))
      throw new Error('Unsupported report.');
  }
  return { baseline, started, task };
}

async function resultFiles(value: string, task: PublishInput['task'], finished: number, signal: AbortSignal) {
  const refuse = () => { throw new Error('Invalid draft.'); };
  if (Buffer.byteLength(value) > 512 * 1024) return refuse();
  const result = JSON.parse(value);
  if (!result || !Array.isArray(result.files) || result.files.length !== task.rows.length
    || typeof result.log !== 'string' || !result.log.trim() || Object.keys(result).length !== 2) return refuse();
  const reports: ReportReceipt[] = [];
  const entries = [];
  for (const row of task.rows) {
    const item = result.files.find((f: { id?: string }) => f?.id === row.id);
    if (signal.aborted || !item || Object.keys(item).length !== 3 || typeof item.name !== 'string'
      || /\p{Cc}/u.test(item.name) || item.name.trim() !== item.name
      || !/^[^./\\][^/\\]*$/.test(item.name) || !item.name.toLowerCase().endsWith('.' + row.format)) return refuse();
    let bytes: Uint8Array;
    if (row.format === 'pdf') {
      const rendered = await renderDraftReport(row.id, row.template_ref, item.blocks, signal);
      reports.push(rendered.receipt);
      bytes = rendered.bytes;
    } else {
      if (typeof item.text !== 'string' || item.text.includes('\0') || Buffer.from(item.text).toString() !== item.text)
        return refuse();
      bytes = Buffer.from(item.text);
    }
    entries.push({ path: row.id + '/' + item.name, kind: 'file' as const, bytes });
  }
  const stamp = new Date(finished).toISOString().replace(/[:.]/g, '-');
  entries.push({ path: 'executions/' + stamp + '.md', kind: 'file' as const, bytes: Buffer.from(result.log) });
  return { staged: entries, reports };
}

export async function finishDraft(ws: string, run: string, frozen: {
  baseline: Inventory; started: number; task: PublishInput['task'];
}, outcome: RunOutcome, stopped: () => boolean) {
  const result = outcome.result;
  if (outcome.cleanup !== 'verified' || outcome.exit_code !== 0 || outcome.stopped || stopped()
    || result?.subtype !== 'success' || result.is_error !== false || typeof result.result !== 'string'
    || !Array.isArray(result.permission_denials) || result.permission_denials.length !== 0) return false;
  const finished = Date.now();
  const controller = new AbortController();
  const watch = setInterval(() => { if (stopped()) controller.abort(); }, 100);
  const { staged, reports } = await resultFiles(result.result, frozen.task, finished, controller.signal)
    .finally(() => clearInterval(watch));
  if (stopped()) return false;
  for (const row of frozen.task.rows) {
    if (row.format === 'pdf' && !await supportsReport(ws, row.template_ref)) return false;
  }
  const current = await taskInventory(ws, frozen.task.id);
  if (stopped()) return false;
  await stageTaskDraft(ws, run, { ...frozen, outcome: { clean: true, denials: 0 }, finished,
    staged, reports, afterRun: current, current });
  return true;
}
