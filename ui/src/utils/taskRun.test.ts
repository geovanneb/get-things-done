/**
 * Unit tests for the task run wording. Run with `npm run test:task-run --workspace=ui`.
 */
import { en } from '../../../server/src/i18n/en';
import ja from '../../../server/src/i18n/ja';
import es from '../../../server/src/i18n/es-419';
import pt from '../../../server/src/i18n/pt-BR';
import { notEligibleKey, reasonKey, refusalKey, stepKey, unfinished, TASK_RUN_KEYS } from './taskRun';
import { joinsLine, notStartedKey, pausedKey, queueRefusalKey, TASK_QUEUE_KEYS } from './taskQueue';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

check('stopped', reasonKey('cancelled', 'stopped') === 'taskRun.end.stopped');
check('timeout', reasonKey('failed', 'timeout') === 'taskRun.end.timeout');
check('incomplete with a code', reasonKey('incomplete', 'file_old') === 'taskRun.incomplete.file_old');
check('unknown codes get the general sentence', reasonKey('incomplete', 'new_code') === 'taskRun.incomplete.other' && reasonKey('failed', 'new_code') === 'taskRun.end.did_not_finish');
check('not eligible', (notEligibleKey('format') as string) === 'taskRun.no.format' && notEligibleKey('anything') === 'taskRun.no.other' && notEligibleKey(undefined) === 'taskRun.no.other');
check('step verbs', stepKey('write') === 'runSteps.writing' && stepKey('odd') === 'runSteps.working');
check('refusals by code', refusalKey('busy') === 'taskRun.err.busy' && refusalKey('odd') === null && refusalKey(undefined) === null);
check('the line: joins on busy only', joinsLine('busy') && joinsLine('running_elsewhere') && !joinsLine('changed') && !joinsLine(undefined));
check('the line: not started reasons', notStartedKey('changed') === 'taskQueue.notStarted.changed' && notStartedKey('odd') === 'taskQueue.notStarted.other' && notStartedKey(undefined) === 'taskQueue.notStarted.other');
check('the line: paused reasons', pausedKey('plan_limit') === 'taskQueue.paused.plan_limit' && pausedKey(null) === 'taskQueue.paused.user' && pausedKey('odd') === 'taskQueue.paused.user');
check('the line: refusals', queueRefusalKey('already_queued') === 'taskQueue.err.already_queued' && queueRefusalKey('odd') === null);
check('unfinished', unfinished({ status: 'ending' } as never) && !unfinished({ status: 'incomplete' } as never) && !unfinished(null));

/** A catalog as tsx loads it: the default export, sometimes wrapped once more. */
const unwrap = (m: unknown): Record<string, string> => {
  let c = m as { default?: unknown };
  while (c && typeof c.default === 'object' && c.default !== null) c = c.default as { default?: unknown };
  return c as Record<string, string>;
};
const catalogs: Record<string, Record<string, string>> = { en: en as unknown as Record<string, string>, ja: unwrap(ja), es: unwrap(es), pt: unwrap(pt) };
const used = [...TASK_RUN_KEYS, ...TASK_QUEUE_KEYS, 'taskQueue.waiting', 'taskQueue.starting', 'taskQueue.remove', 'taskQueue.added', 'taskQueue.couldNotAdd', 'taskQueue.couldNotChange', 'taskQueue.notStartedTitle', 'taskQueue.resume', 'taskQueue.pause', 'taskQueue.elsewhere', 'taskQueue.badge', 'taskRun.start', 'taskRun.startHint', 'taskRun.orYourself', 'taskRun.working', 'taskRun.ending', 'taskRun.elsewhere', 'taskRun.account', 'taskRun.earlierSucceeded', 'taskRun.earlierOther',
  'taskRun.endingHint', 'taskRun.quiet', 'taskRun.stop', 'taskRun.couldNotStart', 'taskRun.couldNotStop', 'taskRun.unchecked',
  'taskRun.seeDeliverables', 'taskOwner.bodyBackground', 'taskOwner.recoverTitle', 'taskOwner.recoverBody', 'taskOwner.recover'];
for (const [name, catalog] of Object.entries(catalogs)) {
  const missing = used.filter((k) => typeof catalog[k] !== 'string' || !catalog[k]);
  check(`every key is in ${name}`, missing.length === 0, missing.join(', '));
}

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log('\nAll task run checks passed.');
