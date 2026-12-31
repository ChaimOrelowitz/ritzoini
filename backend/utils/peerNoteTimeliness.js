// Which of my peers' scheduled sessions still have no note, and how late they are.
//
// Reads the peers' InSync calendars with the SUPERVISOR's own login (the one in
// PS Settings), read-only. Nothing is written to InSync and nothing about a
// session is stored here: the report is built live and cached in memory.
//
// What the calendar says about a session (checked against ps_notes, Dec 2026):
//   no EncounterId                 → nobody started a note
//   EncounterStatus 2, not closed  → started but never submitted, OR sent back by
//                                    the supervisor (ps_notes says which)
//   EncounterStatus 3 / 5, closed  → submitted / co-signed: the note is in
// Only the DAY view carries those fields. The week view returns EncounterId 0 for
// every row, so using it would report every session as missing its note.
//
// Some peers write notes as separate encounters instead of from the appointment.
// The appointment then stays "Pending" forever although the note is in, so every
// session without an encounter is also looked up in ps_notes (matchLooseNotes).
//
// A calendar that can't be seen returns no rows at all, exactly like a peer with
// nothing scheduled. So every peer must be tied to a visible calendar, and every
// day's answer must name that calendar, or the peer is reported as NOT CHECKED.

const supabase = require('../db/supabase');
const { login, post } = require('./insync');
const { mdy, parseClosedBy, getProviderDirectory } = require('./insyncPortal');
const { matchName, normalizeName } = require('./portalMatch');
const { easternToUtc } = require('./easternTime');
const { nyDate } = require('./workHours');
const { isBusinessDay } = require('./publicHolidays');
const { dueDate, daysLate } = require('./businessDays');

const LOOKBACK_DAYS = 30;
const CACHE_MS = 10 * 60 * 1000;
const LINKS_KEY = 'ps_calendar_links';   // { peer_airtable_id: ScheduleSetupID }, confirmed by a person
const HOUR = 3600 * 1000;

const NOT_HELD = new Set([4, 7, 9, -2]);  // cancelled, no show, blocked time, rescheduled

function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Hours from `start` to `end`, counting business days only: Monday–Friday,
// no federal holidays (New York days). Friday 5 PM → Monday 5 PM is 24. The Jewish
// calendar does not apply: this is the agency's 72-hour rule, not office hours.
function businessHours(start, end) {
  let ms = 0;
  for (let day = nyDate(start); day <= nyDate(end); day = addDays(day, 1)) {
    if (!isBusinessDay(day)) continue;
    const from = Math.max(start.getTime(), easternToUtc(day, '00:00').getTime());
    const to = Math.min(end.getTime(), easternToUtc(addDays(day, 1), '00:00').getTime());
    if (to > from) ms += to - from;
  }
  return ms / HOUR;
}

function bucketOf(hours) {
  if (hours >= 72) return '72';
  if (hours >= 48) return '48';
  if (hours >= 24) return '24';
  return 'recent';
}

// One calendar row → null (note is in, or no session was held) or 'not_started' | 'open'.
function missingState(row) {
  if (NOT_HELD.has(Number(row.VisitStatusID))) return null;
  if (!row.PatientId && !String(row.AppText || '').trim()) return null;   // a block, not a client
  if (!(Number(row.EncounterId) > 0)) return 'not_started';
  const status = Number(row.EncounterStatus);
  if (parseClosedBy(row.EncounterClosedByName) || status === 3 || status === 5) return null;
  return 'open';
}

// '12/09/2026 09:00 AM' → 540
function minuteOfDay(text) {
  const m = String(text || '').match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP])M/i);
  return m ? (Number(m[1]) % 12 + (/p/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2]) : null;
}

