import type { AssistantId } from '@/types';

/**
 * Assistant problems: a button that fixes each one, or opens the fix ready to go (#522). Which buttons a problem gets
 * is decided here, from its code alone, so every place that shows a runner or chat problem offers the same fix and
 * the mapping can be tested without a page.
 *
 * - install: the tool maker's install page.
 * - sign_in: the in-app sign-in of Settings → Assistant accounts, for the account the dashboard uses (#505).
 * - account_settings: Settings → Assistant accounts.
 * - open_terminal: the system terminal in the workspace folder with the assistant started under the dashboard's
 *   account, so the user answers the tool's own question there (the app never answers it).
 * - check_again: the status check again.
 */
export type FixAction = 'install' | 'sign_in' | 'account_settings' | 'open_terminal' | 'check_again';

/** Where the problem comes from: the background runner (GET /api/runner), a chat tool's status, or a chat answer. */
export type ProblemSource = 'runner' | 'chat' | 'turn';

/** The runner's problem codes (server: agentRunner.ts ProblemCode). */
export type RunnerProblemCode = 'not_installed' | 'not_logged_in' | 'not_subscription' | 'auth_unknown' | 'not_trusted' | 'workspace_auth' | 'account_folder';
/** A chat tool's status problems (server: chat/types.ts ChatProblemCode). */
export type ChatProblemCode = 'not_installed' | 'not_signed_in' | 'not_subscription' | 'check_failed' | 'not_trusted' | 'workspace_auth' | 'billing_env' | 'not_read_only' | 'account_folder';
/** Why a chat answer failed (server: chat/types.ts TurnErrorCode). */
export type TurnProblemCode = 'sign_in' | 'plan_limit' | 'context_full' | 'api_billing' | 'not_trusted' | 'crashed' | 'timeout' | 'resume_failed' | 'provider';

/**
 * Every code has its buttons, or says `none` on purpose. The workspace's own billing settings (workspace_auth), an API
 * key in the dashboard's environment (billing_env, api_billing) and a tool that cannot be kept read-only are for the
 * user to change, so they get Check again only.
 */
export const RUNNER_FIXES: Record<RunnerProblemCode, readonly FixAction[]> = {
  not_installed: ['install', 'check_again'],
  not_logged_in: ['sign_in', 'check_again'],
  not_subscription: ['sign_in', 'check_again'],
  auth_unknown: ['check_again'],
  not_trusted: ['open_terminal', 'check_again'],
  workspace_auth: ['check_again'],
  account_folder: ['account_settings', 'check_again'],
};

export const CHAT_FIXES: Record<ChatProblemCode, readonly FixAction[]> = {
  not_installed: ['install', 'check_again'],
  not_signed_in: ['sign_in', 'check_again'],
  not_subscription: ['sign_in', 'check_again'],
  check_failed: ['check_again'],
  not_trusted: ['open_terminal', 'check_again'],
  workspace_auth: ['check_again'],
  billing_env: ['check_again'],
  not_read_only: ['check_again'],
  account_folder: ['account_settings', 'check_again'],
};

/**
 * A failed answer already offers Check again, Try again, New chat or another tool (chat.ts errorActions): only the
 * fix itself is added here. Limits, a full conversation and a tool that stopped have no fix to open: `none`.
 */
export const TURN_FIXES: Record<TurnProblemCode, readonly FixAction[] | 'none'> = {
  sign_in: ['sign_in'],
  plan_limit: 'none',
  context_full: 'none',
  api_billing: 'none',
  not_trusted: ['open_terminal'],
  crashed: 'none',
  timeout: 'none',
  resume_failed: 'none',
  provider: 'none',
};

/**
 * The buttons for one problem, in order. GitHub Copilot cannot be signed in from the app: its sign-in becomes the
 * account settings, which say how. A code this page does not know yet still gets Check again.
 */
export function problemFixes(source: ProblemSource, code: string, assistant: AssistantId): FixAction[] {
  const table: Record<string, readonly FixAction[] | 'none'> = source === 'runner' ? RUNNER_FIXES : source === 'chat' ? CHAT_FIXES : TURN_FIXES;
  const found = Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
  const fixes = found === undefined ? (source === 'turn' ? [] : ['check_again' as const]) : found === 'none' ? [] : [...found];
  return fixes.map((f) => (f === 'sign_in' && assistant === 'copilot' ? 'account_settings' : f));
}

/** The tool maker's install page for each assistant (the runner's status also names it, as `install_url`). */
export const INSTALL_URLS: Record<AssistantId, string> = {
  'claude-code': 'https://claude.com/product/claude-code',
  codex: 'https://github.com/openai/codex',
  copilot: 'https://github.com/features/copilot/cli',
};

/** Only the tool makers' own https pages are opened from a problem. */
export function installUrl(assistant: AssistantId, fromStatus?: string | null): string {
  try {
    const url = fromStatus ? new URL(fromStatus) : null;
    if (url && url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* not a link */ }
  return INSTALL_URLS[assistant];
}

/** The assistant a status names: the runner and the chat both use the assistants' ids; anything else is Claude Code. */
export function assistantOf(id: string | null | undefined): AssistantId {
  return id === 'codex' || id === 'copilot' ? id : 'claude-code';
}

/**
 * When the status is checked again by itself: after a fix was opened (a terminal, a sign-in, an install page), the
 * next time the user comes back to this window. Once per opened fix.
 */
export class ReturnCheck {
  private armed = false;
  constructor(private readonly check: () => void) {}
  /** A fix was opened in another window. */
  opened(): void { this.armed = true; }
  /** The window has the focus again (or became visible): checks once if a fix was opened. */
  returned(): boolean {
    if (!this.armed) return false;
    this.armed = false;
    this.check();
    return true;
  }
}
