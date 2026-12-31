const express = require('express');
const router = express.Router();
const supabase = require('../db/supabase');
const { requireAuth, requireAdmin, requireCoSign } = require('../middleware/auth');
const { DEFAULT_CORE_REVIEW_PROMPT, DEFAULT_OFFSITE_PROMPT, dateKeyOf } = require('../utils/peerSupervisorEngine');
const { sendReopenNotification } = require('../utils/reopenNotify');
const { ingestQueue, ingestCrmQueue, pendingCorpus, judgeNote, closeCrmNote,
        awaitingCount } = require('../utils/psIngest');
const { runReviewBatch, isBatchRunning } = require('../utils/psBatch');
const { logActivity, psNoteRefs, plural } = require('../utils/activityLog');
const { recordHumanReviews, snapshotPrompts, loadState, getSetting, HISTORY_KEY } = require('../utils/psLearning');
const { CrmPortalClient, sourceOf, checkExtensionToken, rotateExtensionToken,
        receiveSession, sessionStatus, STAY_IN_INSYNC_KEY, CRM_ENABLED } = require('../utils/crmPortal');

// The CRM integration is switched off (see utils/crmPortal.js): every CRM route
// answers 410 rather than being deleted, so turning it back on is one env var.
const CRM_OFF_MESSAGE = 'The CRM integration is switched off — Ritzoini works only from InSync';
function requireCrmEnabled(req, res, next) {
  if (!CRM_ENABLED) return res.status(410).json({ error: CRM_OFF_MESSAGE });
  next();
}
const { syncCaseload, logFailure } = require('../utils/caseloadSync');
const { getReport, saveLink } = require('../utils/peerNoteTimeliness');
const { fetchSupervisionSchedule, fetchSupervisionSessions, fetchTexting } = require('../utils/airtable');

// ── Co-Sign ───────────────────────────────────────────────────────────────────

// Built in utils/psEngine.js so the CRM keep-alive timer builds it identically.
const buildEngine = require('../utils/psEngine').buildPsEngine;

// Latest pending/reopened row per eid — the server-side source of truth for the
// CRM revision a decision targets (never trust a revision id from the browser).
async function liveRowsByEid(eids) {
  const out = new Map();
  for (let i = 0; i < eids.length; i += 200) {
    const { data } = await supabase.from('ps_notes')
      .select('id, eid, status, note_data').in('eid', eids.slice(i, i + 200)).eq('status', 'pending');
    for (const r of (data || [])) out.set(r.eid, r);
  }
  return out;
}

// GET /api/ps/cosign/scan — SSE: streams progress + delivers final result
// Auth via ?token= query param because EventSource can't set headers
router.get('/cosign/scan', async (req, res) => {
  // Verify JWT from query param (EventSource can't set Authorization header)
  const token = req.query.token;
  if (!token) return res.status(401).json({ error: 'Missing token' });
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return res.status(401).json({ error: 'Invalid token' });
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single();
  if (profile?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  try {
    const engine = await buildEngine();
    const { flagged, clean } = await engine.fullScan((msg, pct) => send('progress', { msg, pct }));

    const { data: run } = await supabase.from('ps_scan_runs').insert({
      total:         flagged.length + clean.length,
      clean_count:   clean.length,
      flagged_count: flagged.length,
      signed_count:  0,
      flagged_notes: flagged,
      clean_eids:    clean.map(n => n.eid),
    }).select('id').single();

    send('done', { flagged, clean, runId: run?.id });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    res.end();
  }
});

// POST /api/ps/cosign/sign — sign a list of notes; body: { notes, runId, delta }
// The Reviewer's per-issue calls sent with a sign/reopen, keyed by eid:
// { calls: [{ n, verdict: 'real'|'fine', why }], added: [{ section, text }] }.
function humanReviewsOf(notes) {
  const out = {};
  for (const n of notes || []) if (n?.eid && n.humanReview) out[n.eid] = n.humanReview;
  return out;
}

router.post('/cosign/sign', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { notes, runId, delta = 0 } = req.body;
    if (!notes?.length) return res.status(400).json({ error: 'notes required' });

    // Each note goes back to where it came from: InSync notes are co-signed in
    // InSync, CRM notes are approved in the CRM.
    const insyncNotes = notes.filter(n => sourceOf(n.eid) === 'insync');
    const crmNotes    = notes.filter(n => sourceOf(n.eid) === 'crm');
    let signed = 0, failed = 0;
    const errors = [];

    if (insyncNotes.length) {
      const engine = await buildEngine();
      await engine.login();
      const r = await engine.bulkSign(insyncNotes);
      signed += r.signed; failed += r.failed;

      if (runId && r.signed > 0) {
        const { data: run } = await supabase.from('ps_scan_runs').select('signed_count').eq('id', runId).maybeSingle();
        await supabase.from('ps_scan_runs').update({ signed_count: (run?.signed_count || 0) + r.signed + delta }).eq('id', runId);
      }

      // Flip the persistent queue: the notes we just signed leave 'pending'.
      const eids = insyncNotes.map(n => n.eid).filter(Boolean);
      // First record the Reviewer's call on every AI issue (utils/psLearning.js):
      // any issue they didn't mark counts as fine, because they signed.
      await recordHumanReviews(eids, 'signed', humanReviewsOf(insyncNotes), req.user)
        .catch(err => console.error('[PS sign] recording calls failed:', err.message));
      if (eids.length)
        await supabase.from('ps_notes')
          .update({ status: 'signed', actioned_at: new Date().toISOString() })
          .in('eid', eids).eq('status', 'pending');
    }

    if (crmNotes.length && !CRM_ENABLED) {
      failed += crmNotes.length;
      for (const n of crmNotes) errors.push({ eid: n.eid, message: CRM_OFF_MESSAGE });
    } else if (crmNotes.length) {
      const crm = new CrmPortalClient();
      await crm.login();
      const rows = await liveRowsByEid(crmNotes.map(n => n.eid));
      for (const n of crmNotes) {
        const row = rows.get(n.eid);
        const revisionId = row?.note_data?.revisionId;
        if (!revisionId) { failed++; errors.push({ eid: n.eid, message: 'Not pending here — pull CRM notes again' }); continue; }
        const r = await crm.decide(revisionId, 'approve');
        if (!r.ok) {
          failed++;
          // HTTP 404 = the revision left this supervisor's CRM queue, so it can
          // never be approved from here. Close it out instead of leaving it stuck.
          if (/HTTP 404/.test(r.message || '')) {
            await closeCrmNote(row.id, row.note_data);
            errors.push({ eid: n.eid, message: 'No longer in the CRM review queue (approved, reopened or sent to InSync elsewhere) — removed from the queue here' });
          } else {
            errors.push({ eid: n.eid, message: r.message });
          }
          continue;
        }
        // Unlike the InSync batch, a CRM decision reports per note, so only
        // confirmed approvals leave 'pending'.
        await recordHumanReviews([n.eid], 'signed', humanReviewsOf([n]), req.user).catch(() => {});
        await supabase.from('ps_notes')
          .update({ status: 'signed', actioned_at: new Date().toISOString() }).eq('id', row.id);
        signed++;
      }
    }

    res.json({ signed, failed, errors });
    await logActivity({ user: req.user, area: 'cosign', action: 'sign',
      summary: `Signed ${plural(signed, 'note')}` + (failed ? ` (${failed} failed)` : ''),
      details: { signed, failed, errors, notes: await psNoteRefs(notes.map(n => n.eid)) } });
  } catch (err) {
    res.status(500).json({ error: err.message });
    await logActivity({ user: req.user, area: 'cosign', action: 'sign',
      summary: `Signing ${plural(req.body?.notes?.length || 0, 'note')} failed: ${err.message}`,
      details: { error: err.message, notes: await psNoteRefs((req.body?.notes || []).map(n => n.eid)) } });
  }
});

