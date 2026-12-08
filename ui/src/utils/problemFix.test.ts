/**
 * Unit tests for the fix buttons of assistant problems (#522): every problem code the server can send has its buttons,
 * or says `none` on purpose. Run with `npm run test:problem-fix --workspace=ui`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_FIXES, INSTALL_URLS, ReturnCheck, RUNNER_FIXES, TURN_FIXES, assistantOf, installUrl, problemFixes } from './problemFix';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

/** The codes of a string union type as the server declares it, read from its source. */
function union(file: string, name: string): string[] {
  const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server/src', file), 'utf-8');
  const match = new RegExp(`export type ${name} =([^;]+);`).exec(source);
  if (!match) throw new Error(`${name} not found in ${file}`);
  return [...match[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

const tables = [
  { name: 'runner problems (agentRunner.ts ProblemCode)', codes: union('services/agentRunner.ts', 'ProblemCode'), table: RUNNER_FIXES as Record<string, unknown> },
  { name: 'chat status problems (chat/types.ts ChatProblemCode)', codes: union('services/chat/types.ts', 'ChatProblemCode'), table: CHAT_FIXES as Record<string, unknown> },
  { name: 'chat answer errors (chat/types.ts TurnErrorCode)', codes: union('services/chat/types.ts', 'TurnErrorCode'), table: TURN_FIXES as Record<string, unknown> },
];
for (const { name, codes, table } of tables) {
  check(`${name}: the server's list was read`, codes.length >= 7, codes.join(','));
  const missing = codes.filter((c) => !(c in table));
  check(`${name}: every code has buttons or an explicit none`, missing.length === 0, missing.join(','));
  const empty = codes.filter((c) => Array.isArray(table[c]) && (table[c] as unknown[]).length === 0);
  check(`${name}: no code has an empty list (none is said as 'none')`, empty.length === 0, empty.join(','));
  const extra = Object.keys(table).filter((c) => !codes.includes(c));
  check(`${name}: no code the server does not send`, extra.length === 0, extra.join(','));
}
const uiTurn = union('../../ui/src/utils/chat.ts', 'TurnErrorCode');
check('the chat page knows the same answer errors as the server', uiTurn.join() === union('services/chat/types.ts', 'TurnErrorCode').join(), uiTurn.join());

const fixes = (source: Parameters<typeof problemFixes>[0], code: string, assistant: Parameters<typeof problemFixes>[2] = 'claude-code') => problemFixes(source, code, assistant).join(',');
check('not installed: get the tool, then check again', fixes('runner', 'not_installed') === 'install,check_again' && fixes('chat', 'not_installed', 'codex') === 'install,check_again');
check('not signed in, or not with a plan: sign in, then check again', fixes('runner', 'not_logged_in') === 'sign_in,check_again'
  && fixes('runner', 'not_subscription') === 'sign_in,check_again' && fixes('chat', 'not_signed_in', 'codex') === 'sign_in,check_again');
check('an expired sign-in in a chat answer: sign in (the answer has its own Check again)', fixes('turn', 'sign_in') === 'sign_in');
check('the account folder: account settings', fixes('runner', 'account_folder') === 'account_settings,check_again' && fixes('chat', 'account_folder') === 'account_settings,check_again');
check('not trusted: open the tool in this folder, then check again', fixes('runner', 'not_trusted') === 'open_terminal,check_again'
  && fixes('chat', 'not_trusted') === 'open_terminal,check_again' && fixes('turn', 'not_trusted') === 'open_terminal');
check('could not check: check again', fixes('runner', 'auth_unknown') === 'check_again' && fixes('chat', 'check_failed') === 'check_again');
check('the workspace\'s own billing settings: the user changes them, check again', fixes('runner', 'workspace_auth') === 'check_again');
check('limits and crashes: no fix of their own', ['plan_limit', 'context_full', 'crashed', 'timeout', 'resume_failed', 'provider', 'api_billing'].every((c) => fixes('turn', c) === ''));
check('Copilot has no in-app sign-in: its sign-in goes to the account settings', fixes('chat', 'not_signed_in', 'copilot') === 'account_settings,check_again' && fixes('turn', 'sign_in', 'copilot') === 'account_settings');
check('a code this page does not know yet still gets Check again', fixes('runner', 'something_new') === 'check_again' && fixes('chat', 'something_new') === 'check_again' && fixes('turn', 'something_new') === '');
check('a code named like an object property is not a fix', fixes('runner', 'constructor') === 'check_again' && fixes('turn', 'toString') === '');

check('install pages: the status\'s own https page', installUrl('claude-code', 'https://claude.com/product/claude-code') === 'https://claude.com/product/claude-code');
check('install pages: anything else falls back to the tool maker\'s page', installUrl('codex', 'javascript:alert(1)') === INSTALL_URLS.codex
  && installUrl('copilot', 'http://example.test') === INSTALL_URLS.copilot && installUrl('claude-code', 'not a link') === INSTALL_URLS['claude-code']
  && installUrl('claude-code', 'https://user:pw@example.test') === INSTALL_URLS['claude-code'] && installUrl('codex') === INSTALL_URLS.codex);
check('assistants by id', assistantOf('codex') === 'codex' && assistantOf('copilot') === 'copilot' && assistantOf('claude-code') === 'claude-code' && assistantOf(undefined) === 'claude-code');

let checks = 0;
const back = new ReturnCheck(() => { checks++; });
back.returned();
check('coming back without a fix opened checks nothing', checks === 0);
back.opened();
back.returned();
back.returned();
check('after a fix was opened, coming back checks once', checks === 1);
back.opened();
back.opened();
back.returned();
check('each opened fix checks once when the user is back', checks === 2);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll problem fix checks passed');
