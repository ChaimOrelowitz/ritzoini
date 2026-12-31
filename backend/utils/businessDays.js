// The late-note rule, in whole business days (owner's decision, Dec 2026): a note is due by
// the end of the 3rd business day after the session, and a co-sign by the end of the 3rd
// business day after the peer signed. The day itself, weekends and federal holidays don't
// count; the Jewish calendar does not apply. All dates are 'YYYY-MM-DD', New York days.
const { isBusinessDay } = require('./publicHolidays');

const DAYS_ALLOWED = 3;

function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function dueDate(iso, days = DAYS_ALLOWED) {
  let d = iso;
  for (let left = days; left > 0;) { d = addDays(d, 1); if (isBusinessDay(d)) left--; }
  return d;
}

// Business days from `due` to `done`. 0 can still be late: due Friday, done Saturday.
function daysLate(due, done) {
  let n = 0;
  for (let d = addDays(due, 1); d <= done; d = addDays(d, 1)) if (isBusinessDay(d)) n++;
  return n;
}

const mondayOf = iso => addDays(iso, -((new Date(iso + 'T12:00:00Z').getUTCDay() + 6) % 7));

module.exports = { dueDate, daysLate, mondayOf, addDays };
