// MCP server for ChatGPT (or any MCP client): read Ritzoini's operational state,
// and do what the operator does — session status and lock flags, Zoho note
// reposts, pay stubs and paid-session lists (utils/mcpOperator.js).
// Tool list and request formats: docs/MCP_API.md.
//
// Every call of a write tool, failed ones included, is logged to activity_log
// as mcp@api (see audit below).
//
// Transport: MCP "Streamable HTTP", stateless. Every request is a JSON-RPC
// POST answered with plain JSON (no SSE stream, no session id).
//
// Auth: a shared secret, MCP_SECRET (set on Render, 32+ chars). The connector
// URL is https://<backend>/mcp/<MCP_SECRET>; a Bearer header with the secret
// works too. Change the env var to cut off every client at once.
//
// Scope — OPERATIONAL DATA ONLY, by decision: schedules, statuses, lock /
// billing / payment state, eCW state, peers and supervision. No clinical
// text ever leaves through here: no SOAP notes, no OO raw_notes / AI fields /
// summaries, no transcripts, no peer notes. Add new tools with that in mind.
//
// eCW data is only as fresh as the eCW extension's last pull — every tool that
// shows eCW state reports when that was.

const express = require('express');
const router = express.Router();
const MailComposer = require('nodemailer/lib/mail-composer');
const supabase = require('../db/supabase');
const S = require('../utils/pay2/service');
const ECW = require('../utils/pay2/ecw');
const { importBatch } = require('../utils/pay2/importer');
const { operatorTools, importResult, MCP_USER } = require('../utils/mcpOperator');
const { extensionLogin } = require('../utils/ecwHeartbeat');
const { fetchSupervisionSchedule, fetchSupervisionSessions } = require('../utils/airtable');
const { safeEqual, rateLimiter, requireHttps, noStore } = require('../utils/privateAccess');
const { logActivity } = require('../utils/activityLog');

const SERVER = { name: 'ritzoini', version: '1.2.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ── auth ───────────────────────────────────────────────────────────────────
function authorized(req) {
  const secret = process.env.MCP_SECRET;
  if (!secret || secret.length < 32) return false;
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const given = req.params.secret || bearer;
  return !!given && safeEqual(given, secret);
}

// ── small helpers ──────────────────────────────────────────────────────────
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const isoDate = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
const dollars = c => (c == null ? null : Math.round(c) / 100);
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dow = iso => new Date(`${iso}T12:00:00Z`).getUTCDay();
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9: ]+/g, ' ').replace(/\s+/g, ' ').trim();

// Ledger + eCW view are heavy (every session, every encounter). Cache briefly
// so a burst of tool calls in one ChatGPT turn computes them once.
let cache = null;
async function data() {
  if (cache && Date.now() - cache.at < 30000) return cache.v;
  const [ledger, ecw] = await Promise.all([S.buildLedger(), ECW.sessionView()]);
  const ecwByRitz = new Map();
  for (const e of ecw.sessions) if (e.ritzoini?.id) ecwByRitz.set(e.ritzoini.id, e);
  const v = { ledger, ecw, ecwByRitz };
  cache = { at: Date.now(), v };
  return v;
}

function freshness(ecw) {
  const last = ecw.imports?.[0];
  if (!last) return { last_ecw_pull: null, note: 'No eCW data has been pulled yet.' };
  const hrs = Math.round((Date.now() - Date.parse(last.uploaded_at)) / 36e5 * 10) / 10;
  return {
    last_ecw_pull: last.uploaded_at,
    hours_ago: hrs,
    pull_covered: last.date_from && last.date_to ? `${last.date_from} to ${last.date_to}` : null,
    note: hrs > 12
      ? `eCW data is ${hrs} hours old. Anything the office did in eCW since then isn't reflected — run the eCW extension pull for the latest.`
      : 'eCW data is from the latest extension pull.',
  };
}

const ECW_STATUS = {
  unpaid: 'locked + billed in eCW, not on any pay report yet', maybe_paid: 'maybe paid under another entry',
  unmatched: 'in eCW but no matching Ritzoini session', to_lock: 'needs locking in eCW',
  not_checked_in: 'in eCW but not checked in by the office', not_billed: 'locked in eCW, not billed yet',
  not_locked: 'not locked in eCW', paid: 'paid', cancelled: 'cancelled', history: 'before Apr 2026 (not tracked)',
};

