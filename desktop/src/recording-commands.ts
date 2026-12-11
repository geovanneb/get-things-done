// What the menu-bar menu asks the dashboard to do about recording. The recorder runs in the page, so the menu only
// leaves a command and pings the page; the page takes it once. A command left while the page was not ready (the window
// was closed, or still loading) is taken when it is, unless it is old by then: a click from minutes ago must not open
// the record dialog out of nowhere.

/**
 * `language:ja`: the language being spoken from now on. `suggestion:switch:<id>` or `:keep:`: an answer to a suggestion.
 * `quiet:stop:<id>` / `quiet:keep:<id>`: an answer to the question asked after a quiet while, taken by the page only
 * while that question is still asked. `quiet:focus:<id>`: bring the user to that question's Stop button.
 */
export type RecordingCommand = 'open' | 'stop' | `language:${string}` | `suggestion:${'switch' | 'keep'}:${string}` | `quiet:${'stop' | 'keep' | 'focus'}:${string}`;

/** A Stop: the menu's own, or the answer to a quiet question. Nothing about the recording replaces it. */
const isStop = (command: string) => command === 'stop' || command.startsWith('quiet:stop:');
/** Of the running recording only: goes with it, so it never reaches the next one. */
const ofRecording = (command: string) => command.startsWith('language:') || command.startsWith('suggestion:') || command.startsWith('quiet:');

/** How long a command waits for the page. */
export const COMMAND_TTL_MS = 30_000;

export class RecordingCommands {
  private pending: { command: RecordingCommand; at: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Leaves `command` for the page; a newer one replaces one not taken yet, but nothing about the recording (a language,
   * an answer) replaces a Stop.
   */
  leave(command: RecordingCommand): void {
    if (ofRecording(command) && !isStop(command) && this.pending && isStop(this.pending.command) && this.now() - this.pending.at <= COMMAND_TTL_MS) return;
    this.pending = { command, at: this.now() };
  }

  /** The recording ended: a language or an answer left for it must not reach the next one. */
  dropLanguage(): void {
    if (this.pending && ofRecording(this.pending.command)) this.pending = null;
  }

  /** The waiting command, once, or null when there is none or it is too old. */
  take(): RecordingCommand | null {
    const pending = this.pending;
    this.pending = null;
    return pending && this.now() - pending.at <= COMMAND_TTL_MS ? pending.command : null;
  }
}
