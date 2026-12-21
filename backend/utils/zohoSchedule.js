/**
 * Session times from Zoho and eCW, as the last step of the Zoho sync.
 *
 * Who decides a session's time:
 *   - Upcoming sessions (scheduled, today or later): Zoho. The time on that
 *     date's own Zoho occurrence wins; the Zoho group's start time is the
 *     fallback when the date has none.
 *   - Past sessions (before today, or already completed): eCW, when exactly one
 *     eCW visit for the group was held that day. Two visits → review.
 *   - The group's own time follows the time most of its upcoming Zoho dates have.
 *
 * Never changed: locked or paid sessions (a locked, unpaid one that disagrees
 * with eCW is listed for review), cancelled / skipped / ended sessions, and an
 * upcoming session whose time was changed by hand — one that matches neither
 * the group's time nor what Zoho said for it on the last run. Those are listed.
 *
 * Name, instructor, day, date, shortening and Zoho "Completed" differences are
 * listed for review only; nothing here changes them.
 *
 * PREVIEW BY DEFAULT: nothing is written unless app_settings.zoho_schedule_sync
 * is 'apply'. Either way the plan goes into the sync report on the Roster page.
 */
const supabase = require('../db/supabase');

const MODE_KEY = 'zoho_schedule_sync';          // app_settings: 'apply' | anything else = preview
const SNAPSHOT_KEY = 'zoho_schedule_snapshot';  // app_config: what Zoho said last run, per group and date
const LIST_CAP = 300;