// One session, merged Ritzoini + eCW, operational fields only.
function sessionOut(r, e, { withLog = false } = {}) {
  const out = {
    ritzoini_session_id: r?.id || null,
    date: r?.date || e?.date,
    time: r?.time || e?.time,
    group: r?.group_name || r?.group || e?.group,
    internal_name: r?.group || null,
    billing_name: r?.billing_name || null,
    ritzoini: r ? {
      session_status: r.session_status,
      note_sent_to_zoho: !!r.zoho_posted,
      note_sent_at: r.zoho_posted_at,
      ready_to_lock: !!r.ready_to_lock,
      ready_to_lock_at: r.ready_to_lock_at,
      locked: !!r.locked,
      locked_at: r.locked_at,
      payment_status: r.status,
      paid: !!r.paid,
      payday: r.payday,
      amount: dollars(r.amount_cents),
      days_waiting: r.days_waiting,
    } : null,
    ecw: e ? {
      status: e.status,
      meaning: ECW_STATUS[e.status] || e.status,
      ecw_group: e.group,
      encounters: e.encounters,
      attended: e.attended,
      locked_encounters: e.locked,
      billed_encounters: e.billed,
      still_to_lock: e.to_lock,
      waiting_check_in: e.pending_checkin,
      ecw_locked_at: e.ecw_locked_at,
      ecw_billed_at: e.ecw_billed_at,
      office_flagged_ready: !!e.office_flagged,
      locked_in_ecw_but_not_marked_in_ritzoini: !!e.lock_not_marked,
      marked_locked_in_ritzoini_but_not_in_ecw: !!e.lock_marked_not_done,
      double_billed: e.double_billed || 0,
      entered_twice: e.entered_twice || 0,
    } : null,
  };
  if (withLog && e?.log) {
    const L = e.log;
    out.timeline = {
      session_start: L.session_start, note_sent: L.note_sent, office_checked_in_ecw: L.in_ecw,
      office_flagged_ready: L.flagged, locked_in_ecw: L.ecw_locked, marked_locked_in_ritzoini: L.marked_locked,
      billed: L.billed, paid_on: L.paid_on,
    };
  }
  return out;
}

function lockVerdict(s) {
  const r = s.ritzoini, e = s.ecw;
  if (!r && e) return 'This eCW session has no matching Ritzoini session.';
  if (r?.session_status === 'cancelled') return 'Cancelled in Ritzoini — nothing to lock.';
  if (e && e.still_to_lock === 0 && e.locked_encounters > 0) {
    return `Locked in eCW (${e.locked_encounters} of ${e.encounters} encounters, at ${e.ecw_locked_at || 'unknown time'}).`
      + (e.billed_encounters ? ` Billed ${e.billed_encounters}.` : ' Not billed yet — that part is on the office.');
  }
  if (e && e.waiting_check_in > 0) return `${e.waiting_check_in} encounter(s) not checked in by the office yet, so it can't be locked.`;
  if (e && e.still_to_lock > 0) return `${e.still_to_lock} encounter(s) still need locking in eCW.`;
  if (!r?.note_sent_to_zoho) return 'The note has not been sent yet.';
  if (!e) return 'Not in the eCW data pulled so far — the office may not have entered it, or it was entered after the last pull.';
  return 'Status unclear — check eCW directly.';
}

function matches(s, q) {
  if (!q) return true;
  const n = norm(q);
  return [s.group, s.internal_name, s.billing_name, s.ecw?.ecw_group].some(x => norm(x).includes(n));
}

function mergedSessions({ ledger, ecw, ecwByRitz }) {
  const out = ledger.rows.map(r => sessionOut(r, ecwByRitz.get(r.id)));
  for (const e of ecw.sessions) if (!e.ritzoini?.id) out.push(sessionOut(null, e));
  return out;
}

