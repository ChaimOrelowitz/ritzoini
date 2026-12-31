// Read-only views behind the Peers pages, mounted at /api/ps/overview. They name clients, so
// every route needs co-sign access. Nothing here signs, reopens or edits a note; the only
// thing written is a "peer told me it's stuck" line, kept in activity_log so its date stands.
//
// GET  /counts           notes waiting for me, for the menu
// GET  /peers            each current peer's clients (last 90 days) and notes to review
// GET  /notes?peer=&days=  one peer's notes      GET /clients/:pid   one client's notes
// GET  /search?q=&status=  any note, by client, peer or words in it
// GET  /numbers          the weekly scorecard    GET|POST /stuck, POST /stuck/:id/done

const express = require('express');
const supabase = require('../db/supabase');
const { requireAuth, requireCoSign } = require('../middleware/auth');
const { getReport, knownInsyncNames } = require('../utils/peerNoteTimeliness');
const { psNoteView } = require('./peerSupervision');
const { nyDate } = require('../utils/workHours');
const { addDays, mondayOf } = require('../utils/businessDays');
const O = require('../utils/psOverview');

const router = express.Router();
router.use(requireAuth, requireCoSign);

const SUPERVISOR = () => process.env.AIRTABLE_SUPERVISOR_RECORD_ID;
const CLIENT_DAYS = 90;
const NUMBER_WEEKS = 6;
const PAGE = 1000;

const wrap = fn => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
};
const bad = m => Object.assign(new Error(m), { status: 400 });

// Every row of a query, past PostgREST's 1000-row page. `make` builds it fresh each time.
async function all(make) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await make().order('id').range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}
async function periods() {
  const { data, error } = await supabase.from('ps_caseload_periods')
    .select('peer_airtable_id, peer_name, entered_on, left_on').eq('supervisor_airtable_id', SUPERVISOR());
  if (error) throw new Error(error.message);
  return data || [];
}
// visit_date is text ('MM/DD/YYYY'), so a range is asked for day by day.
const daysBack = (from, to) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(O.usOf(d)); return out; };

// Latest version of each encounter, newest session first.
const latest = rows => O.byEncounter(rows).map(v => v[v.length - 1])
  .sort((a, b) => (O.isoOf(b.visit_date) || '').localeCompare(O.isoOf(a.visit_date) || ''));

router.get('/counts', wrap(async () => {
  const { count, error } = await supabase.from('ps_notes').select('id', { count: 'exact', head: true })
    .eq('status', 'pending').eq('ai_verdict', 'flagged');
  if (error) throw new Error(error.message);
  return { for_me: count || 0 };
}));

router.get('/peers', wrap(async () => {
  const today = nyDate(new Date()), since = addDays(today, -CLIENT_DAYS);
  const [stints, rows] = await Promise.all([periods(), all(() => supabase.from('ps_notes')
    .select('id, eid, version, pid, peer_name, patient_name, visit_date, status, age:note_data->>age, dx:note_data->>diagnosis')
    .in('visit_date', daysBack(since, today)))]);
  return { since, ...O.peerClients(rows, stints, knownInsyncNames()) };
}));

router.get('/notes', wrap(async req => {
  const id = String(req.query.peer || '');
  if (!id) throw bad('peer is required');
  const days = Math.min(730, Math.max(1, parseInt(req.query.days, 10) || CLIENT_DAYS));
  const today = nyDate(new Date()), since = addDays(today, -days);
  const match = O.peerMatcher(await periods(), knownInsyncNames());
  // Author names first, so only this peer's notes are read in full.
  const window = [];
  for (let to = today; to >= since; to = addDays(to, -120)) {
    const from = addDays(to, -119) < since ? since : addDays(to, -119);
    window.push(...await all(() => supabase.from('ps_notes').select('id, peer_name').in('visit_date', daysBack(from, to))));
  }
  const ids = window.filter(n => match(n.peer_name) === id).map(n => n.id);
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) rows.push(...await all(() => supabase.from('ps_notes').select('*').in('id', ids.slice(i, i + 100))));
  return { since, notes: latest(rows).map(psNoteView) };
}));