// POST /api/ps/cosign/reopen — reopen (send back to peer for revision) one or
// more notes. Body: { notes: [{ eid, pid, reason }] }. Each note is gated on
// InSync's claim-generated check, so billed encounters are refused per-note.
router.post('/cosign/reopen', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { notes } = req.body;
    if (!notes?.length) return res.status(400).json({ error: 'notes required' });

    // Log in only to the sources this batch actually touches.
    const hasInsync = notes.some(n => sourceOf(n.eid) === 'insync');
    const hasCrm    = notes.some(n => sourceOf(n.eid) === 'crm');
    let engine = null, crm = null, crmRows = new Map();
    if (hasInsync) { engine = await buildEngine(); await engine.login(); }
    if (hasCrm && !CRM_ENABLED) {
      return res.json({ results: notes.filter(n => sourceOf(n.eid) === 'crm')
        .map(n => ({ eid: n.eid, ok: false, message: CRM_OFF_MESSAGE })) });
    }
    if (hasCrm) {
      crm = new CrmPortalClient(); await crm.login();
      crmRows = await liveRowsByEid(notes.filter(n => sourceOf(n.eid) === 'crm').map(n => n.eid));
    }

    // Email settings for the reopen notification (editable in Settings tab).
    // ps_reopen_email_enabled is the Reviewer's master on/off switch: with it
    // off, notes still reopen in InSync and still move to 'reopened' here — only
    // the outbound email is suppressed, so quiet fixes don't clutter an inbox.
    const { data: srows } = await supabase.from('app_settings').select('key, value')
      .in('key', ['ps_qa_email', 'ps_qa_cc', 'ps_reopen_from', 'ps_reopen_reply_to',
                  'ps_reopen_email_enabled']);
    const emailSettings = Object.fromEntries((srows || []).map(r => [r.key, r.value]));
    // Default ON: absent setting keeps today's behaviour.
    const emailEnabled = emailSettings.ps_reopen_email_enabled !== 'false';
    // Per-request override so the Reviewer can silence one batch without
    // flipping the global switch. Body: { notes, sendEmail: false }.
    const sendEmail = req.body.sendEmail === undefined ? emailEnabled : !!req.body.sendEmail;

    const results = [];
    for (const n of notes) {
      const fromCrm = sourceOf(n.eid) === 'crm';
      if (!n.eid || (!fromCrm && !n.pid)) { results.push({ eid: n.eid || null, ok: false, message: 'Missing encounter id' }); continue; }
      let r;
      try {
        if (fromCrm) {
          const revisionId = crmRows.get(n.eid)?.note_data?.revisionId;
          r = revisionId
            ? { eid: n.eid, ...(await crm.decide(revisionId, 'reopen', n.reason || '')) }
            : { eid: n.eid, ok: false, message: 'Not pending here — pull CRM notes again' };
          if (!r.ok && /HTTP 404/.test(r.message || '')) {
            const row = crmRows.get(n.eid);
            if (row) await closeCrmNote(row.id, row.note_data);
            r.message = 'No longer in the CRM review queue (approved, reopened or sent to InSync elsewhere) — removed from the queue here';
          }
        } else {
          r = { eid: n.eid, ...(await engine.reopenNote({ eid: n.eid, pid: n.pid, reason: n.reason || '' })) };
        }
      } catch (e) {
        results.push({ eid: n.eid, ok: false, message: e.message });
        continue;
      }
      // Reopen succeeded — notify. Email failure NEVER rolls back the reopen,
      // and neither does the toggle being off.
      if (r.ok) {
        if (sendEmail) {
          const em = await sendReopenNotification({ note: n, reason: n.reason || '', settings: emailSettings });
          r.emailSent = em.emailSent;
          r.emailError = em.emailError;
        } else {
          r.emailSent = false;
          r.emailSkipped = true;
        }
        // Every AI issue the Reviewer didn't mark counts as real, because they
        // reopened. Recorded before the status flip, on the live row.
        await recordHumanReviews([n.eid], 'reopened', humanReviewsOf([n]), req.user)
          .catch(err => console.error('[PS reopen] recording calls failed:', err.message));
        // Persistent queue: this note is now waiting on the peer.
        await supabase.from('ps_notes')
          .update({ status: 'reopened', reopen_reason: n.reason || '', actioned_at: new Date().toISOString() })
          .eq('eid', n.eid).eq('status', 'pending');
      }
      results.push(r);
    }
    res.json({ results });
    const refs = new Map((await psNoteRefs(notes.map(n => n.eid))).map(x => [x.eid, x]));
    const ok = results.filter(r => r.ok).length;
    await logActivity({ user: req.user, area: 'cosign', action: 'reopen',
      summary: `Reopened ${plural(ok, 'note')}` + (results.length > ok ? ` (${results.length - ok} failed)` : ''),
      details: { notes: notes.map(n => {
        const r = results.find(x => String(x.eid) === String(n.eid)) || {};
        return { ...(refs.get(String(n.eid)) || { eid: n.eid }), reason: n.reason || '',
                 ok: !!r.ok, message: r.ok ? undefined : r.message, emailSent: r.emailSent };
      }) } });
  } catch (err) {
    res.status(500).json({ error: err.message });
    await logActivity({ user: req.user, area: 'cosign', action: 'reopen',
      summary: `Reopen failed: ${err.message}`,
      details: { error: err.message, notes: await psNoteRefs((req.body?.notes || []).map(n => n.eid)) } });
  }
});