// ── peer supervision: this week ───────────────────────────────────────────
const cohortOf = v => { if (typeof v === 'string' && v.startsWith('[')) { try { v = JSON.parse(v); } catch { /* as is */ } } return (Array.isArray(v) ? v[0] : v) || null; };
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

async function peerSupervision() {
  const sup = process.env.AIRTABLE_SUPERVISOR_RECORD_ID;
  if (!sup) throw new Error('AIRTABLE_SUPERVISOR_RECORD_ID is not set');
  const [schedule, sessions, periods] = await Promise.all([
    fetchSupervisionSchedule(sup),
    fetchSupervisionSessions(sup, { limit: 100 }),
    supabase.from('ps_caseload_periods').select('peer_airtable_id').eq('supervisor_airtable_id', sup).is('left_on', null),
  ]);
  const ids = (periods.data || []).map(p => p.peer_airtable_id);
  const { data: peers } = ids.length ? await supabase.from('ps_peers').select('peer_name, status, cohort, last_supervision').in('airtable_id', ids) : { data: [] };

  const today = todayET();
  const weekStart = addDays(today, -dow(today));
  const weekEnd = addDays(weekStart, 6);

  const thisWeek = schedule.filter(s => s.active && !s.manual && DOW.includes(s.day)).map(s => {
    const cohort = cohortOf(s.cohort);
    const date = addDays(weekStart, DOW.indexOf(s.day));
    const mine = sessions.filter(x => cohortOf(x.cohort) === cohort && x.date);
    const logged = mine.find(x => x.date.slice(0, 10) >= weekStart && x.date.slice(0, 10) <= weekEnd);
    let meets, basis;
    if (logged) { meets = !/cancel/i.test(logged.status || ''); basis = `Airtable session on ${logged.date} (${logged.status || 'no status'})`; }
    else if (!/other/i.test(s.frequency || '')) { meets = true; basis = 'weekly slot'; }
    else {
      const last = mine.filter(x => !/cancel/i.test(x.status || '')).map(x => x.date.slice(0, 10)).sort().pop();
      meets = last ? Math.round((Date.parse(date) - Date.parse(last)) / 864e5 / 7) % 2 === 0 : null;
      basis = last ? `every other week; last met ${last}` : 'every other week; no past session to anchor on';
    }
    return {
      cohort, meets_this_week: meets, date, day: s.day, start: s.start, end: s.end, frequency: s.frequency, basis, zoom: s.zoom,
      peers: (peers || []).filter(p => cohortOf(p.cohort) === cohort && !['Deactivated', 'No Longer Working'].includes(p.status))
        .map(p => ({ name: p.peer_name, status: p.status, last_supervision: p.last_supervision }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  return {
    today, week: `${weekStart} to ${weekEnd}`,
    this_week: thisWeek,
    recent_sessions: sessions.slice(0, 12).map(x => ({ date: x.date, day: x.day, start: x.start, cohort: cohortOf(x.cohort), slot: x.slot_name, status: x.status, peers_attended: x.attended })),
    caseload: (peers || []).map(p => ({ name: p.peer_name, status: p.status, cohort: cohortOf(p.cohort), last_supervision: p.last_supervision }))
      .sort((a, b) => String(a.cohort).localeCompare(String(b.cohort)) || a.name.localeCompare(b.name)),
  };
}

// ── tools ──────────────────────────────────────────────────────────────────
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const dateRange = {
  date_from: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
  date_to: { type: 'string', description: 'YYYY-MM-DD, inclusive' },
};

const TOOLS = [
  {
    name: 'ritzoini_overview',
    title: 'Ritzoini overview',
    description: "Start here. Today's snapshot of the Ritzoini group-therapy practice: what's owed, the next payday and what's missing for it, sessions waiting on locking (in Ritzoini and in eCW), payment lines needing review, and how fresh the eCW data is.",
    annotations: READ,
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const d = await data();
      const sum = await S.summary();
      const review = await S.reviewQueue();
      const rows = d.ledger.rows;
      const count = st => rows.filter(r => r.status === st);
      const sumC = a => dollars(a.reduce((t, r) => t + (r.amount_cents || 0), 0));
      const nextSlot = (sum.slots || []).find(s => s.future) || null;
      const t = d.ecw.totals || {};
      return {
        today: todayET(),
        ecw_data: freshness(d.ecw),
        payments: {
          owed_to_you: { sessions: count('owed').length, amount: sumC(count('owed')) },
          needs_locking: { sessions: count('needs_action').length },
          no_note_not_locked: { sessions: count('not_run').length },
          within_grace_week: { sessions: count('pending').length },
          next_payday: nextSlot && { pay_date: nextSlot.pay_date, period: `${nextSlot.period_start} to ${nextSlot.period_end}`, still_missing: nextSlot.missing },
          payment_lines_needing_review: review.length,
        },
        ecw: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { sessions: v.count, amount: dollars(v.cents), meaning: ECW_STATUS[k] || k }])),
        ritzoini_ready_to_lock_not_locked: rows.filter(r => r.ready_to_lock && !r.locked && r.session_status !== 'cancelled').length,
      };
    },
  },
  {
    name: 'search_sessions',
    title: 'Search sessions',
    description: 'Find group sessions by group name (any of its names: display, internal, billing or eCW name) and/or date range. Returns each session with its Ritzoini status (note sent, ready to lock, locked, payment) and eCW status (checked in, locked, billed). No note text.',
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Part of a group name, e.g. "Sensory Gym" or "DR 8:15"' },
        ...dateRange,
        payment_status: { type: 'string', enum: ['owed', 'needs_action', 'not_run', 'pending', 'paid', 'upcoming', 'cancelled', 'duplicate', 'history'] },
        ecw_status: { type: 'string', enum: Object.keys(ECW_STATUS) },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' },
      },
    },
    async run(a) {
      const d = await data();
      const from = isoDate(a.date_from), to = isoDate(a.date_to);
      let list = mergedSessions(d).filter(s => matches(s, a.group)
        && (!from || s.date >= from) && (!to || s.date <= to)
        && (!a.payment_status || s.ritzoini?.payment_status === a.payment_status)
        && (!a.ecw_status || s.ecw?.status === a.ecw_status));
      list.sort((x, y) => String(y.date).localeCompare(String(x.date)) || String(x.time).localeCompare(String(y.time)));
      const total = list.length;
      list = list.slice(0, Math.min(a.limit || 50, 200));
      return { ecw_data: freshness(d.ecw), total, shown: list.length, sessions: list };
    },
  },
  {
    name: 'check_session_lock',
    title: 'Check if a session is locked',
    description: "Use when the office says a session isn't locked (or asks about one). Give the group and the date; returns the latest Ritzoini and eCW state, a plain-English verdict, the full timeline (note sent → office checked in → flagged → locked → billed → paid) and how fresh the eCW data is.",
    annotations: READ,
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Part of the group name' },
        date: { type: 'string', description: 'Session date YYYY-MM-DD' },
      },
      required: ['date'],
    },
    async run(a) {
      cache = null; // always the latest for this one
      const date = isoDate(a.date);
      if (!date) throw new Error('date must be YYYY-MM-DD');
      const d = await data();
      const rows = d.ledger.rows.filter(r => r.date === date);
      const found = rows.map(r => sessionOut(r, d.ecwByRitz.get(r.id), { withLog: true }))
        .concat(d.ecw.sessions.filter(e => !e.ritzoini?.id && e.date === date).map(e => sessionOut(null, e, { withLog: true })))
        .filter(s => matches(s, a.group));
      return {
        ecw_data: freshness(d.ecw),
        matches: found.length,
        sessions: found.map(s => ({ verdict: lockVerdict(s), ...s })),
        hint: found.length ? undefined : `No session on ${date}${a.group ? ` matching "${a.group}"` : ''}. Try without the group, or search_sessions.`,
      };
    },
  },
  {
    name: 'lock_queue',
    title: 'What needs locking',
    description: 'Everything stuck in the locking pipeline, with session ids. Sessions marked Ready to Lock in Ritzoini but not locked, and cancelled ones still marked Ready to Lock (fix with update_session): both at any age, and together they are the list the eCW extension tries to lock. Also, over the last days_back days (default 60), sessions eCW shows still need locking or check-in and mismatches between Ritzoini and eCW lock state. ecw_data.extension_login says whether the extension is signed in to eCW and when it last reported; if it is late or signed out, nothing is being locked.',
    annotations: READ,
    inputSchema: { type: 'object', properties: { days_back: { type: 'integer', minimum: 1, maximum: 400 } } },
    async run(a) {
      cache = null;
      const d = await data();
      const since = addDays(todayET(), -(a.days_back || 60));
      const merged = mergedSessions(d);
      const didNotHappen = s => ['cancelled', 'skipped', 'group_ended'].includes(s.ritzoini?.session_status);
      const flagged = s => s.ritzoini?.ready_to_lock && !s.ritzoini.locked;
      const all = merged.filter(s => s.ritzoini?.session_status !== 'cancelled' && String(s.date) >= since);
      const pick = (f, from = all) => from.filter(f).sort((x, y) => String(x.date).localeCompare(String(y.date)))
        .map(s => ({ session_id: s.ritzoini_session_id, session_status: s.ritzoini?.session_status || null, date: s.date, time: s.time, group: s.group, billing_name: s.billing_name, verdict: lockVerdict(s) }));
      return {
        ecw_data: { ...freshness(d.ecw), extension_login: await extensionLogin() },
        ready_to_lock_in_ritzoini_not_locked: pick(s => flagged(s) && !didNotHappen(s), merged),
        cancelled_but_still_ready_to_lock: pick(s => flagged(s) && didNotHappen(s), merged),
        ecw_needs_locking: pick(s => s.ecw?.status === 'to_lock'),
        ecw_not_checked_in_by_office: pick(s => s.ecw?.status === 'not_checked_in'),
        locked_in_ecw_not_marked_in_ritzoini: pick(s => s.ecw?.locked_in_ecw_but_not_marked_in_ritzoini),
        marked_in_ritzoini_not_locked_in_ecw: pick(s => s.ecw?.marked_locked_in_ritzoini_but_not_in_ecw),
        note_sent_not_locked: pick(s => s.ritzoini?.payment_status === 'needs_action'),
      };
    },
  },
  {
    name: 'payments_status',
    title: 'Paydays and payments',
    description: "Paydays newest first: pay date, period, whether the stub and the session list have arrived, gross vs list total, and any mismatch note. Plus the payment lines waiting for a manual match.",
    annotations: READ,
    inputSchema: { type: 'object', properties: { paydays: { type: 'integer', minimum: 1, maximum: 60, description: 'How many paydays (default 8)' } } },
    async run(a) {
      const sum = await S.summary();
      const review = await S.reviewQueue();
      return {
        today: sum.today,
        paydays: (sum.slots || []).slice(0, a.paydays || 8).map(s => ({
          pay_date: s.pay_date, upcoming: !!s.future, period: `${s.period_start} to ${s.period_end}`,
          has_stub: s.has_stub, has_list: s.has_list, still_missing: s.missing,
          gross: dollars(s.gross_cents), list_total: dollars(s.card?.list_cents), sessions_on_list: s.card?.sessions ?? null,
          status: s.card?.status || null, unmatched_lines: s.card?.unmatched ?? null, note: s.card?.notes || null,
        })),
        lines_needing_review: review.map(r => ({ line: r.raw_line || r.line, session_date: r.session_date, amount: dollars(r.amount_cents), pay_date: r.pay_date, candidates: (r.candidates || []).length })),
      };
    },
  },
  {
    name: 'list_groups',
    title: 'List groups',
    description: 'The therapy groups: names (display, internal, billing), day, time, status, supervisor and instructor. Active groups only unless include_inactive.',
    annotations: READ,
    inputSchema: { type: 'object', properties: { include_inactive: { type: 'boolean', description: 'Default false' } } },
    async run(a) {
      let q = supabase.from('groups').select('id, group_name, internal_name, billing_name, day_of_week, start_time, end_time, ecw_time, status, start_date, end_date, supervisor:profiles!supervisor_id(first_name, last_name), instructor:instructors!instructor_id(first_name, last_name)').order('day_of_week_int').order('start_time');
      const { data: g, error } = await q;
      if (error) throw new Error(error.message);
      const name = p => (p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : null);
      const rows = (g || []).filter(x => a.include_inactive || x.status === 'active');
      return { count: rows.length, groups: rows.map(x => ({
        id: x.id, group: x.group_name, internal_name: x.internal_name, billing_name: x.billing_name,
        day: x.day_of_week, time: x.start_time, end_time: x.end_time, ecw_time: x.ecw_time, status: x.status,
        start_date: x.start_date, end_date: x.end_date, supervisor: name(x.supervisor), instructor: name(x.instructor),
      })) };
    },
  },
  {
    name: 'peer_supervision',
    title: 'Peer group supervision',
    description: "Peers side, live from Airtable: which cohort has group supervision this week (date, time, Zoom, expected peers), recent supervision sessions with attendance, and the current peer caseload with status, cohort and last supervision date.",
    annotations: { ...READ, openWorldHint: true },
    inputSchema: { type: 'object', properties: {} },
    run: () => peerSupervision(),
  },
  {
    name: 'oo_appointments',
    title: 'One-on-one appointments',
    description: 'Individual (OO) client appointments in a date range with their pipeline progress: has notes, transcript attached, pushed to InSync, note pushed, note sent. Operational only — no note or transcript text.',
    annotations: READ,
    inputSchema: { type: 'object', properties: { ...dateRange } },
    async run(a) {
      const today = todayET();
      const from = isoDate(a.date_from) || addDays(today, -7), to = isoDate(a.date_to) || addDays(today, 7);
      const { data: rows, error } = await supabase.from('oo_appointments')
        .select('id, date, time, duration, status, raw_notes, transcript_attached_at, insync_visit_id, insync_encounter_id, note_sent_at, note_done_at, called_at, client:oo_clients(first_name, last_name, status, program)')
        .gte('date', from).lte('date', to).order('date').order('time');
      if (error) throw new Error(error.message);
      return { range: `${from} to ${to}`, count: (rows || []).length, appointments: (rows || []).map(r => ({
        id: r.id, date: r.date, time: r.time, duration: r.duration, status: r.status,
        client: r.client ? `${r.client.first_name || ''} ${r.client.last_name || ''}`.trim() : null,
        client_program: r.client?.program || null,
        has_notes: !!(r.raw_notes && String(r.raw_notes).trim()),
        transcript_attached: !!r.transcript_attached_at,
        pushed_to_insync: !!r.insync_visit_id,
        insync_encounter: !!r.insync_encounter_id,
        note_done_at: r.note_done_at, note_sent_at: r.note_sent_at, called_at: r.called_at,
      })) };
    },
  },
  {
    name: 'import_pay_email',
    title: 'File a pay stub or session list from an email',
    description: "Files a payroll email into Ritzoini Payments: the office's session list (\"list of sessions you're being paid for\") and/or the pay stub. Pass the email's subject, sent date and body text exactly as received; attach PDF/XLSX/EML attachments as base64 if you have their bytes. Ritzoini works out the payday itself. Lock reminders and missing-note emails are ignored automatically. If a list comes back 'needs_date', call again with pay_date set to the payday it belongs to. Re-sending the same list is harmless — duplicates are skipped.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string' },
        sent_date: { type: 'string', description: 'When the email was sent, YYYY-MM-DD' },
        from: { type: 'string' },
        body: { type: 'string', description: 'The email body as plain text, unedited' },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: { filename: { type: 'string' }, content_base64: { type: 'string' } },
            required: ['filename', 'content_base64'],
          },
        },
        pay_date: { type: 'string', description: 'Only if Ritzoini asked for it: the payday YYYY-MM-DD this list belongs to' },
      },
    },
    async run(a) {
      if (!String(a.body || '').trim() && !(a.attachments || []).length) throw new Error('nothing to file: give the email body and/or attachments');
      const sent = isoDate(a.sent_date);
      const eml = await new Promise((resolve, reject) => new MailComposer({
        from: a.from || 'office@unknown', to: 'ritzoini@import', subject: a.subject || '',
        date: sent ? new Date(`${sent}T12:00:00Z`) : new Date(),
        text: a.body || '',
        attachments: (a.attachments || []).map(x => ({ filename: x.filename, content: Buffer.from(x.content_base64, 'base64') })),
      }).compile().build((err, buf) => (err ? reject(err) : resolve(buf))));
      const name = `${(a.subject || 'email').replace(/[^\w .-]+/g, '').slice(0, 60) || 'email'}.eml`;
      const r = await importBatch([{ originalname: name, buffer: eml, mimetype: 'message/rfc822' }], { pay_date: isoDate(a.pay_date) });
      return importResult(r);
    },
    write: { area: 'payments', action: 'import', describe: (a, out) => ({
      summary: `Filed email "${a.subject || 'no subject'}"`,
      details: { results: out?.results.map(x => ({ kind: x.kind, outcome: x.outcome, pay_date: x.pay_date })), skipped: out?.skipped } }) },
  },
  ...operatorTools({ data }),
];

