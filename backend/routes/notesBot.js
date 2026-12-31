// Notes bot API — lets one outside app (an AI bot) work the Co-Sign queue:
// pull peer notes from InSync, run the AI review, read the results, and sign or
// reopen. Full doc: docs/NOTES_BOT_API.md. OpenAPI: GET /openapi.json.
//
// THIS API CARRIES PHI and acts under the supervisor's InSync login and PIN.
// It is separate from the ChatGPT connector (routes/mcp.js), which by decision
// never exposes notes.
//
// Auth: NOTES_BOT_API_KEY (32+ chars, set on Render) as a Bearer token — header
// only, never in a URL. Unset = the whole API is off. Changing it cuts the bot
// off at once. NOTES_BOT_READ_ONLY=on keeps pull/review/read but refuses
// sign and reopen.
//
// Deliberate differences from the Co-Sign page:
//   • notes are addressed by ps_notes.id, which is per VERSION — a note revised
//     since the bot read it has a new id, so the old one can't be signed
//   • encounter/co-sign ids always come from our own row, never from the caller
//   • a note is signed only after its AI review, and a flagged one only with an
//     override_reason
//   • notes are signed one at a time, so one rejection doesn't mark the rest
//   • the bot's decisions are NOT recorded as human_review: the AI reviewer
//     learns the supervisor's standard, and must not learn from another AI

const express = require('express');
const crypto = require('crypto');
const supabase = require('../db/supabase');
const { buildPsEngine } = require('../utils/psEngine');
const { ingestQueue, awaitingCount } = require('../utils/psIngest');
const { runReviewBatch, isBatchRunning } = require('../utils/psBatch');
const { sendReopenNotification } = require('../utils/reopenNotify');
const { composeSuggestedReopenMessage } = require('./peerSupervision');
const { getReport } = require('../utils/peerNoteTimeliness');
const { logActivity, plural } = require('../utils/activityLog');
const { safeEqual, rateLimiter, requireHttps, noStore } = require('../utils/privateAccess');
const openapi = require('../docs/notesBotOpenapi');

const router = express.Router();
const BOT = { id: null, email: 'notes-bot@api' };
const MAX_ACTIONS = 20;   // notes per sign/reopen call — keeps a call under a minute or so
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// ── access ───────────────────────────────────────────────────────────────────

function requireBotKey(req, res, next) {
  const key = process.env.NOTES_BOT_API_KEY;
  if (!key || key.length < 32) return res.status(503).json({ error: 'The notes bot API is switched off (NOTES_BOT_API_KEY is not set)' });
  const header = String(req.headers.authorization || '');
  if (!/^Bearer /i.test(header) || !safeEqual(header.slice(7).trim(), key)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
const readOnly = () => String(process.env.NOTES_BOT_READ_ONLY || '').toLowerCase() === 'on';
function requireWrites(req, res, next) {
  if (readOnly()) return res.status(403).json({ error: 'The notes bot is read-only right now: signing and reopening are switched off' });
  next();
}

router.use(requireHttps, noStore, rateLimiter({ name: 'notes-bot', windowMs: 60000, max: 120 }));
router.get('/openapi.json', (req, res) => res.json(openapi));   // no data in it; bot builders import it by URL
router.use(requireBotKey);

const bad = msg => Object.assign(new Error(msg), { status: 400 });
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (!err.status) console.error('[notes-bot]', err.message);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
  }
};

// ── background jobs ──────────────────────────────────────────────────────────
// Pulls and reviews take minutes. In memory: one web instance, and a restart
// loses only the job record — whatever it had saved to ps_notes stays saved.

const jobs = new Map();
const activeJob = () => [...jobs.values()].find(j => j.status === 'running');

function startJob(type, work) {
  const busy = activeJob();
  if (busy) throw Object.assign(new Error(`A ${busy.type} job is already running: ${busy.id}`), { status: 409 });
  for (const [id, j] of jobs) if (Date.now() - j.started > 24 * 3600e3) jobs.delete(id);
  const job = { id: crypto.randomUUID(), type, status: 'running', started: Date.now(), message: 'Starting...', percent: 0, result: null, error: null };
  jobs.set(job.id, job);
  const report = (message, percent) => { job.message = message; if (percent != null) job.percent = percent; };
  work(report)
    .then(result => Object.assign(job, { status: 'done', result, percent: 100, message: 'Done' }))
    .catch(err => {
      console.error(`[notes-bot] ${type}:`, err.message);
      Object.assign(job, { status: 'failed', error: err.message, message: 'Failed' });
    })
    .finally(() => { job.finished = Date.now(); });
  return job;
}
const jobView = j => ({
  job_id: j.id, type: j.type, status: j.status, message: j.message, percent: j.percent,
  result: j.result, error: j.error,
  started_at: new Date(j.started).toISOString(),
  finished_at: j.finished ? new Date(j.finished).toISOString() : null,
});

