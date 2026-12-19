/**
 * Unit tests for starting a task in the background or putting it in line. Run with
 * `npm run test:task-start --workspace=ui`.
 */
import { startOrQueue } from './taskStart';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const from = { taskId: 'TASK-2026-0001', seen: '2026-06-01T10:00:00Z', revision: 'r1', account: 'acct', kind: 'first' as const };
const refused = (code: string) => Object.assign(new Error(code), { code });
const line = { where: 'here', generation: 1, paused: false, paused_reason: null, items: [{ queue_id: 'q', task_id: from.taskId, state: 'waiting', position: 2, queued_at: 'x' }] };

async function main() {
  {
    const calls: Array<[string, unknown]> = [];
    const r = await startOrQueue(async (p, b) => { calls.push([p, b]); return {} as never; }, from);
    check('started: one call, the version and account seen', r.kind === 'started' && calls.length === 1
      && calls[0]![0] === '/api/tasks/TASK-2026-0001/run'
      && JSON.stringify(calls[0]![1]) === JSON.stringify({ seen: from.seen, seen_revision: 'r1', account: 'acct', kind: 'first' }));
  }
  {
    const calls: Array<[string, unknown]> = [];
    const r = await startOrQueue(async (p, b) => { calls.push([p, b]); if (p.endsWith('/run')) throw refused('busy'); return line as never; }, { ...from, kind: 'rework' });
    check('an update says so to the start and to the line', r.kind === 'queued' && calls.length === 2
      && (calls[0]![1] as { kind?: string }).kind === 'rework' && (calls[1]![1] as { kind?: string }).kind === 'rework');
  }
  {
    const calls: string[] = [];
    const r = await startOrQueue(async (p) => { calls.push(p); if (p.endsWith('/run')) throw refused('busy'); return line as never; }, from);
    check('busy: waits in line, same version and account', r.kind === 'queued' && r.position === 2 && calls.length === 2 && calls[1] === '/api/task-queue');
  }
  {
    const calls: string[] = [];
    const r = await startOrQueue(async (p) => { calls.push(p); throw refused('changed'); }, from);
    check('changed: refused, never queued', r.kind === 'refused' && !r.queue && r.key === 'taskRun.err.changed' && calls.length === 1);
  }
  {
    const r = await startOrQueue(async (p) => { if (p.endsWith('/run')) throw refused('running_elsewhere'); throw refused('already_queued'); }, from);
    check('line refuses: worded from its code', r.kind === 'refused' && r.queue && r.key === 'taskQueue.err.already_queued');
  }
  {
    const r = await startOrQueue(async () => { throw new Error('network'); }, from);
    check('no code: refused, no key (the error says it)', r.kind === 'refused' && !r.queue && r.key === null);
  }
  if (failures) { console.error(`\n${failures} failing`); process.exit(1); }
  console.log('\nAll task start checks passed.');
}
void main();