// One activity-log entry per write call, whether it worked or not. Also printed,
// so a write still leaves a trace if the log table can't be reached.
async function audit(tool, args, out, err) {
  let entry;
  try { entry = tool.write.describe(args, out); } catch (e) { entry = { summary: tool.name, details: { describe_error: e.message } }; }
  const summary = `API: ${entry.summary}${err ? ` (failed: ${err.message})` : ''}`;
  console.log(`[mcp write] ${tool.name} ${err ? 'FAILED' : 'ok'} — ${summary}`);
  await logActivity({ user: MCP_USER, area: tool.write.area, action: tool.write.action, summary,
    details: { tool: tool.name, ok: !err, ...entry.details, ...(err ? { error: err.message } : {}) } });
}

const INSTRUCTIONS = `Ritzoini is the user's group-therapy practice platform. Groups meet weekly; each session gets a note, then the office checks it in to eCW (the EHR), it gets locked, billed, and finally paid on a biweekly payday (each payday has a pay stub and a list of sessions).
Start with ritzoini_overview. For "is session X locked?" use check_session_lock — it always reads the latest data and says how fresh the eCW pull is; quote that freshness when answering the office.
To file a whole payroll email as received, use import_pay_email; for a stub or a list on its own, use upload_pay_stub or upload_paid_sessions. Read what matched with payment_match_results.
update_session and repost_zoho_note change live records in Ritzoini and Zoho. Act on one session at a time, by the session id from search_sessions or lock_queue, and only as the user asked. Every write is logged.
This connector exposes operational data only — it has no clinical note or transcript text, by design.`;

