/**
 * Tabs in a DOM (happy-dom): a click selects a tab, and the arrow keys, Home and End move the selection and the focus
 * together, wrapping around. Run with `npm run test:dom --workspace=ui`.
 */
import { allByRole, byLabel, cleanup, click, press, render } from '@/test/dom';
import React from 'react';
import { Tabs } from './Tabs';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

type View = 'kanban' | 'list' | 'archive';
function Board() {
  const [view, setView] = React.useState<View>('kanban');
  return <Tabs label="Views" value={view} onChange={setView} items={[{ id: 'kanban', label: 'Kanban' }, { id: 'list', label: 'List' }, { id: 'archive', label: 'Archive' }]} />;
}

await render(<Board />);
const selected = () => allByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.textContent);
const focused = () => document.activeElement?.textContent;
const tabbable = () => allByRole('tab').filter((t) => t.tabIndex === 0).map((t) => t.textContent);

check('the first tab starts selected and is the only one in the Tab order', selected().join() === 'Kanban' && tabbable().join() === 'Kanban');
await click(byLabel('List'));
check('a click selects a tab', selected().join() === 'List' && tabbable().join() === 'List', selected().join());
await press('ArrowRight');
check('ArrowRight selects and focuses the next tab', selected().join() === 'Archive' && focused() === 'Archive', `${selected()} / ${focused()}`);
await press('ArrowRight');
check('ArrowRight on the last tab wraps to the first', selected().join() === 'Kanban' && focused() === 'Kanban', `${selected()} / ${focused()}`);
await press('ArrowLeft');
check('ArrowLeft on the first tab wraps to the last', selected().join() === 'Archive' && focused() === 'Archive', `${selected()} / ${focused()}`);
await press('Home');
check('Home goes to the first tab', selected().join() === 'Kanban' && focused() === 'Kanban');
await press('End');
check('End goes to the last tab', selected().join() === 'Archive' && focused() === 'Archive');
await press('a');
check('other keys change nothing', selected().join() === 'Archive' && focused() === 'Archive');
await cleanup();

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll tab checks passed');
