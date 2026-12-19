import { randomBytes, timingSafeEqual } from 'node:crypto';
import { publishDraft } from './draftPublication';
import { checkProposedTask } from './proposedTask';
import type { PublishInput } from './taskPublishPlan';

const TTL = 60 * 60 * 1000;
const maxDrafts = 3;
const expired = () => new Error('The draft is no longer available.');
const equal = (a: string, b: string) => typeof b === 'string' && /^[a-f0-9]{64}$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

type Draft = {
  token: string; run: string; expires: number; candidateSha256: string;
  input: PublishInput; timer: NodeJS.Timeout;
};
const pending = new Map<string, Draft>();
const key = (ws: string, id: string) => JSON.stringify([ws, id]);
function forget(k: string) {
  const draft = pending.get(k);
  if (draft) clearTimeout(draft.timer);
  pending.delete(k);
}

/** No model text in the run record, watcher, or journal. A restart drops
 * unapproved results. Only a server-created snapshot may enter this store. */
export async function stageTaskDraft(ws: string, run: string, source: PublishInput) {
  const input = structuredClone(source);
  const plan = await checkProposedTask(input);
  if (!plan.ok || !/^[a-f0-9]{32}$/.test(run)) throw expired();
  const k = key(ws, input.task.id);
  if (pending.has(k) || pending.size >= maxDrafts) throw expired();
  // The three inventories were proved identical. Keep a single private copy.
  input.afterRun = input.current = input.baseline;
  const token = randomBytes(32).toString('hex');
  const timer = setTimeout(() => forget(k), TTL);
  timer.unref();
  pending.set(k, { token, run, expires: Date.now() + TTL, candidateSha256: plan.candidateSha256, input, timer });
}

export function draftSpaceAvailable() {
  return pending.size < maxDrafts;
}

export function hasDraft(ws: string, id: string) {
  const k = key(ws, id);
  const draft = pending.get(k);
  if (draft && draft.expires <= Date.now()) forget(k);
  return pending.has(k);
}

export async function previewDraft(ws: string, id: string) {
  const k = key(ws, id);
  if (!hasDraft(ws, id)) return null;
  const draft = pending.get(k)!;
  const { token, run, input, expires, candidateSha256 } = draft;
  const plan = await checkProposedTask(input);
  if (!plan.ok || pending.get(k) !== draft) throw expired();
  const text = (source: string) => Buffer.from(input.staged.find(e => e.path === source)!.bytes!).toString('utf8');
  return {
    token, run, expires, candidateSha256,
    files: plan.outputs.map(o => {
      const report = input.reports?.find(r => r.id === o.id);
      if (!report) return { id: o.id, path: o.destination, text: text(o.source) };
      const bytes = input.staged.find(e => e.path === o.source)!.bytes!;
      return { id: o.id, path: o.destination, pdf: Buffer.from(bytes).toString('base64'),
        text: JSON.parse(report.source).map((b: { text: string }) => b.text).join('\n\n') };
    }),
    archive: plan.archive, log: { path: plan.log.destination, text: text(plan.log.destination) },
    edits: plan.edits,
  };
}

export async function decideDraft(ws: string, id: string, run: string, token: string, candidateSha256: string,
  decision: 'publish' | 'discard') {
  const k = key(ws, id);
  if (!hasDraft(ws, id)) throw expired();
  const draft = pending.get(k)!;
  if (run !== draft.run || !equal(draft.token, token) || !equal(draft.candidateSha256, candidateSha256)
    || (decision !== 'publish' && decision !== 'discard')) throw expired();
  forget(k);
  if (decision === 'publish') return publishDraft(ws, draft.input, candidateSha256);
}