// ── JSON-RPC ───────────────────────────────────────────────────────────────
async function handle(msg) {
  const { id, method, params } = msg || {};
  const reply = result => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid Request');
  const isNote = id === undefined || id === null;

  if (method === 'initialize') {
    const asked = params?.protocolVersion;
    return reply({
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER,
      instructions: INSTRUCTIONS,
    });
  }
  if (method.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({ tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === params?.name);
    if (!tool) return fail(-32602, `Unknown tool: ${params?.name}`);
    const args = params?.arguments || {};
    try {
      let out;
      try { out = await tool.run(args); }
      catch (err) { if (tool.write) await audit(tool, args, null, err); throw err; }
      finally { if (tool.write) cache = null; }
      if (tool.write) await audit(tool, args, out);
      return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out });
    } catch (err) {
      console.error(`[mcp] ${tool.name}:`, err.message);
      return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
    }
  }
  if (isNote) return null;
  return fail(-32601, `Method not found: ${method}`);
}

router.use(requireHttps, noStore, rateLimiter({ name: 'mcp', windowMs: 60000, max: 120 }));

async function endpoint(req, res) {
  if (!process.env.MCP_SECRET || process.env.MCP_SECRET.length < 32) return res.status(503).json({ error: 'MCP_SECRET is not set (32+ characters) on the server' });
  if (!authorized(req)) return res.status(401).json({ error: 'unauthorized' });
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').json({ error: 'POST JSON-RPC only (stateless server, no SSE stream)' });
  const body = req.body;
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handle))).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const out = await handle(body);
  return out ? res.json(out) : res.status(202).end();
}

router.all('/', endpoint);
router.all('/:secret', endpoint);

module.exports = router;
module.exports._test = { handle, TOOLS };
