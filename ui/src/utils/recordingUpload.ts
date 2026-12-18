import { tr } from '@/i18n/current';
/**
 * Sends recorded audio to the server, one block at a time, and keeps what is not stored yet. Nothing here touches the
 * browser's audio or the network directly, so every failure can be tested. `saved` only grows when the server says
 * so: the page shows it next to what was captured, because only saved audio survives a crash of the page.
 */

/** 16 kHz, 16-bit, mono. */
export const BYTES_PER_SECOND = 32_000;
/** Half a megabyte: under the server's limit for a block, and quick to send after an outage. */
const MAX_BLOCK = 512 * 1024;
/** What may wait in memory while the server cannot be reached: 30 minutes. After that, recording stops visibly. */
export const MAX_BACKLOG = 30 * 60 * BYTES_PER_SECOND;

/** The server's answer: stored up to `offset`; try again later; or a refusal, with where it stands if it knows. */
export type SendResult = { ok: true; offset: number } | { ok: false; retry: true } | { ok: false; retry: false; message: string; offset?: number };

/** The server's answer to finishing the recording at an offset; `offset` is what it holds, when it says. */
export type FinishResult = { ok: true } | { ok: false; retry: true } | { ok: false; retry: false; message: string; offset?: number };

/** How saving ended: finished at `offset` (bytes the server holds), refused, or discarded meanwhile. */
export type CompleteResult = { ok: true; offset: number } | { ok: false; message: string } | { ok: false; discarded: true };

/** Starts a timer that calls `fire` after `ms`; returns how to clear it. */
export type StartTimer = (ms: number, fire: () => void) => () => void;
const realTimer: StartTimer = (ms, fire) => { const id = setTimeout(fire, ms); return () => clearTimeout(id); };

/** How long one request may take before it is given up and tried again: a stalled connection never answers. */
export const SEND_DEADLINE_MS = 20_000;
/** Finishing reads the whole recording on the server, so it may take longer. */
export const FINISH_DEADLINE_MS = 120_000;

/**
 * Runs one request with a deadline: when it passes, the request is aborted and this rejects, so the caller treats it
 * like a lost connection (try again) instead of waiting forever.
 */
export function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, startTimer: StartTimer = realTimer): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const clear = startTimer(ms, () => { controller.abort(); reject(new Error('The server did not answer in time')); });
    run(controller.signal).then((value) => { clear(); resolve(value); }, (err: unknown) => { clear(); reject(err); });
  });
}

/**
 * Whether a refusal from the server is for a moment, so the audio waits in the page and is sent again: a restart or a
 * crash (5xx), too many requests (429), and a disk that is nearly full (507). The free space of a nearly full disk
 * moves by gigabytes (the system's swap and snapshots share it), and an hour of audio is about 115 MB: one refusal must
 * not end a meeting's recording. Everything else is final.
 */
export function mayRetry(status: number): boolean {
  return status >= 500 || status === 429;
}

/** How long sealing what was saved of a recording that stopped may take. */
export const KEEP_DEADLINE_MS = 15_000;

/**
 * A recording that stopped on its own (the server refused its audio for good): seals what the server stored, at
 * `saved` bytes, and queues the meeting, as Stop and save would have. A block the server stored after the last reply to
 * the page counts too. False when it could not: the meeting then waits on the Meetings page, where Finish does the same.
 */
export async function keepSaved(saved: number, finish: (offset: number, signal: AbortSignal) => Promise<FinishResult>, startTimer: StartTimer = realTimer): Promise<boolean> {
  if (saved <= 0) return false;
  let offset = saved;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await withDeadline((signal) => finish(offset, signal), KEEP_DEADLINE_MS, startTimer).catch(() => null);
    if (result?.ok) return true;
    if (!result || result.retry || result.offset === undefined || result.offset <= offset) return false;
    offset = result.offset;
  }
  return false;
}

/**
 * What the banner offers while saving waits for an unreachable server. With audio confirmed saved, the user may stop
 * trying and finish with it. With nothing confirmed there is nothing to finish with, so stopping would throw the
 * whole recording away: only keep trying (or the separate Discard) is offered.
 */
export function savingChoice(s: { saved: number; unsent: number; offline: boolean; gaveUp: boolean }): 'stop-trying' | 'keep-trying' | null {
  if (!s.offline || s.gaveUp || s.unsent <= 0) return null;
  return s.saved > 0 ? 'stop-trying' : 'keep-trying';
}

