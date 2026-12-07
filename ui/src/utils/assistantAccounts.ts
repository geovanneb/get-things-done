import { tr } from '@/i18n/current';
import { serverText } from '@/i18n/serverText';
import type { AssistantAccount, AssistantAccountsView, AssistantId, AssistantSignIn, AssistantSignInMethod } from '@/types';

/**
 * Settings → Assistant accounts (#505): what each account shows and allows, worked out here so the wording can be
 * tested without a page. Accounts are named by who is signed in, never by folder: paths stay under Details. Setups
 * (config folders) of the same account show as one row, each setup with a name of its own.
 */

/** "Pro plan" from the tool's plan id ("pro", "max", "business"); null when there is none. */
export function planText(plan: string | null | undefined): string | null {
  if (!plan) return null;
  const name = plan.replace(/[_-]+/g, ' ').replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return /\bplan\b/i.test(name) || /copilot/i.test(name) ? name : tr('assistantAccounts.plan', { plan: name });
}

/** Who is signed in, as people recognise it: the email, else the organization; null when not known. */
export function who(a: Pick<AssistantAccount, 'account'>): string | null {
  return a.account?.email ?? a.account?.organization ?? null;
}

/**
 * The account's main line: "name@example.com · Team plan", "Not signed in" (with who last used it, when known) or why
 * it is not known.
 */
export function accountLine(a: Pick<AssistantAccount, 'problem' | 'signed_in' | 'account'> & Partial<Pick<AssistantAccount, 'last_account'>>): string {
  if (a.problem) return serverText(a.problem);
  if (a.signed_in === null) return tr('assistantAccounts.couldNotCheck');
  if (!a.signed_in) {
    const last = a.last_account?.email ?? a.last_account?.organization ?? null;
    return last ? tr('assistantAccounts.lastUsedBy', { who: last }) : tr('assistantAccounts.notSignedIn');
  }
  const person = who(a);
  const plan = planText(a.account?.plan);
  if (!person) return plan ? `${tr('assistantAccounts.signedIn')} · ${plan}` : tr('assistantAccounts.signedIn');
  return plan ? `${person} · ${plan}` : person;
}

/** The start of a config folder's name each assistant uses next to its default (`~/.claude-team`). */
const PREFIX: Record<AssistantId, string> = { 'claude-code': '.claude-', codex: '.codex-', copilot: '.copilot-' };

/**
 * A readable name from a folder's own name: ".claude-team" → "Team", ".claude-work-automation" → "Work automation".
 * A folder named otherwise (added from anywhere) is named by its last part the same way.
 */
export function folderName(folder: string, assistant: AssistantId): string {
  const base = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const rest = base.startsWith(PREFIX[assistant]) ? base.slice(PREFIX[assistant].length) : base.replace(/^\.+/, '');
  const words = rest.split(/[-_.\s]+/).filter(Boolean).join(' ');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : base || folder;
}

/** The key a setup is known by in the page: its folder, '' for the default. */
export const setupKey = (a: Pick<AssistantAccount, 'folder'>) => a.folder ?? '';

/**
 * Every setup's name, by setupKey: the name the user gave, else "Default" for the default and the folder's readable
 * name for the others. Two setups that would read the same get "(2)", "(3)" … in list order, so none is ambiguous.
 */
export function setupNames(view: Pick<AssistantAccountsView, 'id' | 'accounts'>): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Map<string, number>();
  for (const a of view.accounts) {
    const base = a.name?.trim() || (a.folder === null ? tr('assistantAccounts.defaultSetup') : folderName(a.folder, view.id));
    const n = (used.get(base.toLowerCase()) ?? 0) + 1;
    used.set(base.toLowerCase(), n);
    names.set(setupKey(a), n === 1 ? base : `${base} (${n})`);
  }
  return names;
}

/** One row of the list: the setups signed in to the same account, or one setup on its own. */
export interface AccountGroup {
  key: string;
  setups: AssistantAccount[];
  /** The setup in use, when it is one of these. */
  chosen: AssistantAccount | null;
}

