/**
 * Headless check of the Agent Floor simulation. Drives a fake clock so whole
 * work cycles run in milliseconds, and asserts the two behaviours that were
 * wrong: counts must equal the snapshot, and a hand-in must only happen after
 * the task really changes status.
 */
let fakeNow = 0;
(globalThis as any).performance = { now: () => fakeNow };

import { applyLiveEvent, classifyEvent, createWorld, syncSnapshot, tick } from './simulation';
import { AgentActivitySnapshot, ActivityTask } from './activityTypes';

function task(id: string, pile: ActivityTask['pile'], status: string): ActivityTask {
  return {
    id, title: `Task ${id}`, pile, status, priority: 'high', agent: 'writer',
    updated_at: new Date().toISOString(), created_at: '', context_count: 2, stakeholder_count: 1,
    deliverables: [{ id: 'DEL-01', format: 'pptx', status: 'pending' }],
    execution_count: 0,
  };
}

function snap(counts: {backlog:number;active:number;review:number;done:number}, tasks: ActivityTask[]): AgentActivitySnapshot {
  return { generated_at: '', counts, tasks, recent_executions: [] };
}

function run(world: any, seconds: number, tasks: Map<string, ActivityTask>) {
  const stepMs = 50;
  for (let i = 0; i < (seconds * 1000) / stepMs; i++) {
    fakeNow += stepMs;
    tick(world, stepMs / 1000, tasks);
  }
}

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

// --- Scenario 1: one task genuinely in progress for a long time -------------
const world = createWorld();
const t1 = task('TASK-0001', 'active', 'in_progress');
const byId = new Map([[t1.id, t1]]);
syncSnapshot(world, snap({ backlog: 3, active: 1, review: 0, done: 5 }, [t1]));

let sawHandover = false;
let minBacklog = 99, maxReview = -1;
for (let s = 0; s < 24; s++) {
  run(world, 5, byId);
  if (world.agents.some((a: any) => a.stage === 'handover')) sawHandover = true;
  minBacklog = Math.min(minBacklog, world.piles.backlog.target);
  maxReview = Math.max(maxReview, world.piles.review.target);
}

check('counts stay exactly as reported while work is in progress',
  world.piles.backlog.target === 3 && world.piles.active.target === 1 &&
  world.piles.review.target === 0 && world.piles.done.target === 5,
  `backlog=${world.piles.backlog.target} active=${world.piles.active.target} review=${world.piles.review.target} done=${world.piles.done.target}`);
check('backlog count never drifts down during a work cycle', minBacklog === 3, `min=${minBacklog}`);
check('review count never rises without a status change', maxReview === 0, `max=${maxReview}`);
check('no hand-in while the task is still in progress', !sawHandover);
check('the agent stays on the floor and keeps working',
  world.agents.length === 1 && world.agents[0].stage === 'working',
  `stage=${world.agents[0]?.stage}`);

// --- Scenario 2: the task really moves to Needs Review ----------------------
const t2 = task('TASK-0001', 'review', 'in_review');
byId.set(t2.id, t2);
syncSnapshot(world, snap({ backlog: 3, active: 0, review: 1, done: 5 }, [t2]));
check('hand-in starts as soon as the status changes',
  world.agents[0]?.stage === 'handover' && world.agents[0]?.destination === 'review',
  `stage=${world.agents[0]?.stage} dest=${world.agents[0]?.destination}`);

run(world, 30, byId);
check('agent leaves the floor after handing in', world.agents.length === 0, `agents=${world.agents.length}`);
check('counts after hand-in match the snapshot',
  world.piles.active.target === 0 && world.piles.review.target === 1,
  `active=${world.piles.active.target} review=${world.piles.review.target}`);
check('the stack height caught up to the real count',
  Math.round(world.piles.review.shown) === 1, `shown=${world.piles.review.shown.toFixed(2)}`);

// --- Scenario 3: rework — the task comes back to In Progress ---------------
const world3 = createWorld();
const t3 = task('TASK-0002', 'active', 'in_progress');
const by3 = new Map([[t3.id, t3]]);
syncSnapshot(world3, snap({ backlog: 1, active: 1, review: 0, done: 0 }, [t3]));
run(world3, 20, by3);

