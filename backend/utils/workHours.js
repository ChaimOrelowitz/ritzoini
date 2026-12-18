// Office hours for the eCW extension's automatic work, in New York time:
//   Sunday–Thursday 7:00 AM – 6:00 PM
//   Friday and erev Yom Tov 7:00 AM – 4:00 PM (any day whose next day is Shabbos or Yom Tov)
//   Shabbos and Yom Tov: off
// The extension asks GET /api/ecw-lock/hours; the email alert (utils/ecwLoginAlert.js) stays
// quiet outside these hours. Yom Tov dates are in utils/yomTov.js.

const { easternToUtc } = require('./easternTime');
const { YOM_TOV, YOM_TOV_LAST_YEAR } = require('./yomTov');

const START = '07:00', END = '18:00', SHORT_END = '16:00';

// The New York calendar date of an instant, 'YYYY-MM-DD'.
function nyDate(instant) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}
function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const weekday = (dateStr) => new Date(dateStr + 'T12:00:00Z').getUTCDay();   // 0 Sunday … 6 Shabbos

// Why a day is off, or null for a workday.
function offReason(dateStr) {
  if (weekday(dateStr) === 6) return 'shabbos';
  if (YOM_TOV.has(dateStr)) return 'yom_tov';
  return null;
}

// That day's working window as instants, or null on Shabbos and Yom Tov.
function dayWindow(dateStr) {
  if (offReason(dateStr)) return null;
  const end = offReason(addDays(dateStr, 1)) ? SHORT_END : END;
  return { start: easternToUtc(dateStr, START), end: easternToUtc(dateStr, end) };
}

let warned = false;
// { working, reason, window_start, window_end, next_start }. Times are ISO strings; window_* is
// today's window (null on a day off), next_start the next time work starts after now.
function workHours(now = new Date()) {
  const today = nyDate(now);
  if (!warned && Number(today.slice(0, 4)) >= YOM_TOV_LAST_YEAR) {
    warned = true;
    console.warn(`[work-hours] The Yom Tov list in utils/yomTov.js ends with ${YOM_TOV_LAST_YEAR}: add the next years.`);
  }
  const win = dayWindow(today);
  const working = !!win && now >= win.start && now < win.end;
  let next = null;
  for (let i = 0; i < 14 && !next; i++) {
    const w = dayWindow(addDays(today, i));
    if (w && w.start > now) next = w.start;
  }
  const reason = working ? 'working' : offReason(today) || (now < win.start ? 'before_hours' : 'after_hours');
  return {
    working, reason,
    window_start: win ? win.start.toISOString() : null,
    window_end: win ? win.end.toISOString() : null,
    next_start: next ? next.toISOString() : null,
  };
}

module.exports = { workHours, dayWindow, offReason, nyDate };