// Pair sessions that have no encounter with notes written outside the calendar:
// same peer, client and day. Each note covers ONE session, best time first, so a
// client seen twice with one note still shows one missing. Within 15 minutes is the
// same session; any other time is only a possible match, for a person to judge.
// Returns Map(visit_id → { note, sameTime }).
function matchLooseNotes(sessions, notes) {
  const pairs = [];
  for (const s of sessions) for (const n of notes) {
    if (n.peer !== s.peer_key || n.date !== s.date || !n.pid || n.pid !== s.patient_id) continue;
    const gap = n.start === null ? Infinity : Math.abs(n.start - s.start_minutes);
    pairs.push({ s, n, gap });
  }
  pairs.sort((a, b) => a.gap - b.gap);
  const out = new Map(), used = new Set();
  for (const { s, n, gap } of pairs) {
    if (out.has(s.visit_id) || used.has(n.eid)) continue;
    out.set(s.visit_id, { note: n, sameTime: gap <= 15 });
    used.add(n.eid);
  }
  return out;
}

// Tie each caseload peer to a visible calendar. Only an identical name links by
// itself; anything looser waits for a person, because two different peers can be
// one letter apart (Ahron / Aharon Horowitz are both real InSync providers).
function linkCalendars(peers, calendars, links = {}, providers = []) {
  return peers.map(p => {
    const base = { peer_airtable_id: p.peer_airtable_id, peer_name: String(p.peer_name || '').trim(), entered_on: p.entered_on };
    const saved = links[p.peer_airtable_id];
    const savedCal = saved && calendars.find(c => c.id === String(saved));
    if (savedCal) return { ...base, state: 'linked', calendar: savedCal };

    const { exact } = matchName(p.peer_name, calendars);
    if (!saved && exact.length === 1) return { ...base, state: 'linked', calendar: exact[0] };

    const exactProviders = matchName(p.peer_name, providers.filter(x => x.active)).exact;
    // Similar = near spelling, or same surname and first name plus a middle name.
    const mine = normalizeName(p.peer_name);
    const similar = saved ? [] : calendars.filter(c => {
      const n = normalizeName(c.name);
      return n === mine || n.startsWith(mine + ' ') || mine.startsWith(n + ' ') || matchName(p.peer_name, [c]).near.length > 0;
    });
    return {
      ...base,
      state: similar.length ? 'confirm' : 'not_visible',
      suggestions: similar,
      // InSync has someone spelled exactly like this whose calendar isn't among mine.
      other_provider: similar.length && exactProviders.length ? exactProviders[0].name : null,
      insync_name: exactProviders[0]?.name || null,
      lost_access: !!saved,
    };
  });
}

// ── InSync reads ─────────────────────────────────────────────────

async function loadDay(ctx, iso, calendarIds, view = '1') {
  const day = mdy(iso);
  const res = await post('/Scheduler/LoadCalendarView', {
    ...ctx.template,
    iViewType: view, visitDate: day, fromDate: day, toDate: view === '2' ? mdy(addDays(iso, 6)) : day,
    ResourceId: '0', providerID: '-1', selectedPatient: '0', selectedVisitStatus: '',
    selectedSchedulers: calendarIds.join(','),
  }, ctx.cookie);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`InSync did not return the calendar for ${day} (${res.status})`); }
  body = body?.result || body;
  if (!Array.isArray(body?.Item1) || !Array.isArray(body?.Item3)) throw new Error(`InSync returned an unreadable calendar for ${day}`);
  return body;
}

async function openSession() {
  const [{ data: rows, error }, { data: tmpl, error: te }] = await Promise.all([
    supabase.from('app_settings').select('key, value').in('key', ['insync_username', 'insync_password']),
    supabase.from('portal_capture_templates').select('params').eq('step', 'calendar').maybeSingle(),
  ]);
  if (error || te) throw new Error((error || te).message);
  if (!tmpl?.params) throw new Error('The InSync calendar request template is missing');
  const S = Object.fromEntries((rows || []).map(r => [r.key, r.value]));
  const username = S.insync_username || process.env.INSYNC_USERNAME;
  const password = S.insync_password || process.env.INSYNC_PASSWORD;
  if (!username || !password) throw new Error('No InSync login saved — add it in Co-Sign Review → Settings');
  return { cookie: await login(username, password), template: tmpl.params };
}

