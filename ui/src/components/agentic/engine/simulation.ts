import { tr } from '@/i18n/current';
import {
  DESKS,
  LANE_BOTTOM,
  LANE_TOP,
  REST_SPOTS,
  SHELF,
  WORKSTATIONS,
  Point,
  Station,
  WALK_SPEED,
  routeTo,
} from './scene';
import { Activity, Destination, Effect, FloorAgent, TickerLine, WorldState } from './types';
import { ActivityTask, AgentActivitySnapshot } from './activityTypes';

/** How long each non-walking phase lasts, in milliseconds. */
const PHASE_MS: Record<Activity, number> = {
  idle: 2600,
  walk: 0,
  pickup: 750,
  reading: 2600,
  browsing: 3200,
  searching: 3000,
  thinking: 1500,
  writing: 4200,
  delivering: 900,
  celebrating: 1100,
};

/**
 * What an agent does while its task is genuinely in progress. It repeats: the
 * agent keeps reading, researching and writing for as long as the task file
 * says the work is still open.
 *
 * Handing the work in is deliberately NOT part of this loop. A delivery only
 * happens when the task's real status leaves In Progress — otherwise the floor
 * would show work being handed over while it is still being done.
 */
const WORK_LOOP: Activity[] = ['reading', 'browsing', 'searching', 'thinking', 'writing'];

function now(): number {
  return performance.now();
}

function hashSeed(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h;
}

/** Where an activity happens. Walking targets are derived from this. */
function stationFor(activity: Activity, agent: FloorAgent): Station | null {
  switch (activity) {
    case 'pickup':
    case 'reading':
      return DESKS().backlog;
    case 'browsing':
      return SHELF();
    case 'searching':
    case 'thinking':
    case 'writing':
      return WORKSTATIONS[hashSeed(agent.id) % WORKSTATIONS.length];
    case 'delivering':
    case 'celebrating':
      return agent.destination === 'done' ? DESKS().done : DESKS().review;
    default:
      return null;
  }
}

function carryingFor(activity: Activity): FloorAgent['carrying'] {
  switch (activity) {
    case 'pickup':
    case 'reading':
      return 'paper';
    case 'browsing':
      return 'books';
    case 'searching':
    case 'thinking':
      return 'paper';
    case 'writing':
      return 'none';
    case 'delivering':
      return 'paper';
    default:
      return 'none';
  }
}

/** Short label describing an activity, used in the HUD and the ticker. */
export function describeActivity(activity: Activity): string {
  switch (activity) {
    case 'idle': return tr('simulation.waitingForWork');
    case 'walk': return tr('simulation.crossingTheFloor');
    case 'pickup': return tr('simulation.takingATaskOffThe');
    case 'reading': return tr('simulation.readingTheTaskBrief');
    case 'browsing': return tr('simulation.pullingContextAndStakeholderNotes');
    case 'searching': return tr('simulation.researchingAtTheTerminal');
    case 'thinking': return tr('simulation.workingOutTheApproach');
    case 'writing': return tr('simulation.writingTheDeliverable');
    case 'delivering': return tr('simulation.handingTheWorkIn');
    case 'celebrating': return tr('simulation.handedIn');
    default: return activity;
  }
}

function makeEffect(
  kind: Effect['kind'],
  x: number,
  y: number,
  durationMs: number,
  text?: string,
  colour?: string,
): Effect {
  const effect: Effect = { kind, x, y, start: now(), durationMs };
  if (text !== undefined) effect.text = text;
  if (colour !== undefined) effect.colour = colour;
  return effect;
}

export function createWorld(): WorldState {
  return {
    agents: [],
    effects: [],
    ticker: [],
    piles: {
      backlog: { target: 0, shown: 0 },
      active: { target: 0, shown: 0 },
      review: { target: 0, shown: 0 },
      done: { target: 0, shown: 0 },
    },
    initialized: false,
    lastLiveEventAt: 0,
    delivered: 0,
    caretaker: null,
  };
}

