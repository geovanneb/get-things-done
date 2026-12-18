/**
 * Unit tests for the run state read loop, with fake timers. Run with `npm run test:task-start --workspace=ui`.
 */
import { RunPoller } from './runPoller';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

/** Fake timers: what is due, and a way to fire the next one. */
function clock() {
  const due: Array<{ fn: () => void; ms: number; id: number }> = [];
  let next = 1;
  return {
    due,
    setTimer: (fn: () => void, ms: number) => { const id = next++; due.push({ fn, ms, id }); return id; },
    clearTimer: (h: unknown) => { const i = due.findIndex((d) => d.id === h); if (i >= 0) due.splice(i, 1); },
    fire: () => { const d = due.shift(); d?.fn(); return d?.ms; },
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
/** A read that answers only when told: lets a test hold replies back. */
function held<T>() {
  const waiting: Array<{ resolve: (v: T) => void; reject: (e: unknown) => void }> = [];
  return {
    read: () => new Promise<T>((resolve, reject) => { waiting.push({ resolve, reject }); }),
    answer: (v: T) => waiting.shift()!.resolve(v),
    fail: () => waiting.shift()!.reject(new Error('down')),
    get pending() { return waiting.length; },
  };
}

async function main() {
  // Going: the next read is scheduled when the last finishes, at the cadence the value asks for; ended: no more.
  {
    const c = clock(); const r = held<string>(); const seen: string[] = [];
    const p = new RunPoller<string>({ read: r.read, onValue: (v) => seen.push(v), onFail: () => {}, delay: (v) => (v === 'running' ? 3000 : null), setTimer: c.setTimer, clearTimer: c.clearTimer });
    p.refresh(); r.answer('running'); await tick();
    check('scheduled after the read, at 3 s', c.due.length === 1 && c.due[0]!.ms === 3000);
    c.fire(); r.answer('succeeded'); await tick();
    check('an ended run schedules nothing', c.due.length === 0 && seen.join() === 'running,succeeded');
  }
  // Refreshes while a read is going are coalesced into one more read, never parallel ones.
  {
    const c = clock(); const r = held<string>();
    const p = new RunPoller<string>({ read: r.read, onValue: () => {}, onFail: () => {}, delay: () => 3000, setTimer: c.setTimer, clearTimer: c.clearTimer });
    p.refresh(); p.refresh(); p.refresh();
    check('one read in flight', r.pending === 1);
    r.answer('a'); await tick();
    check('then exactly one more', r.pending === 1 && c.due.length === 0);
    r.answer('b'); await tick();
    check('then back to the schedule', r.pending === 0 && c.due.length === 1);
  }
  // A start being checked reads every second, and takes priority over the value's cadence.
  {
    const c = clock(); const r = held<string>();
    const p = new RunPoller<string>({ read: r.read, onValue: () => {}, onFail: () => {}, delay: () => null, setTimer: c.setTimer, clearTimer: c.clearTimer });
    p.refresh(); r.answer('idle'); await tick();
    p.fast(true);
    check('fast: 1 s', c.due.length === 1 && c.due[0]!.ms === 1000);
    p.fast(false);
    check('fast off: back to the value (none)', c.due.length === 0);
  }
  // Failures: retried, then it gives up and says so; Retry (refresh) starts it again.
  {
    const c = clock(); const r = held<string>(); const fails: Array<[number, boolean]> = [];
    const p = new RunPoller<string>({ read: r.read, onValue: () => {}, onFail: (n, g) => fails.push([n, g]), delay: () => 3000, setTimer: c.setTimer, clearTimer: c.clearTimer, maxFailures: 2 });
    p.refresh(); r.fail(); await tick();
    check('first failure: retried', fails.length === 1 && !fails[0]![1] && c.due.length === 1);
    c.fire(); r.fail(); await tick();
    check('second: gave up, nothing scheduled', fails.length === 2 && fails[1]![1] && c.due.length === 0 && r.pending === 0);
    p.refresh(); r.answer('running'); await tick();
    check('Retry resumes', c.due.length === 1);
  }
  // Stop drops an answer still on its way and every timer.
  {
    const c = clock(); const r = held<string>(); const seen: string[] = [];
    const p = new RunPoller<string>({ read: r.read, onValue: (v) => seen.push(v), onFail: () => {}, delay: () => 3000, setTimer: c.setTimer, clearTimer: c.clearTimer });
    p.refresh(); p.stop(); r.answer('old'); await tick();
    check('stopped: old answer dropped, nothing scheduled', seen.length === 0 && c.due.length === 0);
  }
  if (failures) { console.error(`\n${failures} failing`); process.exit(1); }
  console.log('\nAll run poller checks passed.');
}
void main();
