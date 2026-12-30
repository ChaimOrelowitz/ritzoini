// Late peer notes (utils/peerNoteTimeliness.js): the clock, note states and calendar links.
// Run: node --test test/peerNoteTimeliness.test.js
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { businessHours, bucketOf, missingState, linkCalendars, matchLooseNotes } = require('../utils/peerNoteTimeliness');
const { easternToUtc: at } = require('../utils/easternTime');

test('Shabbos and Yom Tov do not count', () => {
  assert.equal(businessHours(at('2026-12-14', '17:00'), at('2026-12-15', '17:00')), 24);
  assert.equal(businessHours(at('2026-12-17', '17:00'), at('2026-12-20', '17:00')), 48);   // Thu → Sun
  assert.equal(businessHours(at('2026-12-19', '10:00'), at('2026-12-20', '01:00')), 1);    // held on Shabbos
  assert.equal(businessHours(at('2027-04-21', '12:00'), at('2027-04-25', '12:00')), 24);   // two days Yom Tov + Shabbos
  assert.equal(businessHours(at('2026-10-29', '12:00'), at('2026-11-02', '12:00')), 73);   // extra hour, clocks change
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