// Sign/reopen calls run strictly one after another, so a retried or overlapping
// request sees the first one's result instead of acting on the same note twice.
let tail = Promise.resolve();
function serially(fn) {
  const run = tail.then(fn);
  tail = run.catch(() => {});
  return run;
}

// ── note shapes ──────────────────────────────────────────────────────────────

function summary(row) {
  const f = row.ai_flags || {};
  const review = f.review || null;
  return {
    id: row.id, encounter_id: row.eid, version: row.version, status: row.status,
    review_status: review?.decision === 'AI_REVIEW_ERROR' ? 'error' : (row.ai_verdict || 'waiting'),
    patient: row.patient_name, peer: row.peer_name,
    visit_date: row.visit_date, start_time: row.start_time, end_time: row.end_time, total_time: row.total_time,
    ai_decision: review?.decision || null,
    ai_summary: review?.review_summary || null,
    issue_count: Array.isArray(review?.issues) ? review.issues.length : 0,
    automatic_flags: [...(f.machine || []), ...(f.clone && f.clone.decision !== 'dismissed' ? [f.clone.reason] : [])],
  };
}
function full(row) {
  const f = row.ai_flags || {}, nd = row.note_data || {}, r = f.review;
  return {
    ...summary(row),
    note_text: nd.structuredText || nd.fullNoteText || '',
    encounter_type: nd.encounterType || null, diagnosis: nd.diagnosis || null, treatment_plan: nd.treatmentPlan || null,
    review: r ? {
      decision: r.decision, confidence: r.confidence ?? null, summary: r.review_summary || null,
      issues: r.issues || [], message_to_supervisor: r.supervisor_message || null, error: r.error || null,
    } : null,
    possible_duplicate: f.clone ? { reason: f.clone.reason, percent: f.clone.pct ?? null,
      other_encounter_id: f.clone.partnerEid || null, human_decision: f.clone.decision || null } : null,
    suggested_reopen_reason: suggestedReason(row) || null,
    reopen_reason: row.reopen_reason || null,
    actioned_at: row.actioned_at,
  };
}
const suggestedReason = row => {
  const f = row.ai_flags || {};
  return composeSuggestedReopenMessage(f.machine || [], f.review || null, f.clone?.decision === 'confirmed' ? f.clone : null);
};

// ── reading ──────────────────────────────────────────────────────────────────

router.get('/status', wrap(async (req, res) => {
  const count = async verdict => {
    const { count: n, error } = await supabase.from('ps_notes').select('id', { count: 'exact', head: true })
      .eq('status', 'pending').eq('ai_verdict', verdict);
    if (error) throw error;
    return n || 0;
  };
  const [waiting, flagged, clean] = await Promise.all([awaitingCount(), count('flagged'), count('clean')]);
  const job = activeJob();
  res.json({ pending: { waiting, flagged, clean }, running_job: job ? jobView(job) : null,
             review_batch_running: isBatchRunning(), can_sign_and_reopen: !readOnly() });
}));

// GET /notes?status=pending&review=waiting|flagged|clean&limit=50&offset=0 — no note text.
router.get('/notes', wrap(async (req, res) => {
  const status = String(req.query.status || 'pending');
  if (!['pending', 'reopened', 'signed'].includes(status)) throw bad('status must be pending, reopened or signed');
  const review = req.query.review ? String(req.query.review) : null;
  if (review && !['waiting', 'flagged', 'clean'].includes(review)) throw bad('review must be waiting, flagged or clean');
  const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  let q = supabase.from('ps_notes')
    .select('id, eid, version, status, ai_verdict, patient_name, peer_name, visit_date, start_time, end_time, total_time, ai_flags', { count: 'exact' })
    .eq('status', status);
  if (review === 'waiting') q = q.is('ai_verdict', null);
  else if (review) q = q.eq('ai_verdict', review);
  const { data, error, count } = await q.order('ingested_at', { ascending: false }).order('id').range(offset, offset + limit - 1);
  if (error) throw error;
  res.json({ total: count, offset, notes: (data || []).map(summary) });
}));