// ── Persistent queue (ps_notes) ─────────────────────────────────────────────────

// Shape a stored ps_notes row into the note object the frontend components
// expect (same fields the old live scan produced), so NoteBody / CompareModal /
// ReopenModal / sign all work unchanged.
function psNoteView(row) {
  const nd = row.note_data || {};
  const f  = row.ai_flags  || {};
  const flags = [...(f.machine || [])];
  if (f.clone) flags.push(f.clone.reason);
  return {
    id: row.id, eid: row.eid, version: row.version,
    source: sourceOf(row.eid), revisionId: nd.revisionId || null,
    // Set when this session was already approved in the CRM — why it carries no
    // AI review of its own.
    crmApproved: f.crmApproved || null,
    // Set when the note was left in InSync for the InSync team instead of being
    // brought in to co-sign (see the PS Settings switch).
    crmHandled: f.crmHandled || null,
    status: row.status, verdict: row.ai_verdict,
    patientName: row.patient_name, peerName: row.peer_name,
    visitDatetime: row.visit_datetime, visitDate: row.visit_date, mrn: row.mrn,
    startTimeStr: row.start_time, endTimeStr: row.end_time, totalTime: row.total_time,
    pid: row.pid, cosignId: nd.cosignId, cosignReqId: nd.cosignReqId,
    fullNoteText: nd.fullNoteText || '',
    flags, aiFlag: f.coherence || null,
    // Duplicate awareness — mechanical, and deliberately NOT part of the AI
    // decision. `dupeStatus` drives its own chip so the two never merge.
    clonePartnerEid: f.clone?.partnerEid || null,
    clonePct:        f.clone?.pct || null,
    cloneSections:   f.clone?.sections || null,
    dupeStatus:      f.clone?.status || null,
    // Human adjudication lives inside ai_flags (JSON) — no schema migration.
    dupeDecision:    f.clone?.decision || null,   // confirmed | dismissed | null
    // Full AI review — the source of truth for everything the model decided.
    review:  f.review || null,
    offsite: f.offsite || null,
    aiDecision: f.review?.decision || null,
    suggestedReopenMessage: composeSuggestedReopenMessage(
      f.machine || [], f.review || null, f.clone?.decision === 'confirmed' ? f.clone : null),
    reopenReason: row.reopen_reason || null,
    // Pulled in, AI review not run yet — waiting for "Review next 10".
    awaitingReview: row.status === 'pending' && row.ai_verdict == null,
    // The Reviewer's recorded calls on this note's AI issues (utils/psLearning.js).
    humanReview: f.human_review || null,
    // Set when the notes bot signed or reopened it (routes/notesBot.js).
    botAction: f.bot_action || null,
    ingestedAt: row.ingested_at, actionedAt: row.actioned_at,
  };
}

// Deterministic mechanical text + the AI's peer-facing message + (only once a
// human has CONFIRMED the duplicate concern) the duplicate paragraph. The
// reviewer edits this before it is ever sent.
function composeSuggestedReopenMessage(machineFlags, review, confirmedDuplicate) {
  const parts = [];

  if ((machineFlags || []).some(f => /min|hour|duration|session exceeds|3-hour/i.test(f)))
    parts.push('The documented duration does not meet the permitted time requirement for this meeting type. '
      + 'Please correct the recorded duration only if it was entered incorrectly. Do not change the time unless '
      + 'the corrected time reflects the service that actually occurred.');

  if (review?.reopen_message_to_peer) parts.push(review.reopen_message_to_peer.trim());

  if (confirmedDuplicate)
    parts.push(`This note substantially matches the note from ${confirmedDuplicate.partnerDate || 'another date'}. `
      + 'Please revise it to reflect what specifically occurred during this service, including the date-specific '
      + 'intervention, client response, and progress. Do not simply reword the earlier note.');

  return parts.join('\n\n');
}

