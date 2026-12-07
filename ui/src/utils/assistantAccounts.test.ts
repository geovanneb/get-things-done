/**
 * Unit tests for Settings → Assistant accounts (#505): what each account shows and allows, in plain words.
 * Run with `npm run test:assistant-accounts --workspace=ui`.
 */
import { accountActions, accountLine, defaultMethod, folderName, groupAccounts, groupSubline, nameProblem, offeredMethods, planText, setupKey, setupNames, showChoice, signInResult } from './assistantAccounts';
import type { AssistantAccount, AssistantAccountsView, AssistantSignIn } from '@/types';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

const account = (over: Partial<AssistantAccount> = {}): AssistantAccount => ({
  folder: '/home/someone/.claude-work', path_label: '~/.claude-work', name: null, kind: 'found', chosen: false, problem: null,
  signed_in: true, plan_ok: true, account: { email: 'someone@example.com', organization: 'Example Team', plan: 'pro' },
  last_account: null, last_method: null, terminal_command: 'claude auth login', ...over,
});
const claude: AssistantAccountsView = { id: 'claude-code', label: 'Claude Code', installed: true, choosable: true, methods: ['claudeai', 'sso', 'console'], sso: 'option', can_sign_out: true, chosen: null, accounts: [account()] };

check('plans read as people say them', planText('pro') === 'Pro plan' && planText('max') === 'Max plan' && planText('enterprise_team') === 'Enterprise Team plan' && planText(null) === null, String(planText('enterprise_team')));
check('a plan that already names itself is kept', planText('Copilot Business') === 'Copilot Business');
check('signed in: the email and the plan, never the folder', accountLine(account()) === 'someone@example.com · Pro plan', accountLine(account()));
check('no email: the organization', accountLine(account({ account: { email: null, organization: 'Example Team', plan: null } })) === 'Example Team');
check('signed in without details', accountLine(account({ account: null })) === 'Signed in');
check('not signed in', accountLine(account({ signed_in: false, account: null })) === 'Not signed in');
check('not signed in: who last used it, when the assistant kept that', accountLine(account({ signed_in: false, account: null, last_account: { email: 'former@example.com', organization: null } })) === 'Not signed in · last used by former@example.com');
check('who last used it is never shown for a setup that could not be checked or has a problem',
  accountLine(account({ signed_in: null, account: null, last_account: { email: 'former@example.com', organization: null } })) === 'Could not check who is signed in'
  && accountLine(account({ problem: 'That folder does not exist.', last_account: { email: 'former@example.com', organization: null } })) === 'That folder does not exist.');
check('not checked', accountLine(account({ signed_in: null, account: null })) === 'Could not check who is signed in');
check('a problem is said instead, in its own plain words', accountLine(account({ problem: 'That folder does not exist.' })) === 'That folder does not exist.');
check('no path or variable in any line', ![accountLine(account()), accountLine(account({ signed_in: false, last_account: { email: 'a@example.com', organization: null } }))].some((t) => /[/\\]|CLAUDE_CONFIG_DIR|CODEX_HOME/.test(t)));

check('one account: no list', !showChoice(claude) && showChoice({ accounts: [account(), account()] }));
check('Console only under Details, or when last used', offeredMethods(claude, account(), false).join() === 'claudeai,sso'
  && offeredMethods(claude, account(), true).join() === 'claudeai,sso,console' && offeredMethods(claude, account({ last_method: 'console' }), false).includes('console'));
check('Sign in again uses the method last used', defaultMethod(claude, account({ last_method: 'sso' })) === 'sso' && defaultMethod(claude, account()) === 'claudeai' && defaultMethod({ methods: [] }, null) === null);

const ready = accountActions(claude, account(), false);
check('a signed-in account: use, sign in again, sign out; a found one is never removed', ready.use && ready.signIn && ready.signOut && !ready.remove);
const chosen = accountActions(claude, account({ chosen: true, kind: 'added' }), false);
check('the account in use: not offered again, not removed', !chosen.use && !chosen.remove && chosen.signOut);
check('an added account can be removed from the list', accountActions(claude, account({ kind: 'added' }), false).remove);
const going = accountActions(claude, account(), true);
check('while a sign-in goes: no other sign-in or sign-out', !going.signIn && !going.signOut && going.use);
const broken = accountActions(claude, account({ problem: 'gone', kind: 'added' }), false);
check('an account with a problem: only removal', !broken.use && !broken.signIn && !broken.signOut && broken.remove);
check('signed out: no sign-out', !accountActions(claude, account({ signed_in: false }), false).signOut);
const copilot = accountActions({ installed: true, methods: [], can_sign_out: false }, account({ kind: 'default', chosen: true }), false);
check('Copilot: neither sign-in nor sign-out from the app', !copilot.signIn && !copilot.signOut && !copilot.use);
check('not installed: nothing to start', !accountActions({ ...claude, installed: false }, account(), false).signIn);

