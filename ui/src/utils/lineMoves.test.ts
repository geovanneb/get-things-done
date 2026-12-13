/**
 * Moving one line to another speaker, on the page: the same hash as the server, moves applied only to the very line,
 * and the choices offered. Run with `npm run test:line-moves --workspace=ui`.
 */
import { applyLineMoves, labelsOfLines, lineRef, lineTextHash, moveLineBody, moveTargets } from './lineMoves';
import { movesRevision } from '../../../server/src/services/speakerData';
import { transcriptParts, transcriptTurns } from './transcriptReading';
import { writtenParts } from '../../../server/src/services/speakerData';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  ' + detail : ''}`);
  if (!ok) failures++;
}

// The server's hash of "Fictional words." (server/tests/line-moves.test.ts checks the same value there).
check('the hash is the server\'s', lineTextHash('Fictional words.') === lineTextHash('  Fictional   words. '), lineTextHash('Fictional words.'));
check('the hash is fixed (FNV-1a 32)', lineTextHash('') === '811c9dc5' && lineTextHash('a') === 'e40c292c', `${lineTextHash('')} ${lineTextHash('a')}`);

const text = '```text\n#1 [00:00:00 → 00:00:05] Speaker 1\n  Fictional words.\n\n#2 [00:00:05 → 00:00:09] Speaker 2\n  More fictional words.\n\n#3 [00:00:09 → 00:00:12] Speaker 1\n  Fictional again.\n```\n';
const parts = transcriptParts(text)!;
const move = { ...lineRef({ index: 2, time: parts[2]!.time, text: parts[2]!.text }), from: 'Speaker 1', to: 'Speaker 2' };
const moved = applyLineMoves(parts, [move]);
check('the moved line counts for its new speaker', moved[2]!.speaker === 'Speaker 2' && moved[2]!.moved === 'Speaker 1');
check('the other lines stay as written', moved[0]!.speaker === 'Speaker 1' && !moved[0]!.moved && moved[1]!.speaker === 'Speaker 2');
check('each line knows its place', moved.map((p) => p.index).join() === '0,1,2');
check('a move whose words changed is ignored', applyLineMoves(parts, [{ ...move, text_hash: '00000000' }])[2]!.speaker === 'Speaker 1');
check('a move whose start changed is ignored', applyLineMoves(parts, [{ ...move, start: '00:00:10' }])[2]!.speaker === 'Speaker 1');
check('a move from another label is ignored', applyLineMoves(parts, [{ ...move, from: 'Speaker 3' }])[2]!.speaker === 'Speaker 1');
const newSpeaker = applyLineMoves(parts, [{ ...move, to: 'Speaker 3' }]);
check('a line moved to a new speaker makes that speaker', labelsOfLines(newSpeaker).join() === 'Speaker 1,Speaker 2,Speaker 3');
check('a speaker whose only line moved away is gone from the lines', labelsOfLines(applyLineMoves(parts, [{ ...lineRef({ index: 1, time: parts[1]!.time, text: parts[1]!.text }), from: 'Speaker 2', to: 'Speaker 1' }])).join() === 'Speaker 1');

const targets = moveTargets(['Speaker 10', 'Speaker 1', 'Speaker 2'], 'Speaker 1', [{ label: 'Speaker 2', name: 'Kim Park' }]);
check('targets: every other speaker, in order, named when they are', JSON.stringify(targets) === JSON.stringify([{ value: 'Speaker 2', label: 'Kim Park (Speaker 2)' }, { value: 'Speaker 10', label: 'Speaker 10' }]), JSON.stringify(targets));

// An unlabelled part in the middle: the queue's reader still reads the transcript, and counts parts as the server does.
const unlabelled = '```text\n#1 [00:00:00 → 00:00:05] Speaker 1\n  One.\n\n#2 [00:00:05 → 00:00:06] (no speaker label)\n  Hmm.\n\n#3 [00:00:06 → 00:00:09] Speaker 2\n  Two.\n```\n';
const queueParts = transcriptParts(unlabelled);
check('the queue reader reads a transcript with an unlabelled part', Boolean(queueParts) && queueParts!.length === 3 && !queueParts![1]!.speaker, JSON.stringify(queueParts));
const server = writtenParts(unlabelled).map((p) => [p.index, p.start, p.speaker, lineTextHash(p.text)]);
const page = applyLineMoves(queueParts ?? []).map((p) => [p.index, p.time, p.speaker ?? null, lineTextHash(p.text)]);
check('page and server count the same parts with the same words', JSON.stringify(server) === JSON.stringify(page), `${JSON.stringify(server)} ${JSON.stringify(page)}`);
check('the reviewed reader counts them the same', JSON.stringify(applyLineMoves(transcriptTurns(unlabelled) ?? []).map((p) => [p.index, p.time])) === JSON.stringify(server.map(([i, t]) => [i, t])));
const after = applyLineMoves(queueParts ?? [], [{ ...lineRef({ index: 2, time: '00:00:06', text: 'Two.' }), from: 'Speaker 2', to: 'Speaker 1' }]);
check('the line after the unlabelled part can be moved there', after[2]!.speaker === 'Speaker 1' && after[2]!.moved === 'Speaker 2');

const body = moveLineBody({ index: 2, time: '00:00:06', text: 'Two.' }, 'new', [move]);
check('a move request names the line, where it goes and the moves the page saw, as the server counts them', body.to === 'new' && body.part.index === 2 && body.part.text_hash === lineTextHash('Two.') && body.moves_revision === movesRevision([move]) && body.moves_revision !== movesRevision([]), JSON.stringify(body));

if (failures) { console.error(`${failures} failed`); process.exit(1); }
console.log('all passed');