router.get('/clients/:pid', wrap(async req => {
  const rows = await all(() => supabase.from('ps_notes').select('*').eq('pid', req.params.pid));
  const match = O.peerMatcher(await periods(), knownInsyncNames());
  return { notes: latest(rows).map(r => ({ ...psNoteView(r), peerId: match(r.peer_name) })),
    dx: O.diagnoses(latest(rows).find(r => r.note_data?.diagnosis)?.note_data.diagnosis),
    age: latest(rows).find(r => r.note_data?.age != null)?.note_data.age ?? null };
}));

router.get('/search', wrap(async req => {
  const q = String(req.query.q || '').replace(/[,()%*"\\]/g, ' ').replace(/\s+/g, ' ').trim();
  const status = String(req.query.status || '').split(',').filter(s => ['pending', 'reopened', 'signed', 'superseded'].includes(s));
  const LIMIT = 300;
  let query = supabase.from('ps_notes').select('*');
  if (status.length) query = query.in('status', status);
  if (q) query = query.or(`patient_name.ilike.%${q}%,peer_name.ilike.%${q}%,note_data->>fullNoteText.ilike.%${q}%`);
  const { data, error } = await query.order('ingested_at', { ascending: false }).limit(LIMIT);
  if (error) throw new Error(error.message);
  return { notes: latest(data || []).map(psNoteView), more: (data || []).length === LIMIT };
}));

// A stored version never changes, so its signature is read once per process.
const signatures = new Map();
async function readSignatures(rows) {
  const need = rows.filter(r => !signatures.has(r.id)).map(r => r.id);
  for (let i = 0; i < need.length; i += 100) {
    const got = await all(() => supabase.from('ps_notes').select('id, text:note_data->>fullNoteText').in('id', need.slice(i, i + 100)));
    for (const r of got) signatures.set(r.id, O.signedDates(r.text));
  }
  return signatures;
}

router.get('/numbers', wrap(async req => {
  if (!SUPERVISOR()) throw bad('No supervisor configured');
  const today = nyDate(new Date()), since = addDays(mondayOf(today), -7 * (NUMBER_WEEKS - 1));
  let report = null, insync_error = null;
  try { report = await getReport(SUPERVISOR(), { fresh: req.query.fresh === '1' }); } catch (err) { insync_error = err.message; }
  const cols = 'id, eid, version, pid, peer_name, patient_name, visit_date, start_time, status, reopen_reason, actioned_at';
  const [stints, recent, pending] = await Promise.all([periods(),
    all(() => supabase.from('ps_notes').select(cols).in('visit_date', daysBack(since, today))),
    all(() => supabase.from('ps_notes').select(cols).eq('status', 'pending'))]);
  const rows = [...new Map([...recent, ...pending].map(r => [r.id, r])).values()];
  return { insync_error, ...O.numbers({ rows, periods: stints, insyncNames: knownInsyncNames(), signed: await readSignatures(rows),
    missing: report?.sessions || null, missingSince: report?.since, today, weeks: NUMBER_WEEKS }) };
}));

// ── "It's stuck" ─────────────────────────────────────────────────
// One activity_log line when a peer says so, another when it is sorted out.

router.get('/stuck', wrap(async () => {
  const { data, error } = await supabase.from('activity_log').select('*').eq('area', 'stuck').order('at', { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  const done = new Map((data || []).filter(e => e.action === 'done').map(e => [String(e.details?.id), e.at]));
  return (data || []).filter(e => e.action === 'reported')
    .map(e => ({ id: e.id, at: e.at, ...e.details, done_at: done.get(String(e.id)) || null }));
}));

async function log(user, action, summary, details) {
  const { error } = await supabase.from('activity_log').insert({ user_id: user.id, user_email: user.email, area: 'stuck', action, summary, details });
  if (error) throw new Error(error.message);
  return { ok: true };
}
const text = (v, n) => String(v || '').trim().slice(0, n);

router.post('/stuck', wrap(async req => {
  const peer = text(req.body?.peer, 120), client = text(req.body?.client, 120), said = text(req.body?.said, 500);
  if (!peer || !said) throw bad('Pick a peer and write what they told you.');
  return log(req.user, 'reported', `${peer} said notes are stuck`, { peer, client, said });
}));
router.post('/stuck/:id/done', wrap(async req => log(req.user, 'done', 'Stuck notes sorted out', { id: req.params.id })));

module.exports = router;