const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hm = v => (v ? String(v).slice(0, 5) : null);
const addMinutes = (t, mins) => {
  const [h, m] = t.split(':').map(Number);
  const total = h * 60 + m + mins;
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

// Zoho's per-date Start_Time comes as "5:45 PM", "17:45", "17:45:00" or a full
// datetime with offset. Returns "HH:MM", or null when it can't be read.
function parseZohoTime(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const iso = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(s);
  if (iso) return `${iso[1]}:${iso[2]}`;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?$/.exec(s);
  if (!m) return null;
  let h = +m[1];
  const min = +m[2];
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    const pm = m[3].toLowerCase() === 'pm';
    if (pm && h < 12) h += 12;
    if (!pm && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// The most common value; ties go to the earliest date's value (list is date-ordered).
function mostCommon(list) {
  const n = new Map();
  for (const v of list) n.set(v, (n.get(v) || 0) + 1);
  let best = null;
  for (const v of list) if (best === null || n.get(v) > n.get(best)) best = v;
  return best;
}

/**
 * Pure: work out what should change. No I/O.
 * @param {object} p
 * @param {Array}  p.groups      Ritzoini groups linked to Zoho
 * @param {Array}  p.sessions    their sessions
 * @param {object} p.zoho        zoho group id → zoho_groups row
 * @param {object} p.occ         zoho group id → { date: { time, raw, cancelled } } (this run)
 * @param {object} p.prev        zoho group id → { group: "HH:MM", dates: { date: "HH:MM" } } (last run)
 * @param {Array}  p.visits      eCW visits: { date, name, ecw_group_id, time } (held ones only)
 * @param {object} p.instructorByZoho  zoho instructor id → ritzoini instructor id
 * @param {string} p.today       "YYYY-MM-DD", Eastern
 */
function planSchedule({ groups, sessions, zoho, occ, prev = {}, visits, instructorByZoho = {}, today }) {
  const groupChanges = [], sessionChanges = [], review = [];
  const byGroup = new Map();
  for (const s of sessions) { if (!byGroup.has(s.group_id)) byGroup.set(s.group_id, []); byGroup.get(s.group_id).push(s); }
  const visitsByDate = new Map();
  for (const v of visits) { if (!visitsByDate.has(v.date)) visitsByDate.set(v.date, []); visitsByDate.get(v.date).push(v); }

  for (const g of groups) {
    const z = zoho[g.zoho_session_id];
    if (!z) continue;
    const label = g.group_name || g.name;
    const flag = (date, reason) => review.push({ group_id: g.id, group: label, date: date || null, reason });
    const dates = occ[g.zoho_session_id] || {};
    const was = prev[g.zoho_session_id] || null;
    const zGroupTime = hm(z.start_time);
    const gTime = hm(g.start_time || g.session_time);
    const dur = parseInt(g.default_duration, 10) || 45;
    const mine = (byGroup.get(g.id) || []).slice().sort((a, b) => String(a.session_date).localeCompare(String(b.session_date)));

    // Review-only differences.
    if (z.session_name && norm(z.session_name) !== norm(g.group_name || g.name))
      flag(null, `Name differs: Ritzoini "${label}", Zoho "${z.session_name}"`);
    const zInst = z.instructor_id && instructorByZoho[z.instructor_id];
    if (zInst && g.instructor_id && zInst !== g.instructor_id)
      flag(null, `Instructor differs: Zoho has ${z.instructor_name || 'another instructor'}`);
    if (String(z.status || '').toLowerCase() === 'completed' && g.status === 'active'
        && mine.some(s => s.status === 'scheduled' && s.session_date >= today))
      flag(null, 'Completed in Zoho, but has upcoming sessions in Ritzoini');
    for (const [date, o] of Object.entries(dates)) if (o.raw && !o.time) flag(date, `Zoho time "${o.raw}" couldn't be read`);

    // Desired time per upcoming date, and the group's own time.
    const upcomingZoho = Object.keys(dates).filter(d => d >= today && !dates[d].cancelled).sort();
    const unreadable = d => !!(dates[d] && dates[d].raw && !dates[d].time);
    const zohoTimeFor = d => (unreadable(d) ? null : (dates[d] && dates[d].time) || zGroupTime);
    const wantGroup = mostCommon(upcomingZoho.map(zohoTimeFor).filter(Boolean)) || zGroupTime;
    if (g.status === 'active' && wantGroup && wantGroup !== gTime)
      groupChanges.push({ group_id: g.id, group: label, old: gTime, new: wantGroup, duration: dur });

    for (const s of mine) {
      const date = String(s.session_date || s.scheduled_date || '').slice(0, 10);
      const cur = hm(s.ecw_time || s.start_time);
      if (!date || !cur || ['cancelled', 'skipped', 'group_ended'].includes(s.status)) continue;
      const upcoming = s.status === 'scheduled' && date >= today;

      if (upcoming) {
        if (dates[date] && dates[date].cancelled) continue;           // the cancellation step owns this
        if (!dates[date] && Object.keys(dates).length) {
          flag(date, 'Ritzoini has a session this date, Zoho doesn\'t');
          continue;
        }
        const want = zohoTimeFor(date);
        if (!want || want === cur) continue;
        if (s.locked || s.paid) { flag(date, `Locked or paid at ${cur}, Zoho says ${want}`); continue; }
        // Changed by hand? Then it matches neither the group's time nor what Zoho said last run.
        const known = [gTime, was && was.dates && was.dates[date], was && was.group].filter(Boolean);
        if (!known.includes(cur)) { flag(date, `Set to ${cur} by hand, Zoho says ${want}; left as is`); continue; }
        sessionChanges.push({ session_id: s.id, group_id: g.id, group: label, date, old: cur, new: want, why: 'Zoho', duration: parseInt(s.duration, 10) || dur });
        continue;
      }

      // Past: eCW decides, if exactly one visit for this group was held that day.
      const names = new Set([g.group_name, g.name, g.billing_name, z.session_name].map(norm).filter(Boolean));
      const held = (visitsByDate.get(date) || []).filter(v => names.has(norm(v.name)));
      const times = [...new Set(held.map(v => v.time))];
      if (held.length > 1) {
        if (!times.includes(cur)) flag(date, `eCW has ${held.length} visits that day (${times.join(', ')}); Ritzoini has ${cur}`);
        continue;
      }
      if (held.length !== 1 || held[0].time === cur) continue;
      if (s.paid) continue;                                            // paid is done; don't keep listing it
      if (s.locked) { flag(date, `Locked at ${cur}, eCW visit is at ${held[0].time}`); continue; }
      sessionChanges.push({ session_id: s.id, group_id: g.id, group: label, date, old: cur, new: held[0].time, why: 'eCW', duration: parseInt(s.duration, 10) || dur });
    }
  }
  return { groupChanges, sessionChanges, review };
}

// ── I/O ─────────────────────────────────────────────────────────────────────
async function readMode() {
  const { data } = await supabase.from('app_settings').select('value').eq('key', MODE_KEY).maybeSingle();
  return String(data?.value || '').replace(/"/g, '').toLowerCase() === 'apply' ? 'apply' : 'preview';
}

async function readJson(key) {
  const { data } = await supabase.from('app_config').select('value').eq('key', key).maybeSingle();
  try { return data?.value ? JSON.parse(data.value) : null; } catch { return null; }
}

async function all(table, cols, f = q => q) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await f(supabase.from(table).select(cols)).range(i, i + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

// eCW visits that were held: one per (date, eCW group), from encounters that
// are still in eCW and weren't cancelled.
function heldVisits(encounters) {
  const by = new Map();
  for (const e of encounters) {
    if (e.absent_import_id || String(e.visit_status || '').toUpperCase() === 'CANC' || !e.start_time) continue;
    const k = `${e.visit_date}|${e.ecw_group_id}`;
    if (!by.has(k)) by.set(k, { date: String(e.visit_date).slice(0, 10), name: e.group_name, ecw_group_id: e.ecw_group_id, time: hm(e.start_time) });
  }
  return [...by.values()];
}

/**
 * Runs in the sync after cancellations and extensions.
 * @param {object} opts
 * @param {Array}  opts.occurrences  Zoho Session_Occurrences rows (Session, Session_Date, Start_Time, Status, ECW)
 * @param {string} opts.today        "YYYY-MM-DD", Eastern
 */
async function syncSessionTimes({ occurrences, today, logActivity = null }) {
  const mode = await readMode();
  const occ = {};
  for (const r of occurrences || []) {
    const gid = r.Session && r.Session.id, date = r.Session_Date && String(r.Session_Date).slice(0, 10);
    if (!gid || !date) continue;
    const cancelled = [r.Status, r.ECW].some(v => String(v || '').toLowerCase() === 'cancelled');
    const time = parseZohoTime(r.Start_Time);
    const slot = (occ[gid] ||= {});
    const old = slot[date];
    // Two occurrences on one date: keep a non-cancelled one; differing times can't be decided.
    if (old && !old.cancelled && !cancelled && old.time !== time) { slot[date] = { ...old, time: null, raw: `${old.raw} / ${r.Start_Time}` }; continue; }
    if (old && !old.cancelled && cancelled) continue;
    slot[date] = { time, raw: r.Start_Time == null ? null : String(r.Start_Time), cancelled };
  }

  const [groups, zrows, zinst, prev] = await Promise.all([
    all('groups', 'id, name, group_name, billing_name, status, start_time, session_time, default_duration, instructor_id, zoho_session_id',
        q => q.not('zoho_session_id', 'is', null).order('id')),
    all('zoho_groups', 'id, session_name, status, start_time, instructor_id, instructor_name', q => q.order('id')),
    all('zoho_instructors', 'id, ritzoini_instructor_id', q => q.order('id')),
    readJson(SNAPSHOT_KEY),
  ]);
  const ids = groups.map(g => g.id);
  const sessions = [];
  for (let i = 0; i < ids.length; i += 100)
    sessions.push(...await all('sessions', 'id, group_id, session_date, scheduled_date, start_time, ecw_time, duration, status, locked, paid',
      q => q.in('group_id', ids.slice(i, i + 100)).order('id')));
  const from = sessions.map(s => s.session_date).filter(Boolean).sort()[0] || today;
  const encounters = await all('ecw_encounters', 'encounter_id, ecw_group_id, visit_date, start_time, group_name, visit_status, absent_import_id',
    q => q.gte('visit_date', from).order('encounter_id'));

  const zoho = Object.fromEntries(zrows.map(z => [z.id, z]));
  const instructorByZoho = Object.fromEntries(zinst.filter(i => i.ritzoini_instructor_id).map(i => [i.id, i.ritzoini_instructor_id]));
  const plan = planSchedule({ groups, sessions, zoho, occ, prev: prev || {}, visits: heldVisits(encounters), instructorByZoho, today });

  const errors = [];
  if (mode === 'apply') {
    for (const c of plan.groupChanges) {
      const { error } = await supabase.from('groups').update({
        start_time: c.new, session_time: c.new, ecw_time: c.new,
        end_time: addMinutes(c.new, c.duration), ecw_end_time: addMinutes(c.new, c.duration),
      }).eq('id', c.group_id);
      if (error) errors.push(`${c.group}: ${error.message}`);
    }
    for (const c of plan.sessionChanges) {
      const end = addMinutes(c.new, c.duration);
      // Re-checked in the update itself, so a session locked meanwhile is left alone.
      const { error } = await supabase.from('sessions').update({
        start_time: c.new, scheduled_time: c.new, ecw_time: c.new, end_time: end, ecw_end_time: end,
      }).eq('id', c.session_id).eq('locked', false).eq('paid', false).not('status', 'in', '(cancelled,skipped,group_ended)');
      if (error) errors.push(`${c.group} ${c.date}: ${error.message}`);
    }
    if (logActivity && (plan.groupChanges.length || plan.sessionChanges.length)) {
      await logActivity({ area: 'zoho', action: 'session_times',
        summary: `Zoho sync changed ${plan.sessionChanges.length} session time(s) and ${plan.groupChanges.length} group time(s)`,
        details: { groups: plan.groupChanges, sessions: plan.sessionChanges.map(({ session_id, group, date, old, new: n, why }) => ({ session_id, group, date, old, new: n, why })) } });
    }
  }

  // Remember what Zoho said, so next run can tell a hand-made change from Zoho's.
  const snapshot = {};
  for (const z of zrows) {
    const d = {};
    for (const [date, o] of Object.entries(occ[z.id] || {})) if (o.time) d[date] = o.time;
    snapshot[z.id] = { group: hm(z.start_time), dates: d };
  }
  const { error: snapErr } = await supabase.from('app_config').upsert({ key: SNAPSHOT_KEY, value: JSON.stringify(snapshot) }, { onConflict: 'key' });
  if (snapErr) errors.push(`saving snapshot: ${snapErr.message}`);

  const strip = ({ session_id, group_id, duration, ...rest }) => rest;
  return {
    mode,
    groupChanges: plan.groupChanges.map(strip),
    sessionChanges: plan.sessionChanges.slice(0, LIST_CAP).map(strip),
    sessionChangeCount: plan.sessionChanges.length,
    review: plan.review.slice(0, LIST_CAP).map(({ group_id, ...rest }) => rest),
    reviewCount: plan.review.length,
    occurrencesRead: (occurrences || []).length,
    errors,
  };
}

module.exports = { syncSessionTimes, planSchedule, parseZohoTime, heldVisits, MODE_KEY };
