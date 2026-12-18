// Office hours for the eCW extension (utils/workHours.js). Pure date math, nothing external.
// Run: node --test test/workHours.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { workHours } = require('../utils/workHours');
const { easternToUtc } = require('../utils/easternTime');

const at = (date, time) => workHours(easternToUtc(date, time));
const ny = (iso) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

test('Sunday to Thursday, 7 AM to 6 PM', () => {
  assert.equal(at('2026-12-17', '10:00').working, true);                 // Thursday
  assert.equal(at('2026-12-17', '17:59').working, true);
  assert.equal(at('2026-12-17', '18:00').reason, 'after_hours');
  assert.equal(at('2026-12-20', '06:59').reason, 'before_hours');        // Sunday
  assert.equal(at('2026-12-20', '07:00').working, true);
});

test('Friday ends at 4 PM, Shabbos is off and work starts again Sunday 7 AM', () => {
  assert.equal(at('2026-12-18', '15:59').working, true);
  assert.equal(at('2026-12-18', '16:00').working, false);
  const sat = at('2026-12-19', '12:00');
  assert.equal(sat.reason, 'shabbos');
  assert.equal(ny(sat.next_start), 'Sun, Dec 20, 7:00 AM');
});

test('erev Yom Tov ends at 4 PM; Yom Tov is off, chol hamoed is a workday', () => {
  assert.equal(at('2027-04-21', '15:00').working, true);                 // Wed, erev Pesach
  assert.equal(at('2027-04-21', '16:30').reason, 'after_hours');
  const pesach = at('2027-04-22', '10:00');                              // Thu, Pesach I
  assert.equal(pesach.reason, 'yom_tov');
  assert.equal(ny(pesach.next_start), 'Sun, Apr 25, 7:00 AM');           // Fri Yom Tov, then Shabbos
  assert.equal(at('2027-04-26', '17:00').working, true);                 // Mon, chol hamoed
  assert.equal(at('2027-04-27', '16:30').working, false);                // Tue, erev Pesach VII
  assert.equal(at('2027-10-11', '09:00').reason, 'yom_tov');             // Yom Kippur
});

test('follows the clock change', () => {
  assert.equal(at('2027-03-14', '07:05').working, true);                 // first day of daylight time
  assert.equal(at('2027-11-07', '06:55').working, false);                // first day of standard time
});