function pushTicker(world: WorldState, text: string, live: boolean): void {
  world.ticker.unshift({
    id: `${now()}-${Math.random().toString(36).slice(2, 7)}`,
    text,
    at: Date.now(),
    live,
  });
  if (world.ticker.length > 40) world.ticker.length = 40;
}

/** Pick a resting spot that no other agent is standing on. */
function freeRestSpot(world: WorldState, id: string): Point {
  const taken = new Set(
    world.agents
      .filter((a) => a.id !== id && a.activity === 'idle')
      .map((a) => `${Math.round(a.pos.x)},${Math.round(a.pos.y)}`),
  );
  const start = hashSeed(id) % REST_SPOTS.length;
  for (let i = 0; i < REST_SPOTS.length; i++) {
    const spot = REST_SPOTS[(start + i) % REST_SPOTS.length];
    if (!taken.has(`${spot.x},${spot.y}`)) return { ...spot };
  }
  return { ...REST_SPOTS[start] };
}

/** The first deliverable that is not finished yet — that is what gets written. */
function pendingFormat(task: ActivityTask): string | undefined {
  const pending = task.deliverables.find((d) => d.status !== 'complete');
  const chosen = pending ?? task.deliverables[0];
  return chosen?.format;
}

function spawnAgent(world: WorldState, task: ActivityTask): FloorAgent {
  const agent: FloorAgent = {
    id: task.id,
    taskId: task.id,
    taskTitle: task.title,
    agentName: task.agent ?? 'assistant',
    priority: task.priority,
    pos: freeRestSpot(world, task.id),
    facing: 'down',
    path: [],
    activity: 'idle',
    pending: null,
    station: null,
    carrying: 'none',
    destination: 'review',
    phaseStart: now(),
    phaseMs: 400,
    stage: 'arriving',
    loopIndex: -1,
    blocked: task.status === 'blocked',
    waiting: false,
    workAt: 0,
    signal: null,
    expired: false,
    seed: hashSeed(task.id) % 1000,
  };
  const format = pendingFormat(task);
  if (format) agent.outputFormat = format;
  return agent;
}

/**
 * Lateral offset so several agents using the same station stand side by side
 * instead of on top of each other. Deterministic per agent, so nobody shuffles.
 */
function stationOffset(agent: FloorAgent, station: Station): number {
  const spread = station.id.startsWith('desk-') ? 13 : 11;
  const slot = hashSeed(agent.id) % 3;
  return (slot - 1) * spread;
}

function startActivity(agent: FloorAgent, activity: Activity): void {
  agent.activity = activity;
  agent.pending = null;
  agent.phaseStart = now();
  agent.phaseMs = PHASE_MS[activity];
  agent.carrying = carryingFor(activity);
  if (
    activity === 'browsing' ||
    activity === 'searching' ||
    activity === 'thinking' ||
    activity === 'writing' ||
    activity === 'delivering'
  ) {
    agent.facing = 'up';
  } else {
    agent.facing = 'down';
  }
}

/** Send the agent walking to `activity`'s station, then start that activity. */
function goTo(world: WorldState, agent: FloorAgent, activity: Activity): void {
  const station = stationFor(activity, agent);
  agent.pending = activity;
  agent.station = station;
  if (!station) {
    startActivity(agent, activity);
    return;
  }
  const stand = { x: station.anchor.x + stationOffset(agent, station), y: station.anchor.y };
  agent.path = routeTo(agent.pos, stand, station.lane);
  agent.activity = 'walk';
  agent.phaseStart = now();
  agent.phaseMs = 0;
  // While walking the agent keeps whatever the destination activity needs, so
  // it is visibly carrying the brief on its way to the shelf or the terminal.
  agent.carrying = carryingFor(activity === 'pickup' ? 'idle' : activity);
  world.effects.push(makeEffect('dust', agent.pos.x, agent.pos.y, 420));
}

/** Walk the agent to a rest spot and leave the floor once it gets there. */
function leaveFloor(world: WorldState, agent: FloorAgent): void {
  agent.stage = 'leaving';
  agent.carrying = 'none';
  agent.path = routeTo(agent.pos, freeRestSpot(world, agent.id), LANE_BOTTOM);
  agent.activity = 'walk';
  agent.pending = 'idle';
}

