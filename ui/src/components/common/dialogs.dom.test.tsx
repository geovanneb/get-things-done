/**
 * Dialog behaviour in a DOM (happy-dom): the Popover and the ConfirmDialog take focus, close on Escape and give focus
 * back to the control that opened them. Run with `npm run test:dom --workspace=ui`.
 */
import { allByRole, byLabel, cleanup, click, dialogTitle, press, render } from '@/test/dom';
import React from 'react';
import Button from './Button';
import Popover from './Popover';
import { ConfirmProvider, useConfirm } from './ConfirmDialog';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

// ---- Popover ----------------------------------------------------------------------------------------------------------
function WithPopover() {
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);
  return (
    <>
      <Button onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}>Name speaker</Button>
      <Button>Elsewhere</Button>
      {anchor && <Popover anchor={anchor} title="Who is Speaker 1?" onClose={() => setAnchor(null)}><Button>Inside</Button></Popover>}
    </>
  );
}

await render(<WithPopover />);
const opener = byLabel('Name speaker');
await click(opener);
let dialogs = allByRole('dialog');
check('clicking the anchor opens one popover', dialogs.length === 1);
check('the popover is named by its title', dialogs[0] ? dialogTitle(dialogs[0]) === 'Who is Speaker 1?' : false);
check('focus moves into the popover', Boolean(dialogs[0]?.contains(document.activeElement)), String(document.activeElement?.outerHTML).slice(0, 120));
await press('Escape');
check('Escape closes the popover', allByRole('dialog').length === 0);
check('focus goes back to the anchor', document.activeElement === opener, String(document.activeElement?.outerHTML).slice(0, 120));

await click(opener);
check('it opens again', allByRole('dialog').length === 1);
await click(byLabel('Elsewhere'));
check('a click outside closes it', allByRole('dialog').length === 0);
await cleanup();

// ---- ConfirmDialog ----------------------------------------------------------------------------------------------------
const answers: boolean[] = [];
function AskDelete() {
  const confirm = useConfirm();
  return <Button onClick={async () => { answers.push(await confirm({ title: 'Delete "Q3 memo"?', message: 'This cannot be undone.', confirmLabel: 'Delete', tone: 'danger' })); }}>Delete memo</Button>;
}

await render(<ConfirmProvider><AskDelete /></ConfirmProvider>);
const ask = byLabel('Delete memo');
await click(ask);
dialogs = allByRole('alertdialog');
check('a danger confirmation is an alertdialog', dialogs.length === 1);
check('it is named by its title', dialogs[0] ? dialogTitle(dialogs[0]) === 'Delete "Q3 memo"?' : false);
check('focus starts on Cancel, so Enter never deletes by accident', document.activeElement?.textContent === 'Cancel', String(document.activeElement?.outerHTML).slice(0, 120));
await press('Escape');
check('Escape closes it', allByRole('alertdialog').length === 0);
check('Escape answers no', answers.length === 1 && answers[0] === false, JSON.stringify(answers));
check('focus goes back to the button that asked', document.activeElement === ask, String(document.activeElement?.outerHTML).slice(0, 120));

await click(ask);
await click(byLabel('Delete'));
check('the confirm button answers yes and closes it', answers[1] === true && allByRole('alertdialog').length === 0, JSON.stringify(answers));
await cleanup();

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll dialog checks passed');