const t3r = task('TASK-0002', 'review', 'in_review');
by3.set(t3r.id, t3r);
syncSnapshot(world3, snap({ backlog: 1, active: 0, review: 1, done: 0 }, [t3r]));
run(world3, 1, by3);

const t3b = task('TASK-0002', 'active', 'in_progress');
by3.set(t3b.id, t3b);
syncSnapshot(world3, snap({ backlog: 1, active: 1, review: 0, done: 0 }, [t3b]));
check('rework puts the agent back to work instead of letting it walk off',
  world3.agents.length === 1 && world3.agents[0].stage === 'working',
  `agents=${world3.agents.length} stage=${world3.agents[0]?.stage}`);
run(world3, 20, by3);
check('the resumed agent is still on the floor', world3.agents.length === 1);

// --- Scenario 4: blocked task ----------------------------------------------
const world4 = createWorld();
const t4 = task('TASK-0003', 'active', 'blocked');
const by4 = new Map([[t4.id, t4]]);
syncSnapshot(world4, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [t4]));
run(world4, 25, by4);
check('a blocked task waits instead of miming research',
  world4.agents[0]?.blocked === true && world4.agents[0]?.activity === 'idle',
  `activity=${world4.agents[0]?.activity}`);

// --- Scenario 5: task sent back to the backlog -----------------------------
const world5 = createWorld();
const t5 = task('TASK-0004', 'active', 'in_progress');
const by5 = new Map([[t5.id, t5]]);
syncSnapshot(world5, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [t5]));
run(world5, 10, by5);
const t5b = task('TASK-0004', 'backlog', 'backlog');
by5.set(t5b.id, t5b);
syncSnapshot(world5, snap({ backlog: 1, active: 0, review: 0, done: 0 }, [t5b]));
check('a task sent back to the backlog is not counted as handed in',
  world5.agents[0]?.stage === 'leaving', `stage=${world5.agents[0]?.stage}`);
run(world5, 20, by5);
check('review stays empty when work was pulled back',
  world5.piles.review.target === 0 && world5.agents.length === 0);

// --- Scenario 6: In Progress with no activity: the agent waits, it does not mime work ---
const world6 = createWorld();
const t6 = { ...task('TASK-0005', 'active', 'in_progress'), updated_at: new Date(Date.now() - 60 * 60_000).toISOString() };
const by6 = new Map([[t6.id, t6]]);
syncSnapshot(world6, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [t6]));
let mimed = false;
for (let s = 0; s < 12; s++) {
  run(world6, 5, by6);
  const a = world6.agents[0];
  if (a && a.stage === 'working' && a.activity !== 'idle' && a.activity !== 'walk') mimed = true;
}
check('a task only marked In Progress, with no file changes, waits instead of working',
  !mimed && world6.agents[0]?.waiting === true && world6.agents[0]?.activity === 'idle',
  `activity=${world6.agents[0]?.activity} waiting=${world6.agents[0]?.waiting}`);

// A real file change for that task puts the agent back to work.
applyLiveEvent(world6, '/ws/tasks/active/TASK-0005/deliverables/DEL-01_260101.md', 'change');
run(world6, 2, by6);
check('a real file change for the task puts the waiting agent back to work',
  world6.agents[0]?.waiting === false && world6.agents[0]?.activity !== 'idle',
  `activity=${world6.agents[0]?.activity} waiting=${world6.agents[0]?.waiting}`);

// --- Scenario 8: opening the floor announces nothing that did not just happen ---
const world8 = createWorld();
const t8 = { ...task('TASK-0006', 'active', 'in_progress'), updated_at: '2020-01-01T00:00:00.000Z' };
const by8 = new Map([[t8.id, t8]]);
syncSnapshot(world8, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [t8]));
run(world8, 60, by8);
check('a stale task on first load announces no start or pickup',
  world8.ticker.length === 0, world8.ticker.map((l: { text: string }) => l.text).join(' | '));
check('a task on first load waits until a work file changes', world8.agents[0]?.waiting === true && world8.agents[0]?.activity === 'idle');