/**
 * Move to the next step of the work loop, skipping steps this task does not
 * involve — no context refs means no trip to the bookshelf, no deliverables
 * means nothing to write.
 */
function nextWorkStep(agent: FloorAgent, task: ActivityTask | undefined): Activity {
  for (let i = 1; i <= WORK_LOOP.length; i++) {
    const index = (agent.loopIndex + i) % WORK_LOOP.length;
    const candidate = WORK_LOOP[index];
    if (candidate === 'browsing' && task && task.context_count + task.stakeholder_count === 0) {
      continue;
    }
    if (candidate === 'writing' && task && task.deliverables.length === 0) continue;
    agent.loopIndex = index;
    return candidate;
  }
  agent.loopIndex = 0;
  return WORK_LOOP[0];
}

/** Decide what an agent does after its current phase finishes. */
function advance(world: WorldState, agent: FloorAgent, task: ActivityTask | undefined): void {
  if (agent.stage === 'leaving') {
    agent.expired = true;
    return;
  }

  if (agent.stage === 'handover') {
    if (agent.activity === 'delivering') {
      startActivity(agent, 'celebrating');
      onEnterPhase(world, agent, 'celebrating');
      return;
    }
    leaveFloor(world, agent);
    return;
  }

  // A blocked task is not being worked on. The agent waits by the desk instead
  // of miming research it is not doing.
  if (agent.blocked) {
    startActivity(agent, 'idle');
    agent.phaseMs = 3000;
    return;
  }

  agent.stage = 'working';
  // Nothing real shows work on this task: wait by the desk instead of miming it.
  if (!recentlyActive(agent, task, Date.now())) {
    agent.waiting = true;
    startActivity(agent, 'idle');
    agent.phaseMs = 3000;
    return;
  }
  agent.waiting = false;
  goTo(world, agent, nextWorkStep(agent, task));
}

/** Move an agent along its path. Returns true when the walk finished. */
function stepWalk(agent: FloorAgent, dtSec: number): boolean {
  let budget = WALK_SPEED * dtSec;
  while (budget > 0 && agent.path.length > 0) {
    const target = agent.path[0];
    const dx = target.x - agent.pos.x;
    const dy = target.y - agent.pos.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.001) {
      agent.path.shift();
      continue;
    }
    // Face the direction of travel before moving, so a single-step hop to a
    // waypoint still turns the sprite.
    if (Math.abs(dx) > Math.abs(dy)) agent.facing = dx > 0 ? 'right' : 'left';
    else agent.facing = dy > 0 ? 'down' : 'up';

    if (dist <= budget) {
      agent.pos = { x: target.x, y: target.y };
      agent.path.shift();
      budget -= dist;
      continue;
    }
    agent.pos = { x: agent.pos.x + (dx / dist) * budget, y: agent.pos.y + (dy / dist) * budget };
    budget = 0;
  }
  return agent.path.length === 0;
}

/**
 * Effects fired when an agent enters a phase that deserves a flourish.
 *
 * Note that nothing here touches a pile count. Pile counts come from the
 * workspace and only from the workspace — a delivery animates the stack the
 * server has already reported, it never invents one.
 */
function onEnterPhase(world: WorldState, agent: FloorAgent, activity: Activity): void {
  if (activity === 'pickup') {
    world.effects.push(makeEffect('exclaim', agent.pos.x, agent.pos.y - 30, 900));
  }
  if (activity === 'delivering') {
    world.delivered += 1;
    world.effects.push(makeEffect('sparkle', agent.pos.x + 10, agent.pos.y - 40, 900));
    pushTicker(
      world,
      tr('simulation.movedTo', { taskId: agent.taskId, value: agent.destination === 'done' ? tr('done') : tr('simulation.needsReview') }),
      true,
    );
  }
  if (activity === 'celebrating') {
    world.effects.push(makeEffect('sparkle', agent.pos.x, agent.pos.y - 34, 800));
  }
}

