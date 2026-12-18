/**
 * Unit tests for the recording uploader. Run with: npm run test:recording-upload --workspace=ui
 */
import { BYTES_PER_SECOND, keepSaved, lostAudio, mayDiscard, mayRetry, RecordingUploader, savingChoice, type CompleteResult, type FinishResult, type SendResult, type StartTimer } from './recordingUpload';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const bytes = (n: number, value = 1) => new Uint8Array(n).fill(value);

/** A fictional server: stores what arrives, and answers from a script when there is one. */
function server(script: (offset: number, block: Uint8Array) => SendResult | null = () => null) {
  const stored: number[] = [];
  const send = async (offset: number, block: Uint8Array): Promise<SendResult> => {
    const scripted = script(offset, block);
    if (scripted) return scripted;
    if (offset !== stored.length) return { ok: false, retry: false, message: 'gap', offset: stored.length };
    stored.push(...block);
    return { ok: true, offset: stored.length };
  };
  return { stored, send };
}
const noWait = async () => {};

/** A fake clock: a wait ends only when the test moves time on. */
function fakeClock() {
  const pending: (() => void)[] = [];
  const waits: number[] = [];
  return {
    waits,
    sleep: (ms: number) => new Promise<void>((resolve) => { waits.push(ms); pending.push(resolve); }),
    /** Ends every wait so far, then lets the uploader run until it waits again. */
    async tick() { for (const r of pending.splice(0)) r(); await settle(); },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

/** Watches a promise without awaiting it. */
function watch<T>(promise: Promise<T>) {
  const box: { done: boolean; value?: T } = { done: false };
  void promise.then((value) => { box.done = true; box.value = value; });
  return box;
}

/** A fictional server that can be cut off: stores audio and finishes the recording only while reachable. */
function outage() {
  const stored: number[] = [];
  const finished: number[] = [];
  const state = { online: true };
  const send = async (offset: number, block: Uint8Array): Promise<SendResult> => {
    if (!state.online) return { ok: false, retry: true };
    if (offset !== stored.length) return { ok: false, retry: false, message: 'gap', offset: stored.length };
    stored.push(...block);
    return { ok: true, offset: stored.length };
  };
  const finish = async (offset: number): Promise<FinishResult> => {
    if (!state.online) throw new Error('offline');
    // As the real server: an empty recording cannot be finished.
    if (offset === 0 && stored.length === 0) return { ok: false, retry: false, message: 'Nothing was recorded; discard this meeting instead' };
    if (offset !== stored.length) return { ok: false, retry: false, message: 'Audio is still on its way', offset: stored.length };
    finished.push(offset);
    return { ok: true };
  };
  return { stored, finished, state, send, finish };
}

/** Fake deadline timers: each fires only when the test says so. */
function fakeTimers() {
  const timers: { ms: number; fire: () => void; cleared: boolean }[] = [];
  const start: StartTimer = (ms, fire) => { const t = { ms, fire, cleared: false }; timers.push(t); return () => { t.cleared = true; }; };
  return { timers, start, fireAll() { for (const t of timers.splice(0)) if (!t.cleared) t.fire(); } };
}

async function reviewFollowUps(): Promise<void> {
  // A request that stays open without an answer: its deadline aborts it, the page says it is offline and tries again.
  const net = outage();
  const clock = fakeClock();
  const deadlines = fakeTimers();
  const signals: AbortSignal[] = [];
  let stall = true;
  const stalled = new RecordingUploader({
    send: (offset, block, signal) => { signals.push(signal); return stall ? new Promise<SendResult>(() => {}) : net.send(offset, block); },
    sleep: clock.sleep, startTimer: deadlines.start, sendDeadline: 20_000, maxBlock: 4,
  });
  stalled.add(bytes(4));
  const saving = watch(stalled.complete(net.finish));
  await settle();
  check('a stalled first send is still waiting before its deadline', !stalled.offline && signals.length === 1 && deadlines.timers[0]?.ms === 20_000);
  deadlines.fireAll();
  await settle();
  check('when its deadline passes the request is aborted and the page shows the server as unreachable',
    signals[0]!.aborted && stalled.offline && !stalled.failed && savingChoice({ saved: stalled.saved, unsent: stalled.unsaved, offline: stalled.offline, gaveUp: false }) === 'keep-trying');
  stall = false;
  await clock.tick();
  check('after a stalled send, the next try goes through', signals.length === 2 && saving.done && net.finished.join() === '4');

  // A finish that stalls: aborted at its deadline, then done on the next try.
  const net2 = outage();
  const clock2 = fakeClock();
  const deadlines2 = fakeTimers();
  let finishes = 0;
  const sealing = new RecordingUploader({
    send: net2.send, sleep: clock2.sleep, startTimer: deadlines2.start, maxBlock: 4,
    finishDeadline: 120_000,
  });
  sealing.add(bytes(4));
  const saving2 = watch(sealing.complete((offset, signal) => (++finishes === 1 ? new Promise<FinishResult>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) : net2.finish(offset))));
  await settle();
  deadlines2.fireAll();
  await settle();
  check('a stalled finish is aborted at its deadline and the page shows it is waiting for the server', !saving2.done && sealing.offline && finishes === 1);
  await clock2.tick();
  check('the finish succeeds on its next try', saving2.done && (saving2.value as CompleteResult).ok && net2.finished.join() === '4' && finishes === 2);

  // The server is away before it confirmed anything: stopping would throw the only copy away, so it is not offered.
  const net3 = outage();
  net3.state.online = false;
  const clock3 = fakeClock();
  const nothingYet = new RecordingUploader({ send: net3.send, sleep: clock3.sleep, maxBlock: 4 });
  nothingYet.add(bytes(6));
  const saving3 = watch(nothingYet.complete(net3.finish));
  await clock3.tick();
  const state3 = { saved: nothingYet.saved, unsent: nothingYet.unsaved, offline: nothingYet.offline, gaveUp: nothingYet.gaveUp };
  const dropped3 = nothingYet.abandon();
  await settle();
  check('with nothing confirmed, Keep trying is offered instead of Stop trying, and giving up keeps the audio',
    savingChoice(state3) === 'keep-trying' && dropped3 === 0 && !nothingYet.gaveUp && nothingYet.unsaved === 6 && !saving3.done && net3.finished.length === 0);
  net3.state.online = true;
  nothingYet.retryNow(); // Keep trying: no wait for the next try
  await settle();
  await settle();
  check('Keep trying tries again at once, and everything is finished when the server is back',
    saving3.done && JSON.stringify(saving3.value) === JSON.stringify({ ok: true, offset: 6 }) && net3.finished.join() === '6');
  check('with audio confirmed saved, Stop trying is offered', savingChoice({ saved: 4, unsent: 2, offline: true, gaveUp: false }) === 'stop-trying'
    && savingChoice({ saved: 4, unsent: 2, offline: false, gaveUp: false }) === null);

  // A Discard dialog opened while saving, confirmed after that recording finished: nothing is deleted.
  check('a Discard confirmed while the recording is active applies to it', mayDiscard('stopping', 'm1', 'm1') && mayDiscard('running', 'm1', 'm1'));
  check('a Discard confirmed after the save finished, or for another recording, deletes nothing',
    !mayDiscard('idle', null, 'm1') && !mayDiscard('stopping', null, 'm1') && !mayDiscard('running', 'm2', 'm1'));

  // Half a second at the end did not reach the server: said, never rounded away.
  const net4 = outage();
  const clock4 = fakeClock();
  const short = new RecordingUploader({ send: net4.send, sleep: clock4.sleep });
  short.add(bytes(BYTES_PER_SECOND));
  await short.flush();
  net4.state.online = false;
  short.add(bytes(BYTES_PER_SECOND / 2, 2));
  const saving4 = watch(short.complete(net4.finish));
  await clock4.tick();
  short.abandon();
  net4.state.online = true;
  await clock4.tick();
  const result4 = saving4.value as { ok: true; offset: number };
  const loss = lostAudio(short.captured - result4.offset);
  check('a lost half second is reported as less than a second, measured from the final confirmed offset',
    saving4.done && result4.offset === BYTES_PER_SECOND && !loss.none && loss.lessThanASecond);
  check('no loss and whole seconds are told apart', lostAudio(0).none && JSON.stringify(lostAudio(3 * BYTES_PER_SECOND)) === JSON.stringify({ none: false, lessThanASecond: false, seconds: 3 }));
}

async function stopAndSave(): Promise<void> {
  // Stop and save while the server is away: it keeps trying, and never fails on its own.
  const net = outage();
  const clock = fakeClock();
  const keepTrying = new RecordingUploader({ send: net.send, sleep: clock.sleep, maxBlock: 4 });
  keepTrying.add(bytes(4));
  await keepTrying.flush();
  net.state.online = false;
  keepTrying.add(bytes(4, 2));
  const saving = watch(keepTrying.complete(net.finish));
  await settle();
  for (let i = 0; i < 8; i++) await clock.tick();
  check('stop and save keeps retrying through an outage, waiting at most 30 s', !saving.done && !keepTrying.failed && keepTrying.offline
    && clock.waits.length >= 8 && Math.max(...clock.waits) === 30_000 && keepTrying.saved === 4 && keepTrying.unsaved === 4, clock.waits.join(','));
  net.state.online = true;
  await clock.tick();
  check('when the network returns, everything is sent and the recording is finished with all of it',
    saving.done && (saving.value as CompleteResult).ok && net.finished.join() === '8' && keepTrying.saved === 8 && !keepTrying.offline);

  // The user stops waiting: what the server confirmed is finished at once, the unsent tail is never called saved.
  const net2 = outage();
  const clock2 = fakeClock();
  const givingUp = new RecordingUploader({ send: net2.send, sleep: clock2.sleep, maxBlock: 4 });
  givingUp.add(bytes(4));
  await givingUp.flush();
  net2.state.online = false;
  givingUp.add(bytes(6, 2));
  const saving2 = watch(givingUp.complete(net2.finish));
  await clock2.tick();
  net2.state.online = true; // the server is back, but the page is still waiting out a retry
  const dropped = givingUp.abandon();
  await settle();
  check('giving up drops only the unsent bytes and finishes with the confirmed ones, without waiting for the clock',
    dropped === 6 && givingUp.abandoned === 6 && saving2.done && JSON.stringify(saving2.value) === JSON.stringify({ ok: true, offset: 4 })
    && net2.finished.join() === '4' && net2.stored.length === 4 && givingUp.saved === 4 && givingUp.unsaved === 0);

  // Given up while the server is still away: it finishes with the confirmed audio once contact returns.
  const net3 = outage();
  const clock3 = fakeClock();
  const later = new RecordingUploader({ send: net3.send, sleep: clock3.sleep, maxBlock: 4 });
  later.add(bytes(4));
  await later.flush();
  net3.state.online = false;
  later.add(bytes(4, 2));
  const saving3 = watch(later.complete(net3.finish));
  await clock3.tick();
  later.abandon();
  await settle();
  for (let i = 0; i < 3; i++) await clock3.tick();
  check('after giving up it waits for the server to finish, and never counts the dropped audio', !saving3.done && later.offline && later.saved === 4 && net3.finished.length === 0);
  net3.state.online = true;
  await clock3.tick();
  check('when contact returns the recording is finished with what the server confirmed',
    saving3.done && JSON.stringify(saving3.value) === JSON.stringify({ ok: true, offset: 4 }) && net3.finished.join() === '4' && later.saved === 4);

  // A send that never answers: giving up does not wait for it, and audio the server did store is kept.
  const hung = outage();
  let release!: (r: SendResult) => void;
  let sends = 0;
  const stuck = new RecordingUploader({
    send: (offset, block) => {
      // The second block is stored, but its reply never comes.
      if (++sends === 2) return new Promise((r) => { release = r; void hung.send(offset, block); });
      return hung.send(offset, block);
    },
    sleep: fakeClock().sleep, maxBlock: 4,
  });
  stuck.add(bytes(8));
  const saving4 = watch(stuck.complete(hung.finish));
  await settle();
  stuck.abandon();
  await settle();
  check('a send that never answers does not hold up giving up; what the server stored meanwhile is kept',
    saving4.done && JSON.stringify(saving4.value) === JSON.stringify({ ok: true, offset: 8 }) && hung.finished.join() === '8');
  release({ ok: true, offset: 8 });

  // Discard stays possible while saving waits.
  const net5 = outage();
  net5.state.online = false;
  const discarding = new RecordingUploader({ send: net5.send, sleep: fakeClock().sleep });
  discarding.add(bytes(4));
  const saving5 = watch(discarding.complete(net5.finish));
  await settle();
  discarding.cancel();
  await settle();
  check('discard ends saving at once, and nothing is finished', saving5.done && 'discarded' in (saving5.value as object) && net5.finished.length === 0);
}

async function main(): Promise<void> {
  const plain = server();
  const uploader = new RecordingUploader({ send: plain.send, sleep: noWait, maxBlock: 4 });
  uploader.add(bytes(6, 1));
  uploader.add(bytes(4, 2));
  check('what is captured waits until it is stored', uploader.captured === 10 && uploader.saved === 0 && uploader.unsaved === 10);
  await uploader.flush();
  check('blocks arrive in order, split to the limit', plain.stored.join('') === '1111112222' && uploader.saved === 10 && uploader.unsaved === 0);

  // The network drops: nothing is lost, and the same bytes are sent again.
  let drops = 3;
  const flaky = server(() => (drops-- > 0 ? { ok: false, retry: true } : null));
  const waits: number[] = [];
  const retrying = new RecordingUploader({ send: flaky.send, sleep: async (ms) => { waits.push(ms); }, maxBlock: 4 });
  retrying.add(bytes(6));
  await retrying.flush();
  check('a failed send is retried, waiting longer each time', waits.join(',') === '1000,2000,4000' && flaky.stored.length === 6);

  // A thrown fetch counts as a retry too.
  let thrown = false;
  const offline = new RecordingUploader({
    send: async (_o, block) => { if (!thrown) { thrown = true; throw new Error('offline'); } return { ok: true, offset: block.length }; },
    sleep: noWait,
  });
  offline.add(bytes(4));
  await offline.flush();
  check('a network error is retried', offline.saved === 4 && !offline.failed);

  // The reply was lost after the server stored it.
  let lost = true;
  const ahead = server();
  const lostReply = new RecordingUploader({
    send: async (offset, block) => {
      const result = await ahead.send(offset, block);
      if (lost) { lost = false; return { ok: false, retry: false, message: 'gap', offset: 4 }; }
      return result;
    },
    sleep: noWait, maxBlock: 4,
  });
  lostReply.add(bytes(8));
  await lostReply.flush();
  check('bytes the server already has are not sent again', lostReply.saved === 8 && !lostReply.failed && ahead.stored.length === 8);

  // A refusal stops it, with the reason, and keeps what was saved.
  let count = 0;
  const refused = new RecordingUploader({
    send: async (_o, block) => (++count === 2 ? { ok: false, retry: false, message: 'The disk is full' } : { ok: true, offset: block.length }),
    sleep: noWait, maxBlock: 4,
  });
  refused.add(bytes(8));
  await refused.flush();
  refused.add(bytes(2));
  check('a refusal stops recording, says why and keeps the count of what was saved', refused.failed === 'The disk is full' && refused.saved === 4 && refused.captured === 8);

  // A server that says it holds less than was acknowledged is never papered over.
  const behind = new RecordingUploader({
    send: async (offset) => (offset === 0 ? { ok: true, offset: 4 } : { ok: false, retry: false, message: 'Audio is missing', offset: 0 }),
    sleep: noWait, maxBlock: 4,
  });
  behind.add(bytes(8));
  await behind.flush();
  check('a server behind what it acknowledged stops the recording', behind.failed === 'Audio is missing' && behind.saved === 4);

  // The server stays away for too long: recording stops visibly, not silently.
  const full = new RecordingUploader({ send: async () => ({ ok: false, retry: true }), sleep: noWait, maxBacklog: 6 });
  full.add(bytes(4));
  full.add(bytes(4));
  check('a full backlog stops the recording, with the reason', Boolean(full.failed?.includes('too long')) && full.captured === 4);

  // The backlog fills while a send is out; its reply still counts, and nothing breaks.
  let answer!: (r: SendResult) => void;
  const slow = new RecordingUploader({ send: () => new Promise((r) => { answer = r; }), sleep: noWait, maxBacklog: 6, maxBlock: 4 });
  slow.add(bytes(4));
  const pending = slow.flush();
  slow.add(bytes(4));
  answer({ ok: true, offset: 4 });
  await pending;
  check('a reply after the backlog filled is counted and does not break', Boolean(slow.failed) && slow.saved === 4 && slow.unsaved === 0);

  // Cancelled while waiting to retry: nothing is sent after that.
  let sends = 0;
  const cancelled = new RecordingUploader({ send: async () => { sends++; return { ok: false, retry: true }; }, sleep: async () => { cancelled.cancel(); } });
  cancelled.add(bytes(4));
  await cancelled.flush();
  cancelled.add(bytes(4));
  check('after cancel nothing is sent or kept', sends === 1 && cancelled.unsaved === 0);

  // Two flushes at once share one run.
  let calls = 0;
  const once = new RecordingUploader({ send: async (_o, block) => { calls++; return { ok: true, offset: block.length }; }, sleep: noWait });
  once.add(bytes(4));
  await Promise.all([once.flush(), once.flush()]);
  check('two flushes at once send a block once', calls === 1);

  await stopAndSave();
  await reviewFollowUps();
  await diskAndKeep();

  console.log(failures ? `\n${failures} failed` : '\nAll recording upload tests passed');
  process.exit(failures ? 1 : 0);
}

/** A nearly full disk waits instead of ending the recording; a recording that ends anyway keeps what was stored. */
async function diskAndKeep(): Promise<void> {
  check('a nearly full disk (507) is waited out', mayRetry(507));
  check('a restart or overload is waited out', mayRetry(500) && mayRetry(503) && mayRetry(429));
  check('a refusal is final', !mayRetry(409) && !mayRetry(413) && !mayRetry(400));

  // The disk is full for a while, then has room again: nothing is lost and the uploader never fails.
  let full = true;
  const disk = server(() => (full ? { ok: false, retry: true } : null));
  const diskClock = fakeClock();
  const up = new RecordingUploader({ send: disk.send, sleep: diskClock.sleep });
  up.add(bytes(6));
  const sending = up.flush();
  await settle();
  await diskClock.tick();
  check('while the disk is full the audio waits in the page', up.unsaved === 6 && up.failed === null && up.offline && diskClock.waits.length === 2);
  full = false;
  await diskClock.tick();
  await sending;
  check('once there is room it is all stored', disk.stored.length === 6 && up.unsaved === 0 && up.failed === null);

  const seen: number[] = [];
  check('keeps what was stored', await keepSaved(10, async (offset) => { seen.push(offset); return { ok: true }; }) && seen.join() === '10');
  seen.length = 0;
  check('keeps a block stored after the last reply too',
    await keepSaved(10, async (offset) => { seen.push(offset); return offset === 10 ? { ok: false, retry: false, message: 'on its way', offset: 14 } : { ok: true }; }) && seen.join() === '10,14');
  let tries = 0;
  check('an offset that keeps moving is tried twice at most',
    !(await keepSaved(10, async (offset) => { tries++; return { ok: false, retry: false, message: 'on its way', offset: offset + 2 }; })) && tries === 2);
  check('the same offset again is not tried again', !(await keepSaved(10, async () => ({ ok: false, retry: false, message: 'x', offset: 10 }))));
  check('nothing stored: nothing to keep', !(await keepSaved(0, async () => ({ ok: true }))));
  check('a refusal without a newer offset is left to the Meetings page', !(await keepSaved(10, async () => ({ ok: false, retry: false, message: 'gone' }))));
  check('an older offset is never sealed', !(await keepSaved(10, async () => ({ ok: false, retry: false, message: 'x', offset: 8 }))));
  check('a server that cannot be reached is left to the Meetings page', !(await keepSaved(10, async () => ({ ok: false, retry: true }))));
  check('a server that never answers is left to the Meetings page',
    !(await keepSaved(10, () => new Promise<FinishResult>(() => undefined), (_ms, fire) => { setTimeout(fire, 0); return () => undefined; })));
}

void main();