/**
 * A Discard confirmed in a dialog deletes only the recording it was opened for, and only while that one is still
 * being recorded or saved: once it finished (or another one started), the old dialog must not delete anything.
 */
export function mayDiscard(phase: string, activeMeetingId: string | null, expected: string | undefined): boolean {
  if (phase !== 'running' && phase !== 'stopping') return false;
  return expected === undefined || activeMeetingId === expected;
}

/** Audio that never reached the server, to say so: none, less than a second, or whole seconds. Never hidden by rounding. */
export function lostAudio(bytes: number): { none: true } | { none: false; lessThanASecond: boolean; seconds: number } {
  if (bytes <= 0) return { none: true };
  return { none: false, lessThanASecond: bytes < BYTES_PER_SECOND, seconds: Math.round(bytes / BYTES_PER_SECOND) };
}

export interface UploaderOptions {
  /** One send; `signal` aborts it when its deadline passes. */
  send: (offset: number, block: Uint8Array, signal: AbortSignal) => Promise<SendResult>;
  sleep?: (ms: number) => Promise<void>;
  onChange?: () => void;
  maxBacklog?: number;
  maxBlock?: number;
  /** Deadline of one send (default SEND_DEADLINE_MS) and of one finish (default FINISH_DEADLINE_MS). */
  sendDeadline?: number;
  finishDeadline?: number;
  /** The deadlines' timer; tests pass a fake one. */
  startTimer?: StartTimer;
}

export class RecordingUploader {
  /** Bytes the server confirmed. */
  saved = 0;
  /** Bytes handed over by the microphone. */
  captured = 0;
  /** Why recording cannot go on; what was saved stays on the server. */
  failed: string | null = null;
  /** The last try could not reach the server: it is tried again. */
  offline = false;
  /** The user stopped waiting for the unsent audio (see `abandon`): it was never saved and is not counted as saved. */
  gaveUp = false;
  /** Bytes that were dropped that way. */
  abandoned = 0;
  private waiting: Uint8Array[] = [];
  private backlog = 0;
  private running: Promise<void> | null = null;
  private cancelled = false;
  /** Ends a wait or a send at once: on giving up (sending stops) or on cancel (everything stops). */
  private haltSending!: () => void;
  private readonly sendingHalted = new Promise<void>((r) => { this.haltSending = r; });
  /** Ends the current wait before the next try (Keep trying). */
  private wake: (() => void) | null = null;
  private haltAll!: () => void;
  private readonly allHalted = new Promise<void>((r) => { this.haltAll = r; });
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxBacklog: number;
  private readonly maxBlock: number;

  constructor(private readonly options: UploaderOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxBacklog = options.maxBacklog ?? MAX_BACKLOG;
    this.maxBlock = options.maxBlock ?? MAX_BLOCK;
  }

  /** Waits between tries, ended early by `retryNow`. */
  private pause(ms: number, halted: Promise<void>): Promise<void> {
    const woken = new Promise<void>((r) => { this.wake = r; });
    return Promise.race([this.sleep(ms), halted, woken]).finally(() => { this.wake = null; });
  }

  /** Tries again now instead of waiting for the next try. */
  retryNow(): void {
    this.wake?.();
  }