// Every calendar this login may open. Only the week view returns the list.
async function visibleCalendars(ctx) {
  const today = nyDate(new Date());
  const sunday = addDays(today, -new Date(today + 'T12:00:00Z').getUTCDay());
  const body = await loadDay(ctx, sunday, [], '2');
  const list = (body.Item6 || []).map(r => ({
    id: String(r.ScheduleSetupID ?? ''),
    provider_id: String(r.ResourceId ?? ''),
    name: String(r.FullName || r.ProviderName || '').replace(/\s*\(P\)\s*$/, '').trim(),
  })).filter(c => c.id && c.name);
  if (!list.length) throw new Error('InSync returned no calendars for your login');
  return list;
}

async function getLinks() {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', LINKS_KEY).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.value) return {};
  return typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
}

// Newest version of every co-sign note these peers wrote for these days.
async function coSignNotes(calendarNames, days) {
  const latest = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('ps_notes')
      .select('id, eid, pid, peer_name, visit_date, start_time, status, version, actioned_at')
      .in('visit_date', days.map(mdy)).order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const n of data) if (!latest.has(n.eid) || latest.get(n.eid).version < n.version) latest.set(n.eid, n);
    if (data.length < 1000) break;
  }
  const wanted = new Set(calendarNames.map(normalizeName));
  return [...latest.values()].map(n => {
    const [m, d, y] = n.visit_date.split('/');
    return { eid: String(n.eid), pid: String(n.pid || ''), peer: normalizeName(n.peer_name), date: `${y}-${m}-${d}`,
      start: minuteOfDay(n.start_time), status: n.status, actioned_at: n.actioned_at };
  }).filter(n => wanted.has(n.peer));
}

// ── The report ───────────────────────────────────────────────────