/** Start the hand-in walk. Only ever called from a real status change. */
function beginHandover(world: WorldState, agent: FloorAgent, destination: Destination): void {
  agent.stage = 'handover';
  agent.destination = destination;
  agent.carrying = 'paper';
  goTo(world, agent, 'delivering');
}

/**
 * Reconcile the world with a fresh snapshot from the server.
 *
 * The snapshot is the single source of truth: pile counts are copied straight
 * across, agents are spawned for tasks that are really in progress, and an
 * agent hands its work in only because its task really changed status.
 */
export function syncSnapshot(world: WorldState, snapshot: AgentActivitySnapshot): void {
  // On the first snapshot the tasks were already in progress before the page opened: nothing "starts" or is
  // "picked up" now, so nothing is announced.
  const firstSnapshot = !world.initialized;
  world.piles.backlog.target = snapshot.counts.backlog;
  world.piles.active.target = snapshot.counts.active;
  world.piles.review.target = snapshot.counts.review;
  world.piles.done.target = snapshot.counts.done;

  if (!world.initialized) {
    // First snapshot: start the stacks at their real height rather than
    // animating up from zero.
    world.piles.backlog.shown = snapshot.counts.backlog;
    world.piles.active.shown = snapshot.counts.active;
    world.piles.review.shown = snapshot.counts.review;
    world.piles.done.shown = snapshot.counts.done;
    world.initialized = true;
  }

  const byId = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const active = snapshot.tasks.filter((t) => t.pile === 'active');
  const activeIds = new Set(active.map((t) => t.id));

  for (const task of active) {
    const existing = world.agents.find((a) => a.id === task.id);
    if (existing) {
      existing.taskTitle = task.title;
      existing.agentName = task.agent ?? existing.agentName;
      existing.priority = task.priority;
      existing.blocked = task.status === 'blocked';
      const format = pendingFormat(task);
      if (format) existing.outputFormat = format;
      // The task came back to In Progress mid hand-in (rework). Put the agent
      // back to work rather than letting it walk off.
      if (existing.stage === 'handover' || existing.stage === 'leaving') {
        existing.stage = 'working';
        existing.expired = false;
        pushTicker(world, tr('simulation.movedTo', { taskId: task.id, value: tr('board.columnInProgress') }), true);
        goTo(world, existing, nextWorkStep(existing, task));
      }
      continue;
    }
    const agent = spawnAgent(world, task);
    world.agents.push(agent);
    if (firstSnapshot) {
      // Already in progress before the page opened: nothing is announced, and with no work seen yet the agent waits.
      agent.stage = 'working';
      if (!agent.blocked) agent.waiting = true;
      startActivity(agent, 'idle');
      agent.phaseMs = 3000;
      continue;
    }
    // The status really changed now: say only that. Moving a card starts no assistant, so no "started" is claimed.
    pushTicker(world, tr('simulation.movedTo', { taskId: task.id, value: tr('board.columnInProgress') }), true);
    goTo(world, agent, 'pickup');
  }

  for (const agent of world.agents) {
    if (activeIds.has(agent.id)) continue;
    if (agent.stage === 'handover' || agent.stage === 'leaving') continue;

    const task = byId.get(agent.id);
    if (task?.pile === 'review') {
      beginHandover(world, agent, 'review');
    } else if (task?.pile === 'done') {
      beginHandover(world, agent, 'done');
    } else {
      // Sent back to the backlog, archived or deleted. Nothing was handed in,
      // so the agent just leaves.
      pushTicker(world, tr('simulation.leftInProgress', { taskId: agent.taskId }), true);
      leaveFloor(world, agent);
    }
  }
}

/** What the file watcher reported about a path. */
export type FileEventType = 'add' | 'change' | 'unlink';

/**
 * After this long without a real file change for a task, and without a change to the task itself, its agent waits
 * instead of working: the floor must never suggest work that is not happening.
 */
export const QUIET_MS = 5 * 60_000;

