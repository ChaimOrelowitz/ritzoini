// Late peer notes (utils/peerNoteTimeliness.js): the clock, note states and calendar links.
// Run: node --test test/peerNoteTimeliness.test.js
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { businessHours, bucketOf, missingState, linkCalendars, matchLooseNotes } = require('../utils/peerNoteTimeliness');
const { isBusinessDay, federalHolidays } = require('../utils/publicHolidays');
const { easternToUtc: at } = require('../utils/easternTime');

test('only business days count', () => {
  assert.equal(businessHours(at('2026-12-14', '17:00'), at('2026-12-15', '17:00')), 24);
  assert.equal(businessHours(at('2026-12-18', '17:00'), at('2026-12-21', '17:00')), 24);   // Fri → Mon
  assert.equal(businessHours(at('2026-12-20', '10:00'), at('2026-12-21', '01:00')), 1);    // held on Sunday
  assert.equal(businessHours(at('2026-12-24', '12:00'), at('2026-12-28', '12:00')), 24);   // Christmas + weekend
  assert.equal(businessHours(at('2027-04-21', '12:00'), at('2027-04-23', '12:00')), 48);   // Pesach counts
  assert.equal(businessHours(at('2026-10-30', '12:00'), at('2026-11-02', '12:00')), 24);   // clocks change on the weekend
});

test('federal holidays, including observed days', () => {
  assert.deepEqual([...federalHolidays(2026)].sort(), ['2026-01-01', '2026-01-19', '2026-02-16', '2026-05-25', '2026-06-19',
    '2026-07-03', '2026-09-07', '2026-10-12', '2026-11-11', '2026-11-26', '2026-12-25', '2027-01-01']);
  assert.equal(isBusinessDay('2027-12-31'), false);   // New Year's 2028 is a Saturday
  assert.equal(isBusinessDay('2027-07-05'), false);   // July 4 is a Sunday
  assert.equal(isBusinessDay('2026-12-24'), true);
});

test('buckets start exactly on the hour', () => {
  assert.deepEqual([23.9, 24, 47.9, 48, 71.9, 72].map(bucketOf), ['recent', '24', '24', '48', '48', '72']);
});

test('which calendar rows are missing a note', () => {
  const row = o => ({ VisitStatusID: 1, PatientId: 5, AppText: 'A, B (x)', EncounterId: 0, ...o });
  assert.equal(missingState(row({ VisitStatusID: 3 })), 'not_started');
  assert.equal(missingState(row({ EncounterId: 9, EncounterStatus: '2' })), 'open');
  assert.equal(missingState(row({ EncounterId: 9, EncounterStatus: '3' })), null);
  assert.equal(missingState(row({ EncounterId: 9, EncounterStatus: '5' })), null);
  for (const s of [4, 7, 9]) assert.equal(missingState(row({ VisitStatusID: s })), null);
});

test('only an identical name links by itself', () => {
  const cals = [{ id: '1', name: 'Horowitz, Ahron, NYCPS' }, { id: '2', name: 'Vogel, Levi, NYCPS' }, { id: '3', name: 'Einhorn, Aron Zelig, CRPA' }];
  const provs = [{ id: '9', name: 'Horowitz, Aharon, NYCPS', active: true }];
  const p = (id, n) => ({ peer_airtable_id: id, peer_name: n });
  const peers = [p('a', 'Horowitz, Aharon'), p('b', 'Vogel, Levi'), p('c', 'Einhorn, Aron'), p('d', 'New, Peer')];
  const out = linkCalendars(peers, cals, {}, provs);
  assert.deepEqual(out.map(x => x.state), ['confirm', 'linked', 'confirm', 'not_visible']);
  assert.equal(out[0].other_provider, 'Horowitz, Aharon, NYCPS');
  assert.equal(linkCalendars(peers, cals, { c: '3' }, provs)[2].state, 'linked');
  assert.equal(linkCalendars(peers, cals, { b: '77' }, provs)[1].state, 'not_visible');   // access was taken away
});

test('a note written outside the calendar covers one session, nearest time first', () => {
  const s = (visit_id, start_minutes, o = {}) => ({ visit_id, start_minutes, peer_key: 'p', patient_id: '5', date: '2026-12-14', ...o });
  const n = (eid, start, o = {}) => ({ eid, start, peer: 'p', pid: '5', date: '2026-12-14', ...o });
  const two = matchLooseNotes([s('a', 480), s('b', 600)], [n('1', 605)]);
  assert.equal(two.get('b').sameTime, true);
  assert.equal(two.has('a'), false);                                             // seen twice, one note
  assert.equal(matchLooseNotes([s('a', 480)], [n('1', 900)]).get('a').sameTime, false);
  for (const o of [{ pid: '6' }, { peer: 'q' }, { date: '2026-12-15' }]) assert.equal(matchLooseNotes([s('a', 480)], [n('1', 480, o)]).size, 0);
});