async function buildReport(supervisorId, now = new Date()) {
  const { data: peers, error } = await supabase.from('ps_caseload_periods')
    .select('peer_airtable_id, peer_name, entered_on')
    .eq('supervisor_airtable_id', supervisorId).is('left_on', null);
  if (error) throw new Error(error.message);

  const ctx = await openSession();
  const [calendars, links, providers] = await Promise.all([visibleCalendars(ctx), getLinks(), getProviderDirectory(ctx.cookie)]);
  const linked = linkCalendars(peers || [], calendars, links, providers);
  const byCalendar = new Map(linked.filter(p => p.state === 'linked').map(p => [p.calendar.id, p]));
  const ids = [...byCalendar.keys()];

  const today = nyDate(now);
  const days = Array.from({ length: LOOKBACK_DAYS + 1 }, (_, i) => addDays(today, -i));
  const unread = new Map();   // calendar id → days InSync didn't answer for
  const missing = [];
  const onCalendar = new Set();   // encounters already tied to an appointment

  const readDay = async iso => {
    const body = await loadDay(ctx, iso, ids).catch(() => loadDay(ctx, iso, ids));   // one retry
    const shown = new Set(body.Item1.map(r => String(r.ScheduleSetupID)));
    for (const id of ids) if (!shown.has(id)) unread.set(id, [...(unread.get(id) || []), iso]);
    for (const row of body.Item3) {
      if (Number(row.EncounterId) > 0) onCalendar.add(String(row.EncounterId));
      const peer = byCalendar.get(String(row.ScheduleSetupID));
      if (!peer || iso < peer.entered_on) continue;     // before they were mine
      const state = missingState(row);
      if (!state) continue;
      const start = Number(row.StartTime?.TotalMinutes) || 0;
      const length = Number(row.EndTime?.TotalMinutes) - start;
      const ended = easternToUtc(iso, '00:00', start + (length > 0 ? length : 0));
      if (ended > now) continue;
      const text = String(row.AppText || '');
      missing.push({
        visit_id: String(row.VisitID), eid: Number(row.EncounterId) > 0 ? String(row.EncounterId) : null,
        peer_airtable_id: peer.peer_airtable_id, peer_name: peer.peer_name,
        peer_key: normalizeName(peer.calendar.name), patient_id: String(row.PatientId || ''),
        client: String(row.PatientName || text.split('(')[0]).trim(),
        type: (text.match(/\([^,]*,\s*(.*)\)\s*$/) || [])[1] || '',
        date: iso, start_minutes: start, state,
        hours: Math.floor(businessHours(ended, now)),
        due: dueDate(iso), late: today > dueDate(iso), days_late: daysLate(dueDate(iso), today),
      });
    }
  };
  if (ids.length) {
    for (let i = 0; i < days.length; i += 5) await Promise.all(days.slice(i, i + 5).map(readDay));
  }

  const notes = ids.length ? await coSignNotes([...byCalendar.values()].map(p => p.calendar.name), days) : [];
  const byEid = new Map(notes.map(n => [n.eid, n]));
  const loose = matchLooseNotes(missing.filter(m => !m.eid), notes.filter(n => !onCalendar.has(n.eid)));

  const sessions = [];
  for (const { peer_key, patient_id, ...m } of missing) {
    const match = loose.get(m.visit_id);
    if (match && !match.sameTime) {
      sessions.push({ ...m, state: 'other_time', note_start_minutes: match.note.start, bucket: null });
      continue;
    }
    // An open encounter the supervisor sent back was submitted once already.
    const note = match?.note || byEid.get(m.eid);
    if (note?.status === 'reopened') sessions.push({ ...m, state: 'sent_back', sent_back_at: note.actioned_at, bucket: null });
    else if (!match) sessions.push({ ...m, bucket: bucketOf(m.hours) });
  }
  sessions.sort((a, b) => b.hours - a.hours || a.peer_name.localeCompare(b.peer_name));

  const taken = new Set(ids);
  return {
    checked_at: now.toISOString(), since: days[days.length - 1],
    sessions,
    peers: linked.map(p => {
      const gaps = p.calendar ? unread.get(p.calendar.id) || [] : [];
      return gaps.length ? { ...p, state: 'unread', unread_days: gaps.sort() } : p;
    }).sort((a, b) => a.peer_name.localeCompare(b.peer_name)),
    unlinked_calendars: calendars.filter(c => !taken.has(c.id)).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

let cache = null;     // { at, supervisorId, promise }
let lastPeers = [];   // from the last report that worked: whose calendar is whose
function getReport(supervisorId, { fresh = false } = {}) {
  if (!fresh && cache && cache.supervisorId === supervisorId && Date.now() - cache.at < CACHE_MS) return cache.promise;
  const entry = { at: Date.now(), supervisorId, promise: buildReport(supervisorId) };
  cache = entry;
  entry.promise.then(r => { lastPeers = r.peers; }, () => {});
  entry.promise.catch(() => { if (cache === entry) cache = null; });   // never cache a failure
  return entry.promise;
}

// { peer_airtable_id: name in InSync }, as far as the last report knew. Never opens InSync.
const knownInsyncNames = () => Object.fromEntries(
  lastPeers.filter(p => p.calendar).map(p => [p.peer_airtable_id, p.calendar.name]));

// A person says "this calendar is this peer's" (calendarId null undoes it).
async function saveLink(peerId, calendarId) {
  const links = await getLinks();
  if (calendarId) {
    const other = Object.entries(links).find(([p, c]) => p !== peerId && String(c) === String(calendarId));
    if (other) throw new Error('That calendar is already linked to another peer');
    links[peerId] = String(calendarId);
  } else delete links[peerId];
  const { error } = await supabase.from('app_settings')
    .upsert({ key: LINKS_KEY, value: JSON.stringify(links) }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  cache = null;
}

module.exports = { getReport, knownInsyncNames, saveLink, businessHours, bucketOf, missingState, linkCalendars, matchLooseNotes };
