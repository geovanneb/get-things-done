import { assistantCommand } from '../../../server/src/utils/assistantCommand';
import { requestText, REVIEW_REQUESTS, type AssistantRequest } from '../../../server/src/utils/assistantRequest';
import type { AiToolId } from './setup';

/**
 * A request the assistant starts with: run a task, analyze or apply a context update. A task run says which version
 * of the task the user saw (`seen`, its updated_at): the server refuses to start from another one.
 */
export interface StartRequest { request: AssistantRequest; id: string; seen?: string; revision?: string }

export type OpenAssistantResult =
  /**
   * Opened. With a request, `text` is its text: `typed` when the assistant started with it already sent; otherwise
   * (VS Code, which cannot be handed a prompt) it is for the user to paste, copied when `copied`.
   */
  | { opened: true; via: 'terminal' | 'editor'; typed: boolean; text?: string; copied?: boolean }
  /** The server has another workspace open (another tab switched it): nothing was launched. */
  | { opened: false; reason: 'other_workspace' }
  /**
   * A team review the server refused (not ready, or a workspace without Claude Code), or could not check or launch:
   * its reason in plain words, or '' when there is none. No command is ever offered for a team review: running it by
   * hand would skip the server's check. The same for a task run the server refused (an assistant already works on
   * the task, or it changed) or whose launch may or may not have opened: a command then could start a second writer.
   */
  | { opened: false; reason: 'refused'; message: string }
  /** The launch failed: the command to run by hand (with the request, when there is one), and whether it was copied. */
  | { opened: false; reason: 'failed'; command: string; copied: boolean };

/**
 * Asks the server to open the workspace's assistant (POST /api/workspace/open-assistant), with `start` already sent
 * when given.
 *
 * With `workspace`, the request says which workspace it is for (X-GTD-Workspace), so the server refuses it when
 * another one is open instead of launching there. Without it, it opens in whichever workspace is open (the header's
 * button). When the launch fails the user gets the command; it is copied unless `keepClipboard` is set.
 */
export async function openAssistant({ tool, workspace, fallbackPath, windows, keepClipboard = false, start, post, copy }: {
  tool: AiToolId;
  workspace?: string;
  /** The folder the fallback command changes to. */
  fallbackPath: string;
  windows: boolean;
  keepClipboard?: boolean;
  start?: StartRequest;
  post: (path: string, body: unknown, workspace?: string) => Promise<{ via: 'terminal' | 'editor'; typed?: boolean; text?: string }>;
  copy: (text: string) => Promise<void>;
}): Promise<OpenAssistantResult> {
  const tryCopy = async (text: string) => {
    if (keepClipboard) return false;
    try {
      await copy(text);
      return true;
    } catch {
      return false; // clipboard unavailable
    }
  };
  try {
    const body = start ? { tool, request: { request: start.request, id: start.id }, ...(start.seen !== undefined ? { seen_updated_at: start.seen } : {}), ...(start.revision !== undefined ? { seen_revision: start.revision } : {}) } : { tool };
    const opened = await post('/api/workspace/open-assistant', body, workspace);
    if (!start) return { opened: true, via: opened.via, typed: false };
    // A team review is only ever started with the text the server checked: nothing is made up or copied here.
    if (REVIEW_REQUESTS.includes(start.request) && !opened.text) return { opened: true, via: opened.via, typed: false };
    // An older server ignores the request: it opened the assistant without it, so the text is handed over to paste.
    const text = opened.text ?? requestText(tool, start.request, start.id);
    if (opened.typed) return { opened: true, via: opened.via, typed: true, text };
    return { opened: true, via: opened.via, typed: false, text, copied: await tryCopy(text) };
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'other_workspace') return { opened: false, reason: 'other_workspace' };
    // A task run: only a launch the server says failed outright (the run is recorded, nothing opened) gets the command.
    if (start?.request === 'task' && (err as { code?: unknown } | null)?.code !== 'launch_failed') {
      const status = (err as { status?: unknown } | null)?.status;
      const said = typeof status === 'number' && status >= 400 && err instanceof Error ? err.message : '';
      return { opened: false, reason: 'refused', message: said };
    }
    if (start && REVIEW_REQUESTS.includes(start.request)) {
      const status = (err as { status?: unknown } | null)?.status;
      const said = typeof status === 'number' && status >= 400 && status < 500 && err instanceof Error ? err.message : '';
      return { opened: false, reason: 'refused', message: said };
    }
    const prompt = start ? requestText(tool, start.request, start.id) : undefined;
    const command = assistantCommand(fallbackPath, tool === 'claude-code' ? 'claude' : tool, windows, prompt);
    return { opened: false, reason: 'failed', command, copied: await tryCopy(command) };
  }
}