/**
 * Setups signed in to the same account (same email, organization, plan and kind of sign-in) as one row each, the
 * account in use first. A setup that could not be checked, has a problem, is not signed in, or does not say who is
 * signed in stays a row of its own: they are never taken for one another. Display only: each setup keeps its folder.
 */
export function groupAccounts(view: Pick<AssistantAccountsView, 'accounts'>): AccountGroup[] {
  const groups: AccountGroup[] = [];
  const byIdentity = new Map<string, AccountGroup>();
  for (const a of view.accounts) {
    const identity = a.signed_in === true && !a.problem && who(a)
      ? JSON.stringify([a.account?.email ?? null, a.account?.organization ?? null, a.account?.plan ?? null, a.plan_ok])
      : null;
    let group = identity ? byIdentity.get(identity) : undefined;
    if (!group) {
      group = { key: identity ?? `setup:${setupKey(a)}`, setups: [], chosen: null };
      groups.push(group);
      if (identity) byIdentity.set(identity, group);
    }
    group.setups.push(a);
    if (a.chosen) group.chosen = a;
  }
  const first = groups.findIndex((g) => g.chosen);
  if (first > 0) groups.unshift(...groups.splice(first, 1));
  return groups;
}

/** The smaller line under a row: the setup's name when the row is one setup and the badge does not name it already. */
export function groupSubline(group: AccountGroup, names: Map<string, string>, many: boolean): string {
  if (!many || group.setups.length > 1 || group.chosen) return '';
  return names.get(setupKey(group.setups[0])) ?? '';
}

/** What a nickname may be: up to 40 characters, no control characters; empty takes the nickname away. */
export function nameProblem(name: string): string | null {
  // eslint-disable-next-line no-control-regex
  return name.trim().length > 40 || /[\u0000-\u001f\u007f]/.test(name) ? tr('assistantAccounts.renameInvalid') : null;
}

/** The list of accounts shows only when there is more than one: otherwise one line, as before. */
export function showChoice(view: Pick<AssistantAccountsView, 'accounts'>): boolean {
  return view.accounts.length > 1;
}

/** The methods offered on the main screen: Console (billed per use) only under Details, or when last used. */
export function offeredMethods(view: Pick<AssistantAccountsView, 'methods'>, a: Pick<AssistantAccount, 'last_method'> | null, details: boolean): AssistantSignInMethod[] {
  return view.methods.filter((m) => m !== 'console' || details || a?.last_method === 'console');
}

/** The method "Sign in" starts with: the one this account last used, else the assistant's default. */
export function defaultMethod(view: Pick<AssistantAccountsView, 'methods'>, a: Pick<AssistantAccount, 'last_method'> | null): AssistantSignInMethod | null {
  return a?.last_method && view.methods.includes(a.last_method) ? a.last_method : view.methods[0] ?? null;
}

/** What may be done with an account now. A sign-in going blocks every other sign-in and sign-out. */
export function accountActions(view: Pick<AssistantAccountsView, 'methods' | 'can_sign_out' | 'installed'>, a: AssistantAccount, signInGoing: boolean): { use: boolean; signIn: boolean; signOut: boolean; remove: boolean } {
  const usable = view.installed && !a.problem;
  return {
    use: !a.chosen && !a.problem,
    signIn: usable && !signInGoing && view.methods.length > 0,
    signOut: usable && !signInGoing && view.can_sign_out && a.signed_in === true,
    remove: a.kind === 'added' && !a.chosen,
  };
}

/** The line shown for a sign-in that ended, in plain words; null while it is going. */
export function signInResult(s: AssistantSignIn): { tone: 'success' | 'warning' | 'critical'; text: string } | null {
  if (s.status === 'running') return null;
  if (s.status === 'succeeded') return { tone: 'success', text: tr('assistantAccounts.signedInDone') };
  if (s.status === 'cancelled') return { tone: 'warning', text: tr('assistantAccounts.signInCancelled') };
  return { tone: 'critical', text: serverText(s.message) ?? tr('server.signInUnfinished') };
}