const THING = {
  log: 'simulation.thingExecutionLog',
  deliverable: 'simulation.thingDeliverable',
  context: 'simulation.thingContextNote',
  stakeholder: 'simulation.thingStakeholder',
  output: 'simulation.thingOutputTemplate',
  kaizen: 'simulation.thingKaizenNote',
  task: 'simulation.thingTaskFile',
  other: 'simulation.thingWorkspaceFile',
} as const;

/** The kind of file a path is, as the floor names it, and whether a change to it moves the agent. */
function thingOf(p: string): { key: (typeof THING)[keyof typeof THING]; moves: boolean } {
  if (p.includes('/executions/')) return { key: THING.log, moves: false };
  if (p.includes('/deliverables/')) return { key: THING.deliverable, moves: true };
  if (p.includes('/context/')) return { key: THING.context, moves: true };
  if (p.includes('/stakeholders/')) return { key: THING.stakeholder, moves: true };
  if (p.includes('/outputs/')) return { key: THING.output, moves: true };
  if (p.includes('/kaizen/')) return { key: THING.kaizen, moves: true };
  if (/\/tasks\/.*task\.md$/.test(p)) return { key: THING.task, moves: false };
  return { key: THING.other, moves: false };
}

/**
 * What a file change means for the floor, from what the watcher actually saw: a file created, changed or removed.
 * The watcher never sees a file being read, so no label says "read".
 *
 * A status change is deliberately not classified here. Status is read from the snapshot that follows the event, so
 * the floor reacts to what the file now says rather than guessing from the fact that it was touched.
 */
export function classifyEvent(path: string, type: FileEventType = 'change'): { activity: Activity | null; label: string } {
  const p = path.replace(/\\/g, '/');
  const thing = thingOf(p);
  const verb = type === 'add' ? 'simulation.fileCreated' : type === 'unlink' ? 'simulation.fileRemoved' : 'simulation.fileChanged';
  return { activity: thing.moves && type !== 'unlink' ? 'writing' : null, label: tr(verb, { thing: tr(thing.key) }) };
}

/**
 * The last known change for the agent's task, for "last change …" text only: a work file created or changed for it,
 * a change to the task itself, or its last run log. Null when nothing is known. It does not decide working or waiting
 * (see recentlyActive).
 */
export function lastActiveAt(agent: FloorAgent, task: ActivityTask | undefined): number | null {
  const times = [
    agent.workAt || NaN,
    task ? Date.parse(task.updated_at) : NaN,
    task?.last_execution_at ? Date.parse(task.last_execution_at) : NaN,
  ].filter((t) => Number.isFinite(t));
  return times.length ? Math.max(...times) : null;
}

/**
 * Whether a file that shows work (a deliverable, note, stakeholder file or template created or changed) changed for
 * this agent's task in the last few minutes. A change to the task file itself (a status move, a saved field) or a new
 * run log is not work in progress: moving a card to In Progress must never make the floor look busy.
 */
export function recentlyActive(agent: FloorAgent, _task: ActivityTask | undefined, nowMs: number): boolean {
  return agent.workAt > 0 && nowMs - agent.workAt < QUIET_MS;
}

/**
 * A real file change arrived.
 *
 * The agent is only steered when the path names its task, or when exactly one
 * agent is working and the attribution is therefore unambiguous. Guessing an
 * owner out of a crowd made the floor jitter without telling the truth.
 */
export function applyLiveEvent(world: WorldState, path: string, type: FileEventType = 'change'): void {
  const { activity, label } = classifyEvent(path, type);
  world.lastLiveEventAt = Date.now();

  const working = world.agents.filter((a) => a.stage === 'working' || a.stage === 'arriving');
  const named = world.agents.find((a) => a.taskId && path.includes(a.taskId));
  const owner = named ?? (working.length === 1 ? working[0] : undefined);

  if (!owner) {
    pushTicker(world, label, true);
    return;
  }

  pushTicker(world, `${owner.agentName} — ${label}`, true);
  owner.signal = { label, at: Date.now(), live: true };
  // Only a change that shows work wakes a waiting agent; a removal, the task file or a run log does not.
  if (activity) {
    owner.workAt = Date.now();
    owner.waiting = false;
  }

  // Never interrupt a hand-in or an exit walk; those follow the task's status.
  if (!activity || owner.stage === 'handover' || owner.stage === 'leaving') return;
  if (owner.blocked) return;

  const idx = WORK_LOOP.indexOf(activity);
  if (idx >= 0) owner.loopIndex = idx;
  owner.stage = 'working';
  goTo(world, owner, activity);
}