// GET /api/ps/cosign/notes — the durable queue/archive.
// Params: status (default 'pending'; comma-list or 'all'), verdict, q (text
// search on patient/peer name).
router.get('/cosign/notes', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { status = 'pending', verdict, q } = req.query;
    let query = supabase.from('ps_notes').select('*');
    if (status && status !== 'all') {
      const arr = String(status).split(',').map(s => s.trim()).filter(Boolean);
      query = arr.length > 1 ? query.in('status', arr) : query.eq('status', arr[0]);
    }
    if (verdict) query = query.eq('ai_verdict', verdict);
    if (q) {
      const safe = String(q).replace(/[,()%]/g, ' ').trim();
      if (safe) query = query.or(`patient_name.ilike.%${safe}%,peer_name.ilike.%${safe}%`);
    }
    const { data, error } = await query.order('visit_date', { ascending: false }).limit(500);
    if (error) throw error;
    res.json((data || []).map(psNoteView));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/notes/:eid/versions — every version of one note, oldest
// first, for the side-by-side old-vs-new view of a revised reopened note.
router.get('/cosign/notes/:eid/versions', requireAuth, requireCoSign, async (req, res) => {
  const { data, error } = await supabase.from('ps_notes').select('*')
    .eq('eid', req.params.eid).order('version', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json((data || []).map(psNoteView));
});

// The visit-date window to ask InSync about: ?from=YYYY-MM-DD&to=YYYY-MM-DD,
// both optional (default: the last 90 days). This is what lets an old backlog be
// found — InSync filters by visit date server-side.
function rangeFrom(query) {
  const ok = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : undefined);
  return { from: ok(query.from), to: ok(query.to) };
}

// GET /api/ps/cosign/dates — the InSync co-sign queue grouped by visit date,
// WITHOUT downloading a single note. The queue listing already carries each
// row's visit date, so this is login + a few paged requests: seconds, not
// minutes. `known` counts eids already sitting in our queue, so the picker can
// show what's genuinely new before you commit to the long download.
router.get('/cosign/dates', requireAuth, requireCoSign, async (req, res) => {
  try {
    const engine = await buildEngine();
    await engine.login();
    const rows = await engine.fetchAllPages(null, rangeFrom(req.query));

    const eids = rows.map(r => r.eid).filter(Boolean);
    const known = new Set();
    // Chunked: a few hundred eids in one .in() filter makes for a huge URL.
    for (let i = 0; i < eids.length; i += 200) {
      const { data } = await supabase.from('ps_notes')
        .select('eid').in('status', ['pending', 'reopened']).in('eid', eids.slice(i, i + 200));
      for (const r of (data || [])) known.add(r.eid);
    }

    const byDate = new Map();
    for (const row of rows) {
      const key = dateKeyOf(row);
      if (!key) continue;
      if (!byDate.has(key)) byDate.set(key, { key, total: 0, known: 0, fresh: 0 });
      const d = byDate.get(key);
      d.total++;
      if (known.has(row.eid)) d.known++; else d.fresh++;
    }

    // Oldest first — MM/DD/YYYY sorts wrong as a string, so key on the date.
    const dates = [...byDate.values()].sort((a, b) => new Date(a.key) - new Date(b.key));
    res.json({ dates, total: rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/cosign/pull — SSE: incremental ingest (login → download → dedup →
// judge new/revised → persist). Read-only against InSync (no sign/reopen). Auth
// via ?token= because EventSource can't set headers.
// Auth for the SSE pulls, via ?token= because EventSource can't set headers.
// Same rule as requireCoSign, hand-rolled because the middleware chain can't run
// here (no Authorization header). Payroll-only accounts stay locked out —
// requireAuth's chokepoint never sees these requests. Returns false after
// responding when access is refused.
async function sseCoSignAuth(req, res) {
  const token = req.query.token;
  if (!token) { res.status(401).json({ error: 'Missing token' }); return false; }
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) { res.status(401).json({ error: 'Invalid token' }); return false; }
  const { data: profile } = await supabase.from('profiles')
    .select('role, ps_cosign, ps_payroll_only').eq('id', user.id).single();
  const mayCoSign = (profile?.role === 'admin' || profile?.ps_cosign === true) && !profile?.ps_payroll_only;
  if (!mayCoSign) { res.status(403).json({ error: 'Co-Sign Review access required' }); return false; }
  return { id: user.id, email: user.email };   // truthy — and who to log the action against
}

router.get('/cosign/pull', async (req, res) => {
  const who = await sseCoSignAuth(req, res);
  if (!who) return;

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();
  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  try {
    const engine = await buildEngine();
    // ?dates=MM/DD/YYYY,MM/DD/YYYY — the date picker's selection. Absent means
    // the whole queue, which is the pre-picker behaviour.
    const dates = (req.query.dates || '').split(',').map(d => d.trim()).filter(Boolean);
    const range = rangeFrom(req.query);
    const stats = await ingestQueue(engine, {
      onProgress: (msg, pct) => send('progress', { msg, pct }),
      dates,
      range,
    });
    stats.awaitingTotal = await awaitingCount();
    send('done', { stats });
    const parts = [`${stats.new || 0} new`, `${stats.revised || 0} revised`];
    if (stats.leftInInsync) parts.push(`${stats.leftInInsync} left in InSync`);
    await logActivity({ user: who, area: 'cosign', action: 'pull',
      summary: `Pulled notes from InSync — ${plural(stats.pulled || 0, 'note')} in the queue (${parts.join(', ')})`,
      details: { stats, dates, range } });
  } catch (err) {
    send('error', { message: err.message });
    await logActivity({ user: who, area: 'cosign', action: 'pull',
      summary: `Pull failed: ${err.message}`, details: { error: err.message } });
  } finally {
    res.end();
  }
});

// GET /api/ps/cosign/review-batch — SSE: AI-review the next ?size= (default 10)
// waiting notes, oldest visit first. First, if the Reviewer has recorded calls
// the instructions haven't been updated from, the learning step edits the two
// Settings prompts (utils/psLearning.js) — so this batch is judged by what the
// last one taught. Only one batch runs at a time (utils/psBatch.js).
router.get('/cosign/review-batch', async (req, res) => {
  const who = await sseCoSignAuth(req, res);
  if (!who) return;
  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();
  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  if (isBatchRunning()) { send('error', { message: 'A review batch is already running.' }); return res.end(); }
  try {
    const size = Math.min(50, Math.max(1, Number(req.query.size) || 10));
    const stats = await runReviewBatch({ size, report: (msg, pct) => send('progress', { msg, pct }) });
    send('done', { stats });
    await logActivity({ user: who, area: 'cosign', action: 'review_batch',
      summary: `AI-reviewed ${plural(stats.reviewed || 0, 'note')} — ${stats.flagged || 0} flagged, ${stats.clean || 0} clean`
        + (stats.learned ? '; instructions updated from feedback' : ''),
      details: { stats } });
  } catch (err) {
    send('error', { message: err.message });
    await logActivity({ user: who, area: 'cosign', action: 'review_batch',
      summary: `AI review batch failed: ${err.message}`, details: { error: err.message } });
  } finally {
    res.end();
  }
});

// GET /api/ps/cosign/prompt-history — what the learning step last did, and the
// saved earlier versions of the instructions (newest first). Not shown in the UI;
// for checking and rollback. ?full=1 includes each version's full text.
router.get('/cosign/prompt-history', requireAuth, requireAdmin, async (req, res) => {
  try {
    const history = await getSetting(HISTORY_KEY, []);
    res.json({
      state: await loadState(),
      history: req.query.full ? history : history.map(({ core, offsite, ...h }) =>
        ({ ...h, core_chars: (core || '').length, offsite_chars: (offsite || '').length })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/learning-stats — per review batch, newest first: how many
// of the AI's issues the Reviewer overruled, confirmed, and what the AI missed.
// Counts only notes already signed or reopened (decided). If learning works, the
// overrule and miss rates should fall from batch to batch.
router.get('/cosign/learning-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase.from('ps_notes')
        .select('batch:ai_flags->>batch, hr:ai_flags->human_review, issues:ai_flags->review->issues')
        .not('ai_flags->>batch', 'is', null)
        .range(from, from + 999);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    const byBatch = new Map();
    for (const r of rows) {
      if (!byBatch.has(r.batch)) byBatch.set(r.batch, { batch: r.batch, notes: 0, decided: 0,
        aiIssues: 0, overruled: 0, overruledMarked: 0, confirmed: 0, missed: 0 });
      const b = byBatch.get(r.batch);
      b.notes++;
      if (!r.hr) continue;
      b.decided++;
      for (const c of (r.hr.calls || [])) {
        b.aiIssues++;
        if (c.verdict === 'fine') { b.overruled++; if (c.explicit) b.overruledMarked++; }
        else b.confirmed++;
      }
      b.missed += (r.hr.added || []).length;
    }
    res.json([...byBatch.values()].sort((a, b) => (a.batch < b.batch ? 1 : -1)).slice(0, 30));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/pull-crm — SSE: the same incremental ingest, from the CRM's
// supervisor-review queue. Read-only against the CRM (no approve/reopen).
router.get('/cosign/pull-crm', async (req, res) => {
  if (!CRM_ENABLED) return res.status(410).json({ error: CRM_OFF_MESSAGE });
  if (!(await sseCoSignAuth(req, res))) return;

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();
  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);

  try {
    const engine = await buildEngine();
    const crm    = new CrmPortalClient();
    const stats  = await ingestCrmQueue(engine, crm, { onProgress: (msg, pct) => send('progress', { msg, pct }) });
    send('done', { stats });
  } catch (err) {
    send('error', { message: err.message });
  } finally {
    res.end();
  }
});

// ── CRM session hand-off (crm-session-extension/) ────────────────────────────

// POST /api/ps/cosign/crm-session — the Chrome extension sends the CRM cookies of
// a browser that's logged into the CRM. Auth is the extension token from
// Settings (x-extension-token), not a Ritzoini login: the extension runs in the
// background with no user session. Body: { cookies: {name: value}, sentFrom }.
router.post('/cosign/crm-session', requireCrmEnabled, async (req, res) => {
  try {
    if (!(await checkExtensionToken(req.headers['x-extension-token'])))
      return res.status(401).json({ error: 'Invalid extension token — copy it again from Co-Sign ⚙ Settings' });
    const result = await receiveSession(req.body || {});
    res.status(result.accepted ? 200 : 422).json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/crm-status — is Ritzoini holding a working CRM session?
router.get('/cosign/crm-status', requireCrmEnabled, requireAuth, requireCoSign, async (req, res) => {
  try { res.json(await sessionStatus()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/ps/cosign/crm-extension-token — make a new extension token (the old
// one stops working). Returned once, for pasting into the extension.
router.post('/cosign/crm-extension-token', requireCrmEnabled, requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ token: await rotateExtensionToken() }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/ps/cosign/crm-keepalive — ping the CRM so the stored session doesn't
// go idle (x-cron-secret). The web service already does this on its own timer;
// this is for an external scheduler, which matters if the service ever sleeps.
router.post('/cosign/crm-keepalive', requireCrmEnabled, async (req, res) => {
  const secret   = process.env.CRON_SECRET;
  const provided = req.headers['x-cron-secret'] || req.query.secret;
  if (!secret || provided !== secret) return res.status(401).json({ error: 'Unauthorized' });
  const r = await require('../utils/crmKeepAlive').touchOnce();
  res.status(r.ok ? 200 : 409).json(r);
});

// POST /api/ps/cosign/crm-cron — hourly CRM pull for an external scheduler
// (x-cron-secret). Uses whatever session the extension last sent; if it has
// expired the run fails with that message and the next extension check-in fixes it.
router.post('/cosign/crm-cron', requireCrmEnabled, async (req, res) => {
  const secret   = process.env.CRON_SECRET;
  const provided = req.headers['x-cron-secret'] || req.query.secret;
  if (!secret || provided !== secret) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const engine = await buildEngine();
    const stats  = await ingestCrmQueue(engine, new CrmPortalClient());
    res.json({ ok: true, stats });
  } catch (err) {
    console.error(`[PS CRM cron] ${err.message}`);
    res.status(err.code === 'CRM_SESSION' ? 409 : 500).json({ error: err.message });
  }
});

// POST /api/ps/cosign/rejudge — re-run the AI on ONE already-stored note (new
// prompt / fresh verdict) with NO InSync round-trip. Body: { id }.
router.post('/cosign/rejudge', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'id required' });
    const { data: row } = await supabase.from('ps_notes').select('*').eq('id', id).maybeSingle();
    if (!row) return res.status(404).json({ error: 'Note not found' });

    const engine = await buildEngine();
    const note = { ...(row.note_data || {}), eid: row.eid };
    note.visitDateObj = engine._parseDate(note.visitDatetime || row.visit_datetime);

    // Duplicate pool = current pending notes from the SAME source, minus this
    // one (per spec). Prepared once; the comparison itself makes no AI calls.
    const corpus = await pendingCorpus(engine, sourceOf(row.eid), { excludeId: id });

    // force: a manual rejudge deliberately bypasses fingerprint reuse — the
    // operator asked for a fresh opinion. Exactly one AI call either way.
    const judged = await judgeNote(engine, note, corpus, { force: true });
    // Preserve any human duplicate adjudication across a rejudge.
    const priorDecision = row.ai_flags?.clone?.decision || null;
    if (priorDecision && judged.flags.clone) judged.flags.clone.decision = priorDecision;
    // Keep the note counted in the review batch it came from.
    if (row.ai_flags?.batch) judged.flags.batch = row.ai_flags.batch;
    console.log(`[PS rejudge] eid=${row.eid} aiCalls=${engine.aiCallCount} decision=${judged.flags.review?.decision}`);

    await supabase.from('ps_notes')
      .update({ ai_verdict: judged.verdict, ai_flags: judged.flags, judged_at: new Date().toISOString() })
      .eq('id', id);
    const { data: updated } = await supabase.from('ps_notes').select('*').eq('id', id).maybeSingle();
    res.json(psNoteView(updated));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/ps/cosign/notes/:id/dupe-decision — the HUMAN adjudicates a possible
// duplicate. Body: { decision: 'confirmed' | 'dismissed' | null }. The mechanical
// score never decides on its own; this is what records the reviewer's call.
// Stored inside ai_flags.clone so no schema migration is needed.
router.post('/cosign/notes/:id/dupe-decision', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { decision } = req.body;
    if (![null, 'confirmed', 'dismissed'].includes(decision ?? null))
      return res.status(400).json({ error: "decision must be 'confirmed', 'dismissed', or null" });

    const { data: row } = await supabase.from('ps_notes').select('*').eq('id', req.params.id).maybeSingle();
    if (!row) return res.status(404).json({ error: 'Note not found' });
    if (!row.ai_flags?.clone) return res.status(400).json({ error: 'Note has no duplicate finding' });

    const flags = { ...row.ai_flags, clone: { ...row.ai_flags.clone, decision: decision ?? null } };
    await supabase.from('ps_notes').update({ ai_flags: flags }).eq('id', req.params.id);
    const { data: updated } = await supabase.from('ps_notes').select('*').eq('id', req.params.id).maybeSingle();
    res.json(psNoteView(updated));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/history — last 50 scan runs
router.get('/cosign/history', requireAuth, requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('ps_scan_runs')
    .select('id, created_at, total, clean_count, flagged_count, signed_count, flagged_notes, clean_eids')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// POST /api/ps/cosign/settings
router.post('/cosign/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { no_school_start, no_school_end, provider_id, insync_username, insync_password,
            anthropic_api_key, prompt_core_review, prompt_offsite,
            qa_email, qa_cc, reopen_from, reopen_reply_to, reopen_email_enabled,
            crm_approved_stay_in_insync } = req.body;
    const map = {
      ps_no_school_start: no_school_start,
      ps_no_school_end:   no_school_end,
      insync_provider_id: provider_id,
      insync_username,
      insync_password,
      anthropic_api_key,
      // Empty string is meaningful: it clears the override and reverts to the
      // shipped default (the engine falls back when the stored value is blank).
      ps_prompt_core_review: prompt_core_review,
      ps_prompt_offsite:     prompt_offsite,
      // Reopen notification email.
      ps_qa_email:         qa_email,
      ps_qa_cc:            qa_cc,
      ps_reopen_from:      reopen_from,
      ps_reopen_reply_to:  reopen_reply_to,
      ps_reopen_email_enabled: reopen_email_enabled === undefined ? undefined : String(!!reopen_email_enabled),
      // While the InSync team tests their own flow: CRM-approved sessions stay in
      // InSync instead of coming here to be co-signed.
      [STAY_IN_INSYNC_KEY]: crm_approved_stay_in_insync === undefined ? undefined : String(!!crm_approved_stay_in_insync),
    };
    // A hand edit to the instructions is saved in the same history the learning
    // step uses, so it can be undone the same way.
    if (prompt_core_review !== undefined || prompt_offsite !== undefined) {
      const engine = await buildEngine();
      const before = { core: engine.coreReviewPrompt, offsite: engine.offsitePrompt };
      const changed = (prompt_core_review !== undefined && (prompt_core_review || '').trim() !== before.core)
                   || (prompt_offsite     !== undefined && (prompt_offsite     || '').trim() !== before.offsite);
      if (changed) await snapshotPrompts(before, 'before manual edit');
    }
    for (const [key, value] of Object.entries(map))
      if (value !== undefined && value !== null)
        await supabase.from('app_settings').upsert({ key, value }, { onConflict: 'key' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/cosign/prompt-preview — the EXACT system prompt the next AI review
// will send, built by the same buildEngine() the ingest and rejudge paths use.
// This is the provenance check: if what you saved in Settings is what runs, it
// appears here verbatim. `source` says whether each module is your saved custom
// text or the shipped default.
router.get('/cosign/prompt-preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const crypto = require('crypto');
    const { data: rows } = await supabase.from('app_settings').select('key, value')
      .in('key', ['ps_prompt_core_review', 'ps_prompt_offsite']);
    const S = Object.fromEntries((rows || []).map(r => [r.key, r.value]));
    const engine = await buildEngine();
    const systemPrompt = engine.systemPrompt();
    const h = t => crypto.createHash('sha256').update(String(t || '')).digest('hex').slice(0, 16);
    res.json({
      systemPrompt,
      chars: systemPrompt.length,
      core: {
        source: (S.ps_prompt_core_review || '').trim() ? 'custom (saved in Settings)' : 'built-in default',
        chars:  engine.coreReviewPrompt.length,
        hash:   h(engine.coreReviewPrompt),
        matchesSaved: (S.ps_prompt_core_review || '').trim()
          ? (S.ps_prompt_core_review || '').trim() === engine.coreReviewPrompt : null,
      },
      offsite: {
        source: (S.ps_prompt_offsite || '').trim() ? 'custom (saved in Settings)' : 'built-in default',
        chars:  engine.offsitePrompt.length,
        hash:   h(engine.offsitePrompt),
        matchesSaved: (S.ps_prompt_offsite || '').trim()
          ? (S.ps_prompt_offsite || '').trim() === engine.offsitePrompt : null,
      },
      note: 'The fixed JSON output contract is appended after both modules and is not editable.',
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/ps/cosign/settings
router.get('/cosign/settings', requireAuth, requireAdmin, async (req, res) => {
  const { data } = await supabase.from('app_settings').select('key, value')
    .in('key', ['ps_no_school_start','ps_no_school_end','insync_provider_id',
                'insync_username','insync_password','anthropic_api_key',
                'ps_prompt_core_review','ps_prompt_offsite',
                'ps_qa_email','ps_qa_cc','ps_reopen_from','ps_reopen_reply_to',
                'ps_reopen_email_enabled', STAY_IN_INSYNC_KEY]);
  const S = Object.fromEntries((data || []).map(r => [r.key, r.value]));
  res.json({
    no_school_start:   S.ps_no_school_start || '07/01',
    no_school_end:     S.ps_no_school_end   || '08/31',
    provider_id:       S.insync_provider_id  || '2317',
    insync_username:   S.insync_username     || '',
    insync_password:   S.insync_password     || '',
    anthropic_api_key: S.anthropic_api_key   || '',
    prompt_core_review: S.ps_prompt_core_review || DEFAULT_CORE_REVIEW_PROMPT,
    prompt_offsite:     S.ps_prompt_offsite     || DEFAULT_OFFSITE_PROMPT,
    qa_email:          S.ps_qa_email        || '',
    qa_cc:             S.ps_qa_cc           || '',
    reopen_from:       S.ps_reopen_from     || '',
    reopen_reply_to:   S.ps_reopen_reply_to || '',
    reopen_email_enabled: S.ps_reopen_email_enabled !== 'false',
    crm_approved_stay_in_insync: S[STAY_IN_INSYNC_KEY] !== 'false',
    default_prompt_core_review: DEFAULT_CORE_REVIEW_PROMPT,
    default_prompt_offsite:     DEFAULT_OFFSITE_PROMPT,
  });
});

// POST /api/ps/cosign/cron — runs a scan, saves to DB (cron-secret protected)
router.post('/cosign/cron', async (req, res) => {
  const secret   = process.env.CRON_SECRET;
  const provided = req.headers['x-cron-secret'] || req.query.secret;
  if (!secret || provided !== secret) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const engine = await buildEngine();
    const { flagged, clean } = await engine.fullScan();
    await supabase.from('ps_scan_runs').insert({
      total: flagged.length + clean.length,
      clean_count: clean.length, flagged_count: flagged.length, signed_count: 0,
      flagged_notes: flagged, clean_eids: clean.map(n => n.eid),
    });
    res.json({ ok: true, total: flagged.length + clean.length, flagged: flagged.length, clean: clean.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Caseload ──────────────────────────────────────────────────────

const SUPERVISOR = () => process.env.AIRTABLE_SUPERVISOR_RECORD_ID;

// GET /api/ps/caseload — peers currently on the caseload, with entry dates
router.get('/caseload', requireAuth, async (req, res) => {
  try {
    const sup = req.query.supervisor_id || SUPERVISOR();

    const { data: periods, error: pe } = await supabase
      .from('ps_caseload_periods')
      .select('*')
      .eq('supervisor_airtable_id', sup)
      .is('left_on', null);
    if (pe) throw new Error(pe.message);

    const ids = (periods || []).map(p => p.peer_airtable_id);
    const { data: peers, error: qe } = ids.length
      ? await supabase.from('ps_peers').select('*').in('airtable_id', ids)
      : { data: [], error: null };
    if (qe) throw new Error(qe.message);

    const byId = new Map((peers || []).map(p => [p.airtable_id, p]));
    const rows = (periods || [])
      .map(p => ({ ...(byId.get(p.peer_airtable_id) || {}), ...p, period_id: p.id }))
      .sort((a, b) => (a.peer_name || '').localeCompare(b.peer_name || ''));

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/caseload/history — every stint, open and closed (payroll view)
router.get('/caseload/history', requireAuth, async (req, res) => {
  try {
    const sup = req.query.supervisor_id || SUPERVISOR();
    const { data, error } = await supabase
      .from('ps_caseload_periods')
      .select('*')
      .eq('supervisor_airtable_id', sup)
      .order('entered_on', { ascending: false });
    if (error) throw new Error(error.message);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ps/caseload/periods — add an assignment by hand
router.post('/caseload/periods', requireAuth, async (req, res) => {
  try {
    const { peer_airtable_id, peer_name, entered_on, left_on, note } = req.body;
    if (!peer_airtable_id || !entered_on) {
      return res.status(400).json({ error: 'peer_airtable_id and entered_on are required' });
    }
    if (left_on && left_on < entered_on) {
      return res.status(400).json({ error: 'left_on cannot be before entered_on' });
    }

    const { data, error } = await supabase.from('ps_caseload_periods').insert({
      peer_airtable_id,
      peer_name:              peer_name || null,
      supervisor_airtable_id: SUPERVISOR(),
      entered_on,
      left_on:                left_on || null,
      source:                 'manual',
      note:                   note || null,
    }).select().single();

    // The partial unique index allows repeat stints but only one open at a
    // time, so this is a duplicate open assignment rather than a real clash.
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'That peer already has an open assignment. Close it first.' });
    }
    if (error) throw new Error(error.message);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/ps/caseload/periods/:id — remove an assignment row outright
router.delete('/caseload/periods/:id', requireAuth, async (req, res) => {
  try {
    const { error } = await supabase.from('ps_caseload_periods').delete().eq('id', req.params.id);
    if (error) throw new Error(error.message);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/caseload/texting — who has texting, read live from Airtable. Nothing is stored.
router.get('/caseload/texting', requireAuth, async (req, res) => {
  try {
    res.json(await fetchTexting(SUPERVISOR()));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/ps/caseload/known-peers — every peer we've seen, for the add form
router.get('/caseload/known-peers', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('ps_peers').select('airtable_id, peer_name, status, cohort, phone').order('peer_name');
    if (error) throw new Error(error.message);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/ps/caseload/periods/:id — hand-correct an entry/exit date
router.patch('/caseload/periods/:id', requireAuth, async (req, res) => {
  try {
    const { entered_on, left_on, note } = req.body;
    const updates = { updated_at: new Date().toISOString(), source: 'manual' };
    if (entered_on !== undefined) updates.entered_on = entered_on;
    if (left_on    !== undefined) updates.left_on    = left_on || null;
    if (note       !== undefined) updates.note       = note;

    const { data, error } = await supabase
      .from('ps_caseload_periods')
      .update(updates).eq('id', req.params.id).select().single();
    if (error) throw new Error(error.message);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/caseload/runs — recent poll history
router.get('/caseload/runs', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('ps_sync_runs').select('*').order('ran_at', { ascending: false }).limit(30);
    if (error) throw new Error(error.message);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/supervision — the supervisor's recurring schedule + their
// individual supervision sessions, live from Airtable (read-only).
router.get('/supervision', requireAuth, async (req, res) => {
  try {
    const sup = req.query.supervisor_id || SUPERVISOR();
    if (!sup) return res.status(400).json({ error: 'No supervisor configured' });

    const [schedule, sessions] = await Promise.all([
      fetchSupervisionSchedule(sup),
      fetchSupervisionSessions(sup, { limit: 100 }),
    ]);
    res.json({ schedule, sessions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/ps/late-notes — sessions on my peers' InSync calendars with no note yet,
// and which peers' calendars can't be checked. Names clients, so co-sign access only.
// ?fresh=1 skips the 10-minute cache.
router.get('/late-notes', requireAuth, requireCoSign, async (req, res) => {
  try {
    if (!SUPERVISOR()) return res.status(400).json({ error: 'No supervisor configured' });
    res.json(await getReport(SUPERVISOR(), { fresh: req.query.fresh === '1' }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ps/late-notes/link — confirm whose calendar it is; body { peer_airtable_id, calendar_id }
router.post('/late-notes/link', requireAuth, requireCoSign, async (req, res) => {
  try {
    const { peer_airtable_id, calendar_id } = req.body || {};
    if (!peer_airtable_id) return res.status(400).json({ error: 'peer_airtable_id required' });
    await saveLink(peer_airtable_id, calendar_id || null);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ps/caseload/sync — manual "Sync now"; ?dry=1 to preview
router.post('/caseload/sync', requireAuth, async (req, res) => {
  try {
    const result = await syncCaseload({
      dryRun:     req.query.dry === '1',
      allowEmpty: req.query.allow_empty === '1',
    });
    res.json(result);
  } catch (err) {
    await logFailure(SUPERVISOR(), err).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

// POST /api/ps/caseload/cron — caseload poll for an external scheduler
// (cron-secret protected). The web service already runs it hourly on its own timer.
router.post('/caseload/cron', async (req, res) => {
  const secret   = process.env.CRON_SECRET;
  const provided = req.headers['x-cron-secret'] || req.query.secret;
  if (!secret || provided !== secret) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const result = await syncCaseload({});
    res.json({ ok: true, ...result });
  } catch (err) {
    await logFailure(SUPERVISOR(), err).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.composeSuggestedReopenMessage = composeSuggestedReopenMessage;
module.exports.psNoteView = psNoteView;
