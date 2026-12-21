// node --test test/zohoSchedule.test.js — the session-time rules (pure planner, no DB).
// The planner needs no database; a placeholder lets db/supabase load.
process.env.SUPABASE_URL ||= 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_KEY ||= 'test';
const test = require('node:test');
const assert = require('node:assert');
const { planSchedule, parseZohoTime, heldVisits } = require('../utils/zohoSchedule');

const TODAY = '2026-12-16';
const group = (o = {}) => ({ id: 'g1', group_name: 'Sleep Routine Skills Group', status: 'active', start_time: '21:50:00',
  default_duration: 45, instructor_id: 'i1', zoho_session_id: 'z1', ...o });
const zrow = (o = {}) => ({ id: 'z1', session_name: 'Sleep Routine Skills Group', status: 'Active', start_time: '17:20', instructor_id: 'zi1', ...o });
const sess = (date, time, o = {}) => ({ id: 's' + date, group_id: 'g1', session_date: date, start_time: time + ':00', ecw_time: time + ':00',
  duration: 45, status: date >= TODAY ? 'scheduled' : 'completed', locked: false, paid: false, ...o });
const run = (o = {}) => planSchedule({ groups: [group(o.group)], zoho: { z1: zrow(o.zoho) }, sessions: o.sessions || [], occ: { z1: o.occ || {} },
  prev: o.prev || {}, visits: o.visits || [], instructorByZoho: o.inst || { zi1: 'i1' }, today: TODAY });

test('parses the time formats Zoho uses', () => {
  assert.strictEqual(parseZohoTime('5:45 PM'), '17:45');
  assert.strictEqual(parseZohoTime('12:05 am'), '00:05');
  assert.strictEqual(parseZohoTime('12:30 PM'), '12:30');
  assert.strictEqual(parseZohoTime('17:45:00'), '17:45');
  assert.strictEqual(parseZohoTime('2026-12-16T17:45:00-05:00'), '17:45');
  assert.strictEqual(parseZohoTime('soon'), null);
  assert.strictEqual(parseZohoTime('13:00 PM'), null);
  assert.strictEqual(parseZohoTime(null), null);
});

test("an upcoming session takes its own Zoho date's time over the group's", () => {
  const p = run({ sessions: [sess('2026-12-16', '21:50'), sess('2026-12-23', '21:50')],
    occ: { '2026-12-16': { time: '17:45' }, '2026-12-23': { time: '17:45' } } });
  assert.deepStrictEqual(p.sessionChanges.map(c => [c.date, c.old, c.new, c.why]),
    [['2026-12-16', '21:50', '17:45', 'Zoho'], ['2026-12-23', '21:50', '17:45', 'Zoho']]);
  assert.deepStrictEqual(p.groupChanges.map(c => [c.old, c.new]), [['21:50', '17:45']]);
});

test("a date with no time of its own falls back to the Zoho group's time", () => {
  const p = run({ sessions: [sess('2026-12-23', '21:50')], occ: { '2026-12-23': { time: null } } });
  assert.deepStrictEqual(p.sessionChanges.map(c => c.new), ['17:20']);
});

test('a one-day change moves that day only; the group keeps the usual time', () => {
  const p = run({ group: { start_time: '17:45:00' },
    sessions: [sess('2026-12-16', '17:45'), sess('2026-12-23', '17:45'), sess('2026-12-30', '17:45')],
    occ: { '2026-12-16': { time: '18:00' }, '2026-12-23': { time: '17:45' }, '2026-12-30': { time: '17:45' } } });
  assert.deepStrictEqual(p.sessionChanges.map(c => [c.date, c.new]), [['2026-12-16', '18:00']]);
  assert.deepStrictEqual(p.groupChanges, []);
});

test('a session changed by hand is kept and listed', () => {
  const p = run({ group: { start_time: '17:45:00' }, sessions: [sess('2026-12-23', '19:00')], occ: { '2026-12-23': { time: '17:45' } } });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.match(p.review[0].reason, /by hand/);
});

test("a session matching what Zoho said last run is the sync's own, so it follows Zoho", () => {
  const p = run({ group: { start_time: '17:45:00' }, sessions: [sess('2026-12-23', '18:00')], occ: { '2026-12-23': { time: '18:15' } },
    prev: { z1: { group: '17:20', dates: { '2026-12-23': '18:00' } } } });
  assert.deepStrictEqual(p.sessionChanges.map(c => c.new), ['18:15']);
});