const state = (over: Partial<AssistantSignIn>): AssistantSignIn => ({ assistant: 'claude-code', folder: null, method: 'claudeai', status: 'running', url: null, message: null, started_at: '', ended_at: null, ...over });
check('while running: no result line', signInResult(state({})) === null);
check('succeeded', signInResult(state({ status: 'succeeded' }))?.text === 'You are signed in.');
check('cancelled is a warning', signInResult(state({ status: 'cancelled' }))?.tone === 'warning');
check('failed: the plain reason', signInResult(state({ status: 'failed', message: 'The sign-in did not finish. Try again.' }))?.text === 'The sign-in did not finish. Try again.');

// Setups: names and grouping (display only; each setup keeps its own folder).
check('a found folder is named by what follows the assistant\'s prefix', folderName('/home/someone/.claude-team', 'claude-code') === 'Team'
  && folderName('/home/someone/.claude-work-automation', 'claude-code') === 'Work automation'
  && folderName('C:\\Users\\someone\\.codex-work_2', 'codex') === 'Work 2'
  && folderName('/srv/shared/assistant-home/', 'claude-code') === 'Assistant home', folderName('/home/someone/.claude-work-automation', 'claude-code'));
const work = 'someone@example.com';
const team = (folder: string | null, over: Partial<AssistantAccount> = {}) => account({ folder, kind: folder ? 'found' : 'default', path_label: folder ?? '~/.claude', account: { email: work, organization: 'Example Team', plan: 'team' }, ...over });
const four: AssistantAccountsView = { ...claude, accounts: [
  team(null, { chosen: true }),
  team('/home/someone/.claude-automation'),
  team('/home/someone/.claude-pro', { signed_in: false, account: null, last_account: { email: 'personal@example.com', organization: null } }),
  team('/home/someone/.claude-team'),
] };
const names = setupNames(four);
check('every setup has a name: Default, then the folder\'s', [...names.values()].join() === 'Default,Automation,Pro,Team', [...names.values()].join());
check('a nickname wins over the automatic name', setupNames({ ...four, accounts: four.accounts.map((a) => (a.folder === '/home/someone/.claude-pro' ? { ...a, name: 'Personal' } : a)) }).get('/home/someone/.claude-pro') === 'Personal');
check('names that would read the same are numbered', [...setupNames({ id: 'claude-code', accounts: [team('/a/.claude-work'), team('/b/.claude-work'), team(null, { name: 'work' })] }).values()].join() === 'Work,Work (2),work (3)');
const groups = groupAccounts(four);
check('three signed-in setups of one account: one row; the signed-out one stays apart', groups.length === 2 && groups[0].setups.map(setupKey).join() === ',/home/someone/.claude-automation,/home/someone/.claude-team' && groups[1].setups.length === 1, groups.map((g) => g.setups.length).join());
check('the grouped row reads email · plan', accountLine(groups[0].chosen!) === 'someone@example.com · Team plan');
check('the signed-out row says who last used it', accountLine(groups[1].setups[0]) === 'Not signed in · last used by personal@example.com');
check('the group knows the exact setup in use', groups[0].chosen?.folder === null);
const switched = groupAccounts({ accounts: four.accounts.map((a) => ({ ...a, chosen: a.folder === '/home/someone/.claude-team' })) });
check('choosing another setup of the account keeps one row; the exact setup is marked', switched.length === 2 && switched[0].chosen?.folder === '/home/someone/.claude-team');
const personalFirst = groupAccounts({ accounts: [team(null), account({ folder: '/home/someone/.claude-other', chosen: true, account: { email: 'other@example.com', organization: null, plan: 'pro' } })] });
check('the account in use comes first', personalFirst[0].chosen?.folder === '/home/someone/.claude-other' && personalFirst.length === 2);
check('a different plan or organization is another account', groupAccounts({ accounts: [team(null), team('/x/.claude-a', { account: { email: work, organization: 'Example Team', plan: 'pro' } }), team('/x/.claude-b', { account: { email: work, organization: 'Other Org', plan: 'team' } })] }).length === 3);
check('an API-key sign-in is not grouped with the plan sign-in', groupAccounts({ accounts: [team(null), team('/x/.claude-a', { plan_ok: false })] }).length === 2);
const loose = groupAccounts({ accounts: [
  team('/x/.claude-a', { signed_in: false, account: null }), team('/x/.claude-b', { signed_in: false, account: null }),
  team('/x/.claude-c', { signed_in: null, account: null }), team('/x/.claude-d', { signed_in: null, account: null }),
  team('/x/.claude-e', { problem: 'gone' }), team('/x/.claude-f', { problem: 'gone' }),
  team('/x/.claude-g', { account: null }), team('/x/.claude-h', { account: null }),
] });
check('signed-out, unchecked, broken and anonymous setups are never grouped', loose.length === 8 && loose.every((g) => g.setups.length === 1));
check('a row of one setup shows its name; a group or the row in use does not repeat it',
  groupSubline(groups[1], names, true) === 'Pro' && groupSubline(groups[0], names, true) === '' && groupSubline(groups[1], names, false) === '');
check('a nickname may be up to 40 characters, or none', nameProblem('') === null && nameProblem('Personal') === null && nameProblem('x'.repeat(41)) !== null && nameProblem('a\nb') !== null);

if (failures) { console.error(`${failures} failed`); process.exit(1); }
console.log('All assistant account checks passed');
