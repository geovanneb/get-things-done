/**
 * A speaker label on a transcript line: a button with a full accessible name when that speaker can be named there,
 * plain text when not; and the speaker row the panel and the popover share. Rendered to static HTML, so it runs in
 * plain Node. Run with `npm run test:speaker-label --workspace=ui`.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MeetingText } from './MeetingText';
import { SpeakerLabel, SpeakerLabelView, SpeakerNamingPanel, SpeakerRowControls, type SpeakerRowProps } from './SpeakerNaming';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

// ---- The label ------------------------------------------------------------------------------------------------------
const unnamed = renderToStaticMarkup(<SpeakerLabelView label="Speaker 3" nameable />);
check('a nameable label is a real button', /<button[^>]*type="button"/.test(unnamed), unnamed);
check('its accessible name says who it is and what it does', unnamed.includes('aria-label="Speaker 3, not named yet — name this speaker"'), unnamed);
check('it says it opens a dialog, and that it is closed', unnamed.includes('aria-haspopup="dialog"') && unnamed.includes('aria-expanded="false"'), unnamed);
check('it shows the label as the line did', />Speaker 3<\/button>:/.test(unnamed), unnamed);

const named = renderToStaticMarkup(<SpeakerLabelView label="Speaker 3" name="Kim Park" nameable expanded />);
check('a named label starts with what it shows', named.includes('aria-label="Kim Park (Speaker 3) — change the name"'), named);
check('the line it was opened from is the expanded one', named.includes('aria-expanded="true"'), named);
check('the name shows, with the label after it', named.includes('Kim Park<span') && named.includes(' (Speaker 3)</span>'), named);

const readOnly = renderToStaticMarkup(<SpeakerLabelView label="Speaker 3" name="Kim Park" nameable={false} />);
check('a read-only label is no button', !readOnly.includes('<button'), readOnly);
check('a read-only label still shows the name and label', readOnly.includes('Kim Park') && readOnly.includes('(Speaker 3)'), readOnly);

const outside = renderToStaticMarkup(<SpeakerLabel label="Speaker 3" />);
check('without a source to name (a live draft, a digest, notes), the label is plain text', !outside.includes('<button') && outside.includes('Speaker 3:'), outside);
check('without a source there is no panel either', renderToStaticMarkup(<SpeakerNamingPanel />) === '');
check('a transcript outside any naming renders without a button', !renderToStaticMarkup(<MeetingText url="/x" />).includes('aria-haspopup'));

// ---- The row the panel and the popover share ------------------------------------------------------------------------
const noop = () => {};
const row: SpeakerRowProps = {
  row: { label: 'Speaker 3', named: undefined, suggestion: { label: 'Speaker 3', ref: 'STK-0001', score: 0.9, name: 'Kim Park' }, canRemember: false, remembered: false },
  evidence: { first: { time: '00:01:05', text: 'Fictional words.' }, count: 4 }, editable: true, busy: false,
  invitee: null, onUseInvitee: noop, onDismissInvitee: noop,
  options: [{ value: '', label: 'Not named' }, { value: 'ref:STK-0001', label: 'Kim Park' }],
  listening: false, canListen: true, onListen: noop, onPick: noop, onPickValue: () => null, onUse: noop, onDismiss: noop, onRemember: noop,
};
const stacked = renderToStaticMarkup(<SpeakerRowControls {...row} layout="stacked" />);
check('the row has the picker for exactly this speaker', stacked.includes('aria-label="Who is Speaker 3"'), stacked);
check('the row has Listen for this speaker', stacked.includes('aria-label="Listen to Speaker 3"'), stacked);
check('the row has the suggestion with Use and Not them', stacked.includes('aria-label="Name Speaker 3 Kim Park"') && stacked.includes('aria-label="Speaker 3 is not Kim Park"'), stacked);
check('stacked puts its parts under each other (for a popover)', stacked.includes('flex-direction:column'), stacked);
check('the row is not a list item: its frame is the caller\'s', !stacked.startsWith('<li'), stacked);
check('in a popover the row does not repeat the speaker its title names', !stacked.includes('gtd-chip') && !stacked.includes('Not named yet'), stacked);
const inList = renderToStaticMarkup(<SpeakerRowControls {...row} />);
check('in the list the row says which speaker and who it is', inList.includes('gtd-chip">Speaker 3<') && inList.includes('Not named yet'), inList);
const readRow = renderToStaticMarkup(<SpeakerRowControls {...row} editable={false} />);
check('a read-only row has no picker and no suggestion actions', !readRow.includes('<select') && !readRow.includes('Not them'), readRow);
const namedRow = { ...row, row: { ...row.row, named: { label: 'Speaker 3', name: 'Kim Park', ref: 'STK-0001' }, suggestion: null, canRemember: true } };
const compact = renderToStaticMarkup(<SpeakerRowControls {...namedRow} invitee={{ name: 'Jo Lin', ref: 'STK-0002' }} layout="compact" />);
check('a compact row (Voices to learn) shows who, Listen and Remember voice', compact.includes('Kim Park') && compact.includes('aria-label="Listen to Speaker 3"') && compact.includes('aria-label="Remember the voice of Kim Park"'), compact);
check('a compact row never renames: no picker, no suggestion, no expected person, no label chip', !compact.includes('<select') && !compact.includes('Use name') && !compact.includes('gtd-chip'), compact);

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll speaker label checks passed');