// A removal for that task does not restart the work loop.
applyLiveEvent(world8, '/ws/tasks/active/TASK-0006/deliverables/a.pdf', 'unlink');
let worked8 = false;
for (let s = 0; s < 12; s++) {
  run(world8, 5, by8);
  const a = world8.agents[0];
  if (a && a.activity !== 'idle' && a.activity !== 'walk') worked8 = true;
}
check('a removed file does not put the agent back to work', !worked8 && world8.agents[0]?.waiting === true,
  `activity=${world8.agents[0]?.activity}`);

// A task genuinely moved to In Progress later is still announced.
const t8b = task('TASK-0007', 'active', 'in_progress');
by8.set(t8b.id, t8b);
syncSnapshot(world8, snap({ backlog: 0, active: 2, review: 0, done: 0 }, [t8, t8b]));
check('a task moved to In Progress after the floor opened is announced',
  world8.ticker.some((l: { text: string }) => /TASK-0007/.test(l.text)), world8.ticker.map((l: { text: string }) => l.text).join(' | '));

// --- Scenario 9: a task-file change or a new run log never wakes a waiting agent ---
for (const [path, patch] of [
  ['/ws/tasks/active/TASK-0008/executions/log.md', { last_execution_at: new Date().toISOString() }],
  ['/ws/tasks/active/TASK-0008/task.md', { updated_at: new Date().toISOString() }],
] as const) {
  const w = createWorld();
  const tt = { ...task('TASK-0008', 'active', 'in_progress'), updated_at: '2020-01-01T00:00:00.000Z' };
  const bt = new Map([[tt.id, tt]]);
  syncSnapshot(w, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [tt]));
  run(w, 10, bt);
  applyLiveEvent(w, path, 'change');
  const t2 = { ...tt, ...patch };
  bt.set(t2.id, t2);
  syncSnapshot(w, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [t2]));
  let worked = false;
  for (let s = 0; s < 6; s++) { run(w, 5, bt); const a = w.agents[0]; if (a && a.activity !== 'idle' && a.activity !== 'walk') worked = true; }
  check(`a change to ${path.split('/').slice(-2).join('/')} does not put a waiting agent to work`, !worked && w.agents[0]?.waiting === true,
    `activity=${w.agents[0]?.activity} waiting=${w.agents[0]?.waiting}`);
}

// A card moved to In Progress during the session: announced as a move only, and the agent waits.
{
  const w = createWorld();
  syncSnapshot(w, snap({ backlog: 1, active: 0, review: 0, done: 0 }, []));
  const tm = task('TASK-0009', 'active', 'in_progress');
  const bm = new Map([[tm.id, tm]]);
  syncSnapshot(w, snap({ backlog: 0, active: 1, review: 0, done: 0 }, [tm]));
  run(w, 30, bm);
  check('a card moved to In Progress is announced as a move, not a start',
    w.ticker.some((l: { text: string }) => /TASK-0009/.test(l.text)) && !w.ticker.some((l: { text: string }) => /started|picked up/i.test(l.text)),
    w.ticker.map((l: { text: string }) => l.text).join(' | '));
  check('a card moved to In Progress waits until a work file changes', w.agents[0]?.waiting === true, `activity=${w.agents[0]?.activity}`);
}

// --- Scenario 7: labels say what the file watcher saw, never "read" -------------
const labels = [
  classifyEvent('/ws/context/company/acme/note.md', 'change'),
  classifyEvent('/ws/stakeholders/people/stk-0001.md', 'add'),
  classifyEvent('/ws/tasks/active/T/deliverables/x.pdf', 'unlink'),
  classifyEvent('/ws/tasks/active/T/executions/log.md', 'add'),
];
check('no label claims a file was read', labels.every((l) => !/\bread\b/i.test(l.label)), labels.map((l) => l.label).join(' | '));
check('labels follow the event type',
  /changed/.test(labels[0].label) && /created/.test(labels[1].label) && /removed/.test(labels[2].label),
  labels.map((l) => l.label).join(' | '));
check('a removed file is not drawn as writing', labels[2].activity === null);
check('a changed context note is drawn as writing, not browsing', labels[0].activity === 'writing', String(labels[0].activity));
check('an execution log moves nobody', labels[3].activity === null);

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
