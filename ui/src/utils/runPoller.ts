/**
 * One read loop for a task's background run state (#585 part 6), shared by everything on the page that shows it.
 *
 * - One read at a time: a refresh asked for while a read is going runs once after it (coalesced), never in parallel.
 * - The next read is scheduled when the last one finishes, never on a fixed interval, so slow reads cannot stack.
 * - `delay(value)` decides the cadence from what was read (null: stop until asked again); `fast` (a start being
 *   checked) takes priority while set.
 * - After `maxFailures` failed reads in a row it stops and reports it; `refresh()` (Retry) starts it again.
 * - `stop()` drops every reply still on its way: a page that moved on never shows an old answer.
 */

export interface RunPollerOptions<T> {
  read: () => Promise<T>;
  onValue: (value: T) => void;
  /** Called after each failed read with the count in a row; `gaveUp` when the loop stopped because of them. */
  onFail: (count: number, gaveUp: boolean, error: unknown) => void;
  /** Milliseconds to the next read after this value, or null for none. */
  delay: (value: T) => number | null;
  fastMs?: number;
  retryMs?: number;
  maxFailures?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class RunPoller<T> {
  private generation = 0;
  private inFlight = false;
  private again = false;
  private timer: unknown = null;
  private failures = 0;
  private last: T | undefined;
  private fastOn = false;
  private readonly o: Required<Omit<RunPollerOptions<T>, 'read' | 'onValue' | 'onFail' | 'delay'>> & RunPollerOptions<T>;

  constructor(options: RunPollerOptions<T>) {
    this.o = {
      fastMs: 1000, retryMs: 3000, maxFailures: 3,
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      ...options,
    };
  }

  /** Read now (or right after the read going), and resume the loop if it had stopped. */
  refresh(): void {
    if (this.inFlight) { this.again = true; return; }
    this.cancelTimer();
    void this.run();
  }

  /** Read every `fastMs` while a start is being checked. */
  fast(on: boolean): void {
    if (this.fastOn === on) return;
    this.fastOn = on;
    if (!this.inFlight) this.schedule(this.nextDelay());
  }

  /** Stop for good: no more reads, and any answer still on its way is dropped. */
  stop(): void {
    this.generation++;
    this.cancelTimer();
    this.inFlight = false;
    this.again = false;
  }

  private async run(): Promise<void> {
    const generation = this.generation;
    this.inFlight = true;
    let ok: boolean;
    let value: T | undefined;
    let error: unknown;
    try {
      value = await this.o.read();
      ok = true;
    } catch (err) {
      ok = false;
      error = err;
    }
    if (generation !== this.generation) return;
    this.inFlight = false;
    if (ok) {
      this.failures = 0;
      this.last = value as T;
      this.o.onValue(value as T);
    } else {
      this.failures++;
      const gaveUp = this.failures >= this.o.maxFailures;
      this.o.onFail(this.failures, gaveUp, error);
      if (gaveUp && !this.again) return;
    }
    if (this.again) { this.again = false; void this.run(); return; }
    this.schedule(ok ? this.nextDelay() : this.o.retryMs);
  }

  private nextDelay(): number | null {
    if (this.fastOn) return this.o.fastMs;
    return this.last === undefined ? null : this.o.delay(this.last);
  }

  private schedule(ms: number | null): void {
    this.cancelTimer();
    if (ms === null) return;
    const generation = this.generation;
    this.timer = this.o.setTimer(() => { this.timer = null; if (generation === this.generation) this.refresh(); }, ms);
  }

  private cancelTimer(): void {
    if (this.timer !== null) { this.o.clearTimer(this.timer); this.timer = null; }
  }
}