/**
 * Places the caretaker drifts between when the floor is empty. These are not
 * work stations — the caretaker is scenery, so the room is not a dead screen
 * when nothing is in progress.
 */
const CARETAKER_SPOTS: Point[] = [
  { x: 106, y: LANE_TOP },
  { x: 240, y: LANE_TOP },
  { x: 396, y: LANE_TOP },
  { x: 60, y: 194 },
  { x: 240, y: 194 },
  { x: 420, y: 194 },
  { x: 132, y: 252 },
  { x: 336, y: 252 },
];

function makeCaretaker(): FloorAgent {
  return {
    id: '__caretaker__',
    taskId: '',
    taskTitle: '',
    agentName: 'caretaker',
    priority: 'low',
    pos: { x: 240, y: 252 },
    facing: 'down',
    path: [],
    activity: 'idle',
    pending: null,
    station: null,
    carrying: 'none',
    destination: 'review',
    phaseStart: now(),
    phaseMs: 2000,
    stage: 'working',
    loopIndex: 0,
    blocked: false,
    waiting: false,
    workAt: 0,
    signal: null,
    expired: false,
    seed: 0,
  };
}

/**
 * Keep the caretaker in step with the floor: present and wandering while no
 * agent is working, gone the moment real work starts.
 */
function updateCaretaker(world: WorldState, dtSec: number): void {
  if (world.agents.length > 0) {
    world.caretaker = null;
    return;
  }
  if (!world.caretaker) {
    world.caretaker = makeCaretaker();
    return;
  }

  const care = world.caretaker;
  const t = now();

  if (care.activity === 'walk') {
    if (stepWalk(care, dtSec)) {
      care.activity = 'idle';
      care.facing = 'down';
      care.phaseStart = t;
      care.phaseMs = 2600 + Math.random() * 3200;
    }
    return;
  }

  if (t - care.phaseStart >= care.phaseMs) {
    const target = CARETAKER_SPOTS[Math.floor(Math.random() * CARETAKER_SPOTS.length)];
    const lane = target.y <= LANE_TOP + 4 ? LANE_TOP : LANE_BOTTOM;
    care.path = routeTo(care.pos, target, lane);
    care.activity = 'walk';
    care.phaseStart = t;
  }
}

/** Ease a pile's drawn height toward the real count. */
function easePile(pile: { target: number; shown: number }, dtSec: number): void {
  const diff = pile.target - pile.shown;
  if (Math.abs(diff) < 0.02) {
    pile.shown = pile.target;
    return;
  }
  pile.shown += diff * Math.min(1, dtSec * 4);
}

/** Advance the whole world by `dtSec` seconds. */
export function tick(world: WorldState, dtSec: number, tasksById: Map<string, ActivityTask>): void {
  const t = now();

  for (const agent of world.agents) {
    if (agent.activity === 'walk') {
      const arrived = stepWalk(agent, dtSec);
      if (!arrived) continue;

      if (agent.stage === 'leaving') {
        agent.expired = true;
        continue;
      }
      if (agent.pending) {
        const next = agent.pending;
        startActivity(agent, next);
        onEnterPhase(world, agent, next);
      }
      continue;
    }

    if (t - agent.phaseStart >= agent.phaseMs) {
      advance(world, agent, tasksById.get(agent.taskId));
    }
  }

  world.agents = world.agents.filter((a) => !a.expired);

  updateCaretaker(world, dtSec);

  world.effects = world.effects.filter((e) => t - e.start < e.durationMs);

  easePile(world.piles.backlog, dtSec);
  easePile(world.piles.active, dtSec);
  easePile(world.piles.review, dtSec);
  easePile(world.piles.done, dtSec);
}

export type { TickerLine };