test('locked or paid sessions never change', () => {
  const p = run({ sessions: [sess('2026-12-23', '21:50', { locked: true }), sess('2026-12-30', '21:50', { paid: true })],
    occ: { '2026-12-23': { time: '17:45' }, '2026-12-30': { time: '17:45' } } });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.strictEqual(p.review.filter(r => /Locked or paid/.test(r.reason)).length, 2);
});

test('cancelled, skipped and ended sessions are left to the other steps', () => {
  const p = run({ sessions: [sess('2026-12-23', '21:50', { status: 'cancelled' }), sess('2026-12-30', '21:50', { status: 'group_ended' })],
    occ: { '2026-12-23': { time: '17:45' }, '2026-12-30': { time: '17:45' } } });
  assert.deepStrictEqual(p.sessionChanges, []);
});

test('a date Zoho has cancelled is left to the cancellation step', () => {
  const p = run({ sessions: [sess('2026-12-23', '21:50')], occ: { '2026-12-23': { time: '17:45', cancelled: true } } });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.deepStrictEqual(p.review, []);
});

test('a past session takes the time of the one eCW visit held that day', () => {
  const p = run({ sessions: [sess('2026-12-09', '21:50')],
    visits: [{ date: '2026-12-09', name: 'Sleep Routine Skills Group', ecw_group_id: 1, time: '17:45' }] });
  assert.deepStrictEqual(p.sessionChanges.map(c => [c.date, c.new, c.why]), [['2026-12-09', '17:45', 'eCW']]);
});

test('two eCW visits that day go to review instead', () => {
  const p = run({ sessions: [sess('2026-12-09', '21:50')],
    visits: [{ date: '2026-12-09', name: 'Sleep Routine Skills Group', ecw_group_id: 1, time: '17:45' },
             { date: '2026-12-09', name: 'Sleep Routine Skills Group', ecw_group_id: 2, time: '17:20' }] });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.match(p.review[0].reason, /2 visits/);
});

test('past: locked is listed, paid is left alone, no visit changes nothing', () => {
  const v = d => ({ date: d, name: 'Sleep Routine Skills Group', ecw_group_id: 1, time: '17:45' });
  const p = run({ sessions: [sess('2026-12-02', '21:50', { locked: true }), sess('2026-11-25', '21:50', { locked: true, paid: true }), sess('2026-11-18', '21:50')],
    visits: [v('2026-12-02'), v('2026-11-25')] });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.deepStrictEqual(p.review.map(r => r.date), ['2026-12-02']);
});

test('cancelled eCW encounters and ones gone from eCW are not held visits', () => {
  const v = heldVisits([
    { visit_date: '2026-12-02', ecw_group_id: 1, start_time: '17:45:00', group_name: 'X', visit_status: 'CHK' },
    { visit_date: '2026-12-02', ecw_group_id: 1, start_time: '17:45:00', group_name: 'X', visit_status: 'ARR' },
    { visit_date: '2026-12-02', ecw_group_id: 2, start_time: '17:20:00', group_name: 'X', visit_status: 'CANC' },
    { visit_date: '2026-12-02', ecw_group_id: 3, start_time: '19:00:00', group_name: 'X', visit_status: 'CHK', absent_import_id: 9 },
  ]);
  assert.deepStrictEqual(v.map(x => x.time), ['17:45']);
});

test('name, instructor, Completed and missing dates are listed, never changed', () => {
  const p = run({ zoho: { session_name: 'Sleep Routine Group', status: 'Completed', instructor_id: 'zi2', instructor_name: 'B' },
    inst: { zi1: 'i1', zi2: 'i2' }, group: { start_time: '17:20:00' },
    sessions: [sess('2026-12-23', '17:20'), sess('2026-12-30', '17:20')], occ: { '2026-12-23': { time: '17:20' } } });
  const reasons = p.review.map(r => r.reason).join(' | ');
  assert.match(reasons, /Name differs/);
  assert.match(reasons, /Instructor differs/);
  assert.match(reasons, /Completed in Zoho/);
  assert.match(reasons, /Zoho doesn't/);
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.deepStrictEqual(p.groupChanges, []);
});

test("an unreadable Zoho time is listed and doesn't move anything", () => {
  const p = run({ group: { start_time: '17:20:00' }, sessions: [sess('2026-12-23', '17:20')], occ: { '2026-12-23': { time: null, raw: 'TBD' } } });
  assert.deepStrictEqual(p.sessionChanges, []);
  assert.match(p.review[0].reason, /couldn't be read/);
});