async function rowById(id) {
  const { data, error } = await supabase.from('ps_notes').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

// GET /notes/:id — the note's full text and its whole AI review.
router.get('/notes/:id', wrap(async (req, res) => {
  const row = UUID.test(req.params.id) ? await rowById(req.params.id) : null;
  if (!row) return res.status(404).json({ error: 'Note not found' });
  res.json(full(row));
}));

// GET /late-sessions?peer=name — sessions held with no note yet, from the peers' InSync
// calendars (last 30 days). The same report as Numbers in the app; read-only, 10-minute cache.
const clock = m => `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, '0')} ${m % 1440 >= 720 ? 'PM' : 'AM'}`;
const NOTE_STATE = { not_started: 'no note started', open: 'started, not submitted', sent_back: 'sent back, waiting on the peer', other_time: 'a note exists at a different time that day' };
const NOT_CHECKED = { confirm: 'name is spelled differently in InSync; the supervisor has to confirm it', not_visible: 'InSync does not show this calendar to the supervisor', unread: 'some days did not load' };
router.get('/late-sessions', wrap(async (req, res) => {
  const supervisor = process.env.AIRTABLE_SUPERVISOR_RECORD_ID;
  if (!supervisor) throw Object.assign(new Error('No supervisor configured'), { status: 503 });
  const want = String(req.query.peer || '').trim().toLowerCase();
  const mine = r => !want || String(r.peer_name || '').toLowerCase().includes(want);
  const report = await getReport(supervisor);
  const view = s => ({ peer: s.peer_name, client: s.client, session_date: s.date, start_time: clock(s.start_minutes), session_type: s.type,
    note: NOTE_STATE[s.state] || s.state, encounter_id: s.eid, due: s.due, days_late: s.days_late });
  const rows = report.sessions.filter(mine), missing = rows.filter(s => ['not_started', 'open'].includes(s.state));
  const oldest = (a, b) => a.date.localeCompare(b.date) || a.start_minutes - b.start_minutes;
  const not_checked = report.peers.filter(p => p.state !== 'linked' && mine(p))
    .map(p => ({ peer: p.peer_name, why: NOT_CHECKED[p.state] || p.state, ...(p.unread_days ? { days: p.unread_days } : {}) }));
  const late = missing.filter(s => s.late).sort(oldest).map(view);
  res.json({
    checked_at: report.checked_at, since: report.since,
    rule: 'A note is due by the end of the 3rd business day after the session. Saturdays, Sundays and federal holidays do not count.',
    peers_matched: report.peers.filter(mine).length, late_count: late.length, late,
    not_due_yet: missing.filter(s => !s.late).sort(oldest).map(view),
    other: rows.filter(s => !missing.includes(s)).sort(oldest).map(view),
    complete: not_checked.length === 0, not_checked,
  });
}));

// ── pull and review (jobs) ───────────────────────────────────────────────────

router.post('/pull', wrap(async (req, res) => {
  const { from, to } = req.body || {};
  for (const v of [from, to]) if (v != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw bad('from and to must be YYYY-MM-DD');
  const range = { from: from || undefined, to: to || undefined };
  const job = startJob('pull', async report => {
    try {
      const s = await ingestQueue(await buildPsEngine(), { range, onProgress: report });
      const result = { in_queue: s.pulled, new: s.new, revised: s.revised, unchanged: s.skipped,
                       could_not_load: s.cantLoad, waiting_for_review: await awaitingCount() };
      await logActivity({ user: BOT, area: 'cosign', action: 'pull',
        summary: `Bot pulled notes from InSync — ${plural(s.pulled || 0, 'note')} in the queue (${s.new || 0} new, ${s.revised || 0} revised)`,
        details: { stats: s, range } });
      return result;
    } catch (err) {
      await logActivity({ user: BOT, area: 'cosign', action: 'pull', summary: `Bot pull failed: ${err.message}`, details: { error: err.message } });
      throw err;
    }
  });
  res.status(202).json(jobView(job));
}));

function noteIds(body, max) {
  const ids = body?.note_ids;
  if (!Array.isArray(ids) || !ids.length) throw bad('note_ids must be a non-empty list');
  if (ids.length > max) throw bad(`At most ${max} notes per call`);
  if (!ids.every(i => typeof i === 'string' && UUID.test(i))) throw bad('note_ids must be the "id" values from GET /notes');
  return [...new Set(ids.map(i => i.toLowerCase()))];
}

// POST /review { count } or { note_ids } — only notes still waiting are reviewed;
// naming a note whose review failed (review_status "error") tries it again.
router.post('/review', wrap(async (req, res) => {
  const ids = req.body?.note_ids ? noteIds(req.body, 50) : null;
  const size = ids ? ids.length : Math.min(50, Math.max(1, parseInt(req.body?.count, 10) || 10));
  if (isBatchRunning()) return res.status(409).json({ error: 'A review batch is already running on the Co-Sign page' });
  const job = startJob('review', async report => {
    try {
      if (ids) {
        const { error } = await supabase.from('ps_notes').update({ ai_verdict: null })
          .in('id', ids).eq('status', 'pending').eq('ai_flags->review->>decision', 'AI_REVIEW_ERROR');
        if (error) throw error;
      }
      const s = await runReviewBatch({ size, ids, report });
      await logActivity({ user: BOT, area: 'cosign', action: 'review_batch',
        summary: `Bot ran AI review on ${plural(s.reviewed || 0, 'note')} — ${s.flagged || 0} flagged, ${s.clean || 0} clean`
          + (s.learned ? '; instructions updated from feedback' : ''), details: { stats: s } });
      return { reviewed: s.reviewed, flagged: s.flagged, clean: s.clean, still_waiting: s.remaining };
    } catch (err) {
      await logActivity({ user: BOT, area: 'cosign', action: 'review_batch', summary: `Bot AI review failed: ${err.message}`, details: { error: err.message } });
      throw err;
    }
  });
  res.status(202).json(jobView(job));
}));

router.get('/jobs/:id', wrap(async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found (finished over a day ago, or the server restarted) — check GET /status' });
  res.json(jobView(job));
}));

// ── sign and reopen ──────────────────────────────────────────────────────────

// Why this note may not be acted on, or null.
function notActionable(row) {
  if (!row) return 'Note not found';
  if (row.status !== 'pending') return `Note is ${row.status}, not pending`;
  if (String(row.eid).startsWith('crm:')) return 'CRM notes cannot be handled here — the CRM integration is off';
  return null;
}
function whyNotSignable(row, override) {
  const no = notActionable(row);
  if (no) return no;
  const review = row.ai_flags?.review;
  if (!row.ai_verdict || !review) return 'Not AI-reviewed yet — run POST /review first';
  if (review.decision === 'AI_REVIEW_ERROR') return 'The AI review failed — run POST /review with this note id to try again';
  if (row.ai_verdict !== 'clean' && !override) return 'Flagged — reopen it, or sign with an override_reason';
  return null;
}
const ref = row => ({ eid: row.eid, patient: row.patient_name, peer: row.peer_name, visit_date: row.visit_date });

async function markActioned(row, patch, action, reason) {
  const at = new Date().toISOString();
  const { error } = await supabase.from('ps_notes')
    .update({ ...patch, actioned_at: at, ai_flags: { ...(row.ai_flags || {}), bot_action: { action, at, reason: reason || null } } })
    .eq('id', row.id).eq('status', 'pending');
  // InSync already has it: say so rather than report a failure the bot would retry.
  if (error) { console.error('[notes-bot] saving status failed:', error.message); return 'Done in InSync, but Ritzoini could not save the new status. Do not retry; pull again.'; }
  return undefined;
}

// Shared loop. `check(row)` returns a refusal or null; `act(engine, row)` returns { ok, message, ... }.
async function actOnNotes(ids, dryRun, check, act) {
  const results = [], logged = [];
  let engine = null;
  for (const id of ids) {
    let row = null, r;
    try {
      row = await rowById(id);
      const no = check(row);
      if (no) r = { ok: false, message: no };
      else if (dryRun) r = { ok: true, dry_run: true, message: 'Would go through (dry run — nothing was changed)' };
      else {
        if (!engine) { const e = await buildPsEngine(); await e.login(); engine = e; }
        r = await act(engine, row);
      }
    } catch (err) { r = { ok: false, message: err.message }; }
    results.push({ id, encounter_id: row?.eid || null, ...r });
    if (row) logged.push({ ...ref(row), ok: r.ok, message: r.ok ? undefined : r.message, reason: r.reason, emailSent: r.email_sent });
  }
  return { results, logged };
}
const strOrNull = (v, name) => {
  if (v == null) return '';
  if (typeof v !== 'string') throw bad(`${name} must be text`);
  return v.trim().slice(0, 4000);
};
// Strictly a boolean: "false" as a string must not read as a dry run, nor "true" as a real signature.
function dryRunOf(body) {
  if (body?.dry_run === undefined) return false;
  if (typeof body.dry_run !== 'boolean') throw bad('dry_run must be true or false');
  return body.dry_run;
}

// POST /sign { note_ids, override_reason?, dry_run? }
router.post('/sign', requireWrites, wrap(async (req, res) => {
  const ids = noteIds(req.body, MAX_ACTIONS), dryRun = dryRunOf(req.body);
  const override = strOrNull(req.body.override_reason, 'override_reason');
  const { results, logged } = await serially(() => actOnNotes(ids, dryRun,
    row => whyNotSignable(row, override),
    async (engine, row) => {
      const nd = row.note_data || {};
      const r = await engine.bulkSign([{ eid: row.eid, cosignId: nd.cosignId, cosignReqId: nd.cosignReqId }]);
      if (r.signed !== 1) return { ok: false, message: 'InSync did not accept the signature' };
      const reason = row.ai_verdict === 'clean' ? undefined : override;
      return { ok: true, reason, message: 'Signed', warning: await markActioned(row, { status: 'signed' }, 'signed', reason) };
    }));
  const signed = results.filter(r => r.ok).length;
  if (!dryRun) await logActivity({ user: BOT, area: 'cosign', action: 'sign',
    summary: `Bot signed ${plural(signed, 'note')}` + (results.length > signed ? ` (${results.length - signed} refused or failed)` : ''),
    details: { notes: logged } });
  res.json({ dry_run: dryRun, signed: dryRun ? 0 : signed, results });
}));

async function reopenEmailSettings() {
  const { data, error } = await supabase.from('app_settings').select('key, value')
    .in('key', ['ps_qa_email', 'ps_qa_cc', 'ps_reopen_from', 'ps_reopen_reply_to', 'ps_reopen_email_enabled']);
  if (error) throw error;
  return Object.fromEntries((data || []).map(r => [r.key, r.value]));
}

// POST /reopen { note_ids, reason?, dry_run? } — sends the note back to the peer.
// No reason → each note's own suggested_reopen_reason. The notification email
// follows the Co-Sign Settings switch.
router.post('/reopen', requireWrites, wrap(async (req, res) => {
  const ids = noteIds(req.body, MAX_ACTIONS), dryRun = dryRunOf(req.body);
  const given = strOrNull(req.body.reason, 'reason');
  const settings = await reopenEmailSettings();
  const reasonFor = row => given || suggestedReason(row);
  const { results, logged } = await serially(() => actOnNotes(ids, dryRun,
    row => notActionable(row) || (!row.pid ? 'This note has no patient id, so InSync cannot reopen it' : null)
      || (reasonFor(row) ? null : 'A reason is required (the AI review suggested none for this note)'),
    async (engine, row) => {
      const reason = reasonFor(row), nd = row.note_data || {};
      const r = await engine.reopenNote({ eid: row.eid, pid: row.pid, reason });
      if (!r.ok) return { ok: false, message: r.message };
      const warning = await markActioned(row, { status: 'reopened', reopen_reason: reason }, 'reopened', reason);
      let mail = { emailSent: false };
      if (settings.ps_reopen_email_enabled !== 'false') {
        mail = await sendReopenNotification({ reason, settings, note: {
          eid: row.eid, client: row.patient_name, peer: row.peer_name, visitDate: row.visit_date,
          startTime: row.start_time, endTime: row.end_time,
          segments: [{ label: '', value: nd.structuredText || nd.fullNoteText || '' }],
        } }).catch(e => ({ emailSent: false, emailError: e.message }));
      }
      return { ok: true, message: 'Reopened for revision', reason, warning, email_sent: !!mail.emailSent, email_error: mail.emailError || undefined };
    }));
  const reopened = results.filter(r => r.ok).length;
  if (!dryRun) await logActivity({ user: BOT, area: 'cosign', action: 'reopen',
    summary: `Bot reopened ${plural(reopened, 'note')}` + (results.length > reopened ? ` (${results.length - reopened} refused or failed)` : ''),
    details: { notes: logged } });
  res.json({ dry_run: dryRun, reopened: dryRun ? 0 : reopened, results });
}));

router.use((req, res) => res.status(404).json({ error: 'No such endpoint — see GET /openapi.json' }));

module.exports = router;
