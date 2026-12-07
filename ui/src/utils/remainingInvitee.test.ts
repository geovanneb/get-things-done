import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordParticipants, remainingInvitee } from './voiceprints';

const row = (label: string, named?: { name: string; ref?: string }, suggestion?: { name: string }) => ({
  label, named: named ? { label, ...named } : undefined, suggestion: suggestion ? { label, ref: 'STK-0009', score: 0.9, ...suggestion } : null,
});
const kim = { name: 'Kim Park', ref: 'STK-0002' };
const jo = { name: 'Jo Lin', ref: 'STK-0003' };

test('one unnamed speaker and one expected person left: that person, for that speaker', () => {
  const rows = [row('Speaker 1', { name: 'Me', ref: 'me' }), row('Speaker 2')];
  assert.deepEqual(remainingInvitee({ rows, participants: [{ name: 'Me', ref: 'me' }, kim] }), { label: 'Speaker 2', person: kim });
});

test('a person given to a speaker counts by stakeholder or by name, either case', () => {
  const rows = [row('Speaker 1', { name: 'kim park' }), row('Speaker 2'), row('Speaker 3', jo)];
  assert.deepEqual(remainingInvitee({ rows, participants: [kim, jo, { name: 'Guest Speaker' }] }), { label: 'Speaker 2', person: { name: 'Guest Speaker' } });
});

test('no hint when it is not certain', () => {
  const two = [row('Speaker 1'), row('Speaker 2')];
  assert.equal(remainingInvitee({ rows: two, participants: [kim] }), null, 'two speakers unnamed');
  const one = [row('Speaker 1', kim), row('Speaker 2')];
  assert.equal(remainingInvitee({ rows: one, participants: [kim, jo, { name: 'Guest' }] }), null, 'two people left');
  assert.equal(remainingInvitee({ rows: one, participants: [kim] }), null, 'nobody left');
  assert.equal(remainingInvitee({ rows: one, participants: [] }), null, 'no roster');
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', kim), row('Speaker 2', undefined, { name: 'Jo Lin' })], participants: [kim, jo] }), null,
    'a voice suggestion takes precedence');
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', kim), row('Speaker 2', kim)], participants: [kim, jo] }), null, 'everyone named');
});

test('an unused voice suggestion does not count as a given name', () => {
  const rows = [row('Speaker 1', undefined, { name: 'Jo Lin' }), row('Speaker 2', kim), row('Speaker 3')];
  assert.equal(remainingInvitee({ rows, participants: [kim, jo] }), null, 'two speakers unnamed: the suggested one is not named');
});

test('the same person listed twice is one person', () => {
  const rows = [row('Speaker 1', kim), row('Speaker 2')];
  assert.deepEqual(remainingInvitee({ rows, participants: [kim, jo, { ...jo }] }), { label: 'Speaker 2', person: jo });
});

test('a reviewed meeting expects the attendees of its confirmed record only', () => {
  const attendees = [{ name: 'Kim Park', ref: 'STK-0002' }, { name: 'Old Link', ref: 'STK-0099', ref_found: false }, { name: 'Guest', ref: null }, { name: ' ', ref: null }];
  assert.deepEqual(recordParticipants({ confirmation: 'confirmed', attendees }), [kim, { name: 'Old Link' }, { name: 'Guest' }]);
  assert.deepEqual(recordParticipants({ confirmation: null, attendees }), [], 'not confirmed yet');
  assert.deepEqual(recordParticipants({ confirmation: 'rejected', attendees }), []);
  assert.deepEqual(recordParticipants(null), []);
});

test('two stakeholders with the same name stay two people', () => {
  const a1 = { name: 'Guest A', ref: 'STK-0011' };
  const a2 = { name: 'Guest A', ref: 'STK-0012' };
  const b = { name: 'Guest B', ref: 'STK-0013' };
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', a1), row('Speaker 2')], participants: [a1, a2, b] }), null, 'by stakeholder: two left');
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', { name: 'guest a' }), row('Speaker 2')], participants: [a1, a2, b] }), null, 'a typed name that could be either');
  const meToo = { name: 'Kim Park', ref: 'me' };
  assert.deepEqual(remainingInvitee({ rows: [row('Speaker 1', meToo), row('Speaker 2')], participants: [meToo, kim] }), { label: 'Speaker 2', person: kim },
    'you and a stakeholder of the same name are told apart by stakeholder');
});

test('a split speaker or a guest not on the list shows nothing', () => {
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', kim), row('Speaker 2', kim), row('Speaker 3')], participants: [kim, jo] }), null, 'one person on two speakers');
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', kim), row('Speaker 2', { name: 'Walk-in Visitor' }), row('Speaker 3')], participants: [kim, jo] }), null, 'someone not expected');
  const me = { name: 'Me', ref: 'me' };
  assert.equal(remainingInvitee({ rows: [row('Speaker 1', me), row('Speaker 2', me), row('Speaker 3')], participants: [kim] }), null, 'you on two speakers, not on the list');
});

test('you may be named without being on the list', () => {
  assert.deepEqual(remainingInvitee({ rows: [row('Speaker 1', { name: 'Me', ref: 'me' }), row('Speaker 2')], participants: [kim] }), { label: 'Speaker 2', person: kim });
});

test('a voice suggestion not shown yet (stakeholders still loading) still wins', () => {
  const rows = [row('Speaker 1', kim), row('Speaker 2')];
  assert.equal(remainingInvitee({ rows, participants: [kim, jo], suggested: ['Speaker 2'] }), null);
  assert.deepEqual(remainingInvitee({ rows, participants: [kim, jo], suggested: ['Speaker 1'] }), { label: 'Speaker 2', person: jo }, 'a suggestion for another speaker does not matter');
});
