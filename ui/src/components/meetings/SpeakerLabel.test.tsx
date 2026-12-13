/**
 * A speaker label on a transcript line: a button with a full accessible name when that speaker can be named there,
 * plain text when not; and the speaker row the panel and the popover share. Rendered to static HTML, so it runs in
 * plain Node. Run with `npm run test:speaker-label --workspace=ui`.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { MeetingText } from './MeetingText';
import React from 'react';
import { en } from '../../../../server/src/i18n/en';
import { translator } from '../../../../server/src/i18n/messages';
import { MoveLineControl, MoveLineControlView, MovedLineMarkView, SpeakerLabel, SpeakerLabelView, SpeakerNamingPanel, SpeakerRowControls, type SpeakerRowProps } from './SpeakerNaming';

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
const namedRow = { ...row, row: { ...row.row, named: { label: 'Speaker 3', name: 'Kim Park', ref: 'STK-0001' }, suggestion: { label: 'Speaker 3', ref: 'STK-0002', score: 0.9, name: 'Jo Lin' }, canRemember: true } };
const compact = renderToStaticMarkup(<SpeakerRowControls {...namedRow} invitee={{ name: 'Jo Lin', ref: 'STK-0002' }} layout="compact" />);
check('a compact row (Voices to learn) names Listen and Remember voice after the person shown', compact.includes('aria-label="Listen to Kim Park"') && compact.includes('aria-label="Remember the voice of Kim Park"') && !compact.includes('Speaker 3'), compact);
check('a compact row never renames: no picker, no suggestion, no expected person, no label chip', !compact.includes('<select') && !compact.includes('Use name') && !compact.includes('Sounds like') && !compact.includes('gtd-chip'), compact);
const playing = renderToStaticMarkup(<SpeakerRowControls {...namedRow} listening layout="compact" />);
check('its Stop is named after the person too', playing.includes('aria-label="Stop listening to Kim Park"'), playing);
const jo = renderToStaticMarkup(<SpeakerRowControls {...namedRow} row={{ ...namedRow.row, named: { label: 'Speaker 3', name: 'Jo Lin', ref: 'STK-0002' } }} layout="compact" />);
check('two people with the same speaker number are told apart', jo.includes('aria-label="Listen to Jo Lin"'), jo);
const adding = renderToStaticMarkup(<SpeakerRowControls {...namedRow} row={{ ...namedRow.row, canRemember: false, remembered: true }} add={{ seconds: 8.3, onAdd: noop }} layout="compact" />);
check('a short voice offers adding this meeting, with the seconds it still needs, and no consent step', adding.includes('Add this meeting to Kim Park&#x27;s voice') && adding.includes('About 9 more seconds') && !adding.includes('Remember voice'), adding);
const inListNamed = renderToStaticMarkup(<SpeakerRowControls {...namedRow} />);
check('the panel row keeps the speaker number for Listen', inListNamed.includes('aria-label="Listen to Speaker 3"'), inListNamed);

// ---- Only this line ---------------------------------------------------------------------------------------------------
const lineOf = { index: 2, time: '00:00:10', speaker: 'Speaker 1', text: 'Fictional again.' };
const move = renderToStaticMarkup(<MoveLineControl line={lineOf} labels={['Speaker 1', 'Speaker 2']} names={[{ label: 'Speaker 2', name: 'Kim Park' }]} busy={false} onMove={() => {}} />);
check('"Only this line" is a labelled picker', move.includes('<select') && move.includes('Only this line: move to…'), move);
check('it offers the other speakers by name, then a new speaker, never the line\'s own', move.includes('>Kim Park (Speaker 2)<') && move.includes('value="new"') && !move.includes('value="Speaker 1"'), move);
const describedBy = /<select[^>]*aria-describedby="([^"]+)"/.exec(move)?.[1];
check('the hint is read with the picker', Boolean(describedBy) && move.includes(`id="${describedBy}"`) && move.includes('The transcript itself stays as it is.'), move);
check('nothing moves until Move is pressed, and Move waits for a choice', /<button[^>]*disabled=""[^>]*>Move<\/button>/.test(move), move);
const movedLine = { ...lineOf, speaker: 'Speaker 2', moved: 'Speaker 1' };
const moveOn = renderToStaticMarkup(<MoveLineControl line={movedLine} labels={['Speaker 1', 'Speaker 2', 'Speaker 3']} names={[]} busy={false} onMove={() => {}} />);
check('a moved line is offered neither where it is nor where it came from (that is Restore original speaker)', !moveOn.includes('value="Speaker 1"') && !moveOn.includes('value="Speaker 2"') && moveOn.includes('value="Speaker 3"'), moveOn);
const mark = renderToStaticMarkup(<MovedLineMarkView from="Speaker 1" fromName="Kim Park" canUndo />);
check('a moved line says so, and screen readers hear what it was moved from', mark.includes('>moved<') && mark.includes('class="sr-only">Moved from Kim Park (Speaker 1)<'), mark);
check('Restore original speaker names the person it goes back to', mark.includes('aria-label="Move this line back to Kim Park (Speaker 1)"') && mark.includes('>Restore original speaker<'), mark);
const markRead = renderToStaticMarkup(<MovedLineMarkView from="Speaker 1" canUndo={false} />);
check('where lines cannot be moved, the mark has no button', !markRead.includes('<button') && markRead.includes('>moved<'), markRead);

// Choosing a speaker sends nothing; Move sends exactly one move, to what was chosen. The view is a plain function: its
// picker and button are pressed here as a keyboard or a click would.
type Element = React.ReactElement<{ children?: React.ReactNode; onChange?: (v: string) => void; onClick?: () => void; disabled?: boolean }>;
const find = (node: React.ReactNode, test: (e: Element) => boolean): Element | null => {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const n of node) { const f = find(n, test); if (f) return f; } return null; }
  const e = node as Element;
  return test(e) ? e : find(e.props?.children, test);
};
const sent: string[] = [];
let chosen = '';
const view = (value: string) => MoveLineControlView({ t: translator(en), line: lineOf, labels: ['Speaker 1', 'Speaker 2'], names: [], busy: false, value, onChoose: (v) => { chosen = v; }, onMove: (to) => sent.push(to) });
const picker = find(view(''), (e) => typeof e.props?.onChange === 'function');
picker?.props.onChange?.('Speaker 2');
check('choosing a speaker (an arrow key on a closed picker) sends nothing', chosen === 'Speaker 2' && sent.length === 0, JSON.stringify(sent));
const button = (value: string) => find(view(value), (e) => typeof e.props?.onClick === 'function');
check('Move is off until a speaker is chosen', button('')?.props.disabled === true);
button(chosen)?.props.onClick?.();
check('Move sends exactly one move, to the chosen speaker', JSON.stringify(sent) === JSON.stringify(['Speaker 2']), JSON.stringify(sent));

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll speaker label checks passed');