  private attempt<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
    return withDeadline(run, ms, this.options.startTimer);
  }

  /** Bytes captured and not stored yet. */
  get unsaved(): number {
    return this.backlog;
  }

  add(bytes: Uint8Array): void {
    if (this.failed || this.cancelled || this.gaveUp) return;
    if (this.backlog + bytes.length > this.maxBacklog) {
      this.fail(tr('recordingUpload.theServerCouldNotBe'));
      return;
    }
    this.waiting.push(bytes);
    this.backlog += bytes.length;
    this.captured += bytes.length;
    this.options.onChange?.();
  }

  /** Sends what is waiting; resolves when nothing is left or it failed. Safe to call any time. */
  flush(): Promise<void> {
    this.running ??= this.pump().finally(() => { this.running = null; });
    return this.running;
  }

  private fail(message: string): void {
    this.failed = message;
    this.waiting = [];
    this.backlog = 0;
    this.options.onChange?.();
  }

  /** Stops for good: nothing more is sent, also not by a send waiting to retry. */
  cancel(): void {
    this.cancelled = true;
    this.waiting = [];
    this.backlog = 0;
    this.haltSending();
    this.haltAll();
  }

  /**
   * Stops trying to send what the server has not confirmed: those bytes are dropped and never count as saved. What
   * the server confirmed stays, and `complete` finishes the recording with it. Returns the bytes dropped.
   */
  abandon(): number {
    // Nothing confirmed: the unsent audio is the only copy, and the server cannot finish an empty recording.
    if (this.cancelled || this.failed || this.gaveUp || this.saved === 0) return 0;
    this.gaveUp = true;
    this.abandoned = this.backlog;
    this.waiting = [];
    this.backlog = 0;
    this.haltSending();
    this.options.onChange?.();
    return this.abandoned;
  }

  /**
   * Sends everything (retrying through outages until `abandon` or `cancel`), then finishes the recording on the
   * server at the confirmed offset, retrying that too until the server can be reached again.
   */
  async complete(finish: (offset: number, signal: AbortSignal) => Promise<FinishResult>): Promise<CompleteResult> {
    await this.flush();
    if (this.cancelled) return { ok: false, discarded: true };
    if (this.failed) return { ok: false, message: this.failed };
    let offset = this.saved;
    for (let attempt = 0; ;) {
      let result: FinishResult | undefined;
      try {
        result = await Promise.race([this.attempt((signal) => finish(offset, signal), this.options.finishDeadline ?? FINISH_DEADLINE_MS), this.allHalted.then(() => undefined)]);
      } catch {
        result = { ok: false, retry: true };
      }
      if (this.cancelled || !result) return { ok: false, discarded: true };
      if (result.ok) {
        this.offline = false;
        this.saved = offset;
        this.options.onChange?.();
        return { ok: true, offset };
      }
      if (result.retry) {
        this.offline = true;
        this.options.onChange?.();
        await this.pause(Math.min(30_000, 1000 * 2 ** attempt), this.allHalted);
        attempt++;
        continue;
      }
      // The server stored more than was confirmed here (a reply lost after giving up): it is saved, so it is kept.
      if (result.offset !== undefined && result.offset > offset && result.offset <= this.captured) {
        offset = result.offset;
        continue;
      }
      return { ok: false, message: result.message };
    }
  }

  /** The next bytes to send, without taking them off the queue: they go only once they are stored. */
  private peek(): Uint8Array {
    const size = Math.min(this.backlog, this.maxBlock);
    const block = new Uint8Array(size);
    let at = 0;
    for (const chunk of this.waiting) {
      if (at === size) break;
      const part = chunk.subarray(0, size - at);
      block.set(part, at);
      at += part.length;
    }
    return block;
  }

  private drop(count: number): void {
    this.backlog -= count;
    while (count > 0) {
      const first = this.waiting[0]!;
      if (first.length <= count) { count -= first.length; this.waiting.shift(); } else { this.waiting[0] = first.subarray(count); count = 0; }
    }
  }

  private async pump(): Promise<void> {
    for (let attempt = 0; this.backlog > 0 && !this.failed && !this.cancelled && !this.gaveUp;) {
      let result: SendResult | undefined;
      try {
        // Given up or cancelled while this send is out: stop waiting for it. Finishing checks what the server holds.
        const at = this.saved;
        const block = this.peek();
        result = await Promise.race([this.attempt((signal) => this.options.send(at, block, signal), this.options.sendDeadline ?? SEND_DEADLINE_MS), this.sendingHalted.then(() => undefined)]);
      } catch {
        result = { ok: false, retry: true };
      }
      if (!result || this.gaveUp) { this.offline = false; this.options.onChange?.(); return; }
      // It ended while this send was out: the queue is gone, but what the server stored still counts.
      if (this.failed || this.cancelled) {
        if (result.ok) this.saved = Math.max(this.saved, result.offset);
        this.options.onChange?.();
        return;
      }
      if (result.ok || (!result.retry && result.offset !== undefined && result.offset > this.saved && result.offset <= this.saved + this.backlog)) {
        // Stored, or stored already by a try whose reply never came: those bytes are done.
        const stored = (result as { offset: number }).offset - this.saved;
        this.drop(stored);
        this.saved += stored;
        attempt = 0;
        this.offline = false;
        this.options.onChange?.();
      } else if (result.retry) {
        this.offline = true;
        this.options.onChange?.();
        // Through a short outage it keeps trying; `abandon` or `cancel` ends the wait at once.
        await this.pause(Math.min(30_000, 1000 * 2 ** attempt), this.sendingHalted);
        attempt++;
      } else {
        this.fail(result.message);
      }
    }
  }
}
