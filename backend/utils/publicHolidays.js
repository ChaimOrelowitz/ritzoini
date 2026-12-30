// US federal holidays, by rule, so there is no list to keep up to date.
// One that lands on Saturday is observed Friday; on Sunday, Monday.

const iso = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const weekday = date => new Date(date + 'T12:00:00Z').getUTCDay();   // 0 Sunday … 6 Saturday

function observed(y, m, d) {
  const w = weekday(iso(y, m, d));
  return iso(y, m, d + (w === 6 ? -1 : w === 0 ? 1 : 0));
}
const nth = (y, m, day, n) => iso(y, m, 1 + (day - weekday(iso(y, m, 1)) + 7) % 7 + (n - 1) * 7);
const last = (y, m, day) => { const end = iso(y, m + 1, 0); return iso(y, m + 1, -((weekday(end) - day + 7) % 7)); };

const cache = new Map();
function federalHolidays(y) {
  if (!cache.has(y)) cache.set(y, new Set([
    observed(y, 1, 1),        // New Year's Day
    nth(y, 1, 1, 3),          // Martin Luther King Jr. Day
    nth(y, 2, 1, 3),          // Presidents' Day
    last(y, 5, 1),            // Memorial Day
    observed(y, 6, 19),       // Juneteenth
    observed(y, 7, 4),        // Independence Day
    nth(y, 9, 1, 1),          // Labor Day
    nth(y, 10, 1, 2),         // Columbus Day
    observed(y, 11, 11),      // Veterans Day
    nth(y, 11, 4, 4),         // Thanksgiving
    observed(y, 12, 25),      // Christmas
    observed(y + 1, 1, 1),    // next New Year's Day can be observed on Dec 31
  ]));
  return cache.get(y);
}

// Monday–Friday and not a federal holiday. date: 'YYYY-MM-DD'.
function isBusinessDay(date) {
  const w = weekday(date);
  return w !== 0 && w !== 6 && !federalHolidays(Number(date.slice(0, 4))).has(date);
}

module.exports = { isBusinessDay, federalHolidays };
