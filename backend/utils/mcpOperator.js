// The MCP connector's operator tools (routes/mcp.js): change a session's status
// and lock flags, repost a note to Zoho, file pay stubs and paid-session lists,
// and read back what matched.
//
// Same scope rule as the rest of the connector: OPERATIONAL DATA ONLY. A note is
// reported as has_note, never as text — including in error messages and logs.
//
// Each write tool has `write: { area, action, describe(args, out) }`. routes/mcp.js
// logs every call of such a tool, failed ones included, to activity_log.
//
// These tools reuse the code behind the app's own buttons. Where a button can lose
// a clinical note (the Group page's Cancel / Uncancel shift notes between
// sessions) the tool does the plain status change instead and says so.

const XLSX = require('xlsx');
const supabase = require('../db/supabase');
const D = require('./pay2/data');
const P = require('./pay2/parse');
const S = require('./pay2/service');
const { importBatch } = require('./pay2/importer');
const { postSoapNoteToZoho, zohoSessionState } = require('./zohoCrm');
const { getLastSyncReport } = require('./zohoGroupPipeline');
const { getDeliveryMode } = require('./soapNoteDelivery');
const { patchSession } = require('../routes/sessions');
const { extensionLogin } = require('./ecwHeartbeat');

const MCP_USER = { id: null, email: 'mcp@api', role: 'admin' };
const DID_NOT_HAPPEN = ['cancelled', 'skipped', 'group_ended'];
const AUTO_POST_DAYS = 14;      // WINDOW_DAYS in routes/cron.js zoho-sync
const READ  = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const FILE  = { ...WRITE, destructiveHint: false };

const dollars = c => (c == null ? null : Math.round(c) / 100);
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const daysAgo = n => { const d = new Date(`${todayET()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const hasText = v => !!String(v || '').trim();

// A real calendar date as YYYY-MM-DD, or an error naming the field.
function needDate(v, field) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? new Date(`${v}T12:00:00Z`) : null;
  if (!d || isNaN(d) || d.toISOString().slice(0, 10) !== v) throw new Error(`${field} must be a real date, YYYY-MM-DD`);
  return v;
}
const optDate = (v, field) => (v == null || v === '' ? null : needDate(v, field));

function needId(v) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(v || ''))) throw new Error('session_id must be a Ritzoini session id (get it from search_sessions or lock_queue)');
  return v;
}

function fileBuffer(b64) {
  const buffer = Buffer.from(String(b64 || '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!buffer.length) throw new Error('the file is empty or is not base64');
  return buffer;
}

// ── one session, straight from the database (no cache) ─────────────────────
async function sessionState(id) {
  const { data: s, error } = await supabase.from('sessions')
    .select('id, session_number, session_date, scheduled_date, ecw_time, start_time, status, status_manual_override, ready_to_lock, ready_to_lock_at, locked, locked_at, paid, zoho_posted, zoho_posted_at, zoho_note_id, email_sent, replacement_session_id, soap_note, notes, group:groups!group_id(group_name, internal_name, billing_name, status, zoho_session_id)')
    .eq('id', needId(id)).maybeSingle();
  if (error) throw new Error(error.message);
  if (!s) throw new Error('session not found');
  return {
    session_id: s.id, session_number: s.session_number, date: s.session_date || s.scheduled_date,
    time: (s.ecw_time || s.start_time || '').slice(0, 5) || null,
    group: s.group?.group_name || s.group?.internal_name || null, internal_name: s.group?.internal_name || null,
    billing_name: s.group?.billing_name || null, group_status: s.group?.status || null,
    status: s.status, status_set_by_hand: !!s.status_manual_override,
    ready_to_lock: !!s.ready_to_lock, ready_to_lock_at: s.ready_to_lock_at, locked: !!s.locked, locked_at: s.locked_at,
    paid: !!s.paid, has_note: hasText(s.soap_note) || hasText(s.notes),
    note_sent_to_zoho: !!s.zoho_posted, note_sent_at: s.zoho_posted_at, zoho_occurrence_id: s.zoho_note_id,
    group_linked_to_zoho: !!s.group?.zoho_session_id, replacement_session_id: s.replacement_session_id,
  };
}
const FLAGS = ['status', 'ready_to_lock', 'locked'];
const flagsOf = s => Object.fromEntries(FLAGS.map(k => [k, s[k]]));
const label = s => [s?.group, s?.date].filter(Boolean).join(' · ') || 'a session';
const logRef = s => ({ session_id: s.session_id, group: s.group, session_date: s.date, session_number: s.session_number });

// Run an Express handler directly; its JSON error becomes a thrown one.
async function callHandler(handler, req) {
  let code = 200, body;
  const res = { status(c) { code = c; return res; }, json(b) { body = b; return res; } };
  await handler(req, res);
  if (code >= 400) throw new Error(body?.error || `failed (${code})`);
  return body;
}

async function updateSession(a) {
  const before = await sessionState(a.session_id);
  const want = {};
  for (const k of FLAGS) if (a[k] !== undefined && a[k] !== before[k]) want[k] = a[k];
  if (!FLAGS.some(k => a[k] !== undefined)) throw new Error('nothing to change: give status, ready_to_lock and/or locked');
  if (want.status && !['scheduled', 'completed', 'cancelled', 'skipped'].includes(want.status)) throw new Error('status must be scheduled, completed, cancelled or skipped');
  for (const k of ['ready_to_lock', 'locked']) if (want[k] !== undefined && typeof want[k] !== 'boolean') throw new Error(`${k} must be true or false`);

  const finalStatus = want.status || before.status;
  const off = DID_NOT_HAPPEN.includes(finalStatus);
  if (off && (a.ready_to_lock || a.locked)) throw new Error(`this session is ${finalStatus}, so it can't be marked ${a.locked ? 'Locked' : 'Ready to Lock'}; change its status first if it did happen`);
  // A session that didn't happen must not stay in the lock queue.
  if (a.status && off && before.ready_to_lock) want.ready_to_lock = false;
  if (want.status && off && (before.locked || before.paid)) throw new Error(`a locked or paid session can't be marked ${finalStatus}`);

  let warning;
  if (Object.keys(want).length) {
    const { status, ...flags } = want;
    const patch = status === 'cancelled' ? flags : { ...want };
    if (status === 'scheduled') patch.status_manual_override = false;   // as Restore does: it completes itself once its time has passed
    if (status === 'cancelled') await S.markCancelled(before.session_id);
    if (Object.keys(patch).length) {
      const row = await callHandler(patchSession, { params: { id: before.session_id }, body: patch, user: MCP_USER, keepExistingNote: true });
      warning = row?.zoho_lock_warning;
    }
  }
  const after = await sessionState(before.session_id);
  return {
    changed: FLAGS.some(k => before[k] !== after[k]), before: flagsOf(before), after: flagsOf(after), session: after,
    warning,
    note: want.status && (before.status === 'cancelled' || want.status === 'cancelled')
      ? `Only the status changed: notes were not moved between sessions and no session was added or removed.${before.replacement_session_id && want.status !== 'cancelled' ? ' The replacement session made when this one was cancelled still exists; check whether it is still needed.' : ''}`
      : undefined,
  };
}

async function repostNote(a) {
  const before = await sessionState(a.session_id);
  if (DID_NOT_HAPPEN.includes(before.status)) throw new Error(`this session is ${before.status}; change its status first if it did happen`);
  if (!before.has_note) throw new Error('this session has no note in Ritzoini, so there is nothing to post');
  await postSoapNoteToZoho(before.session_id);
  const after = await sessionState(before.session_id);
  const recorded = !!after.note_sent_at && after.note_sent_at !== before.note_sent_at;
  return {
    posted: true, reposted: before.note_sent_to_zoho, session: after,
    warning: recorded ? undefined : 'The note reached Zoho, but Ritzoini could not record that it was sent.',
  };
}

// Completed sessions whose note isn't in Zoho, and why.
async function zohoStatus(a) {
  if (a.session_id) return { session: await sessionState(a.session_id), zoho_now: await zohoSessionState(a.session_id), extension_login: await extensionLogin() };
  const since = daysAgo(a.days_back || 90);
  const autoSince = daysAgo(AUTO_POST_DAYS);
  const [rows, groups, last, login] = await Promise.all([
    D.all(() => supabase.from('sessions').select('id, group_id, session_date, ecw_time, locked, zoho_posted, zoho_note_id, soap_note, notes')
      .eq('status', 'completed').gte('session_date', since).order('session_date').order('id')),
    D.loadGroups(), getLastSyncReport(), extensionLogin(),
  ]);
  const byId = new Map(groups.map(g => [g.id, g]));
  const real = rows.filter(r => byId.get(r.group_id) && !byId.get(r.group_id).is_test);
  const out = real.filter(r => !r.zoho_posted && !r.zoho_note_id).map(r => {
    const g = byId.get(r.group_id);
    const note = hasText(r.soap_note) || hasText(r.notes);
    const auto = r.session_date >= autoSince;
    return {
      session_id: r.id, date: r.session_date, time: (r.ecw_time || '').slice(0, 5) || null, group: g.group_name || g.internal_name,
      has_note: note, locked: !!r.locked, group_linked_to_zoho: !!g.zoho_session_id, retried_automatically: note && auto,
      next_step: !note ? 'needs a note written in Ritzoini' : auto ? 'retried by the scheduled sync' : 'use repost_zoho_note',
    };
  });
  const mode = getDeliveryMode();
  return {
    note_delivery: mode, note_delivery_warning: mode === 'email' ? 'Notes are set to go by email, so nothing posts to Zoho automatically.' : undefined,
    since, automatic_retry_covers_last_days: AUTO_POST_DAYS,
    completed_sessions: real.length, in_zoho: real.length - out.length,
    note_not_in_zoho: out.filter(r => r.has_note), no_note_written: out.filter(r => !r.has_note),
    last_group_sync: last && { at: last.at, source: last.source, ok: last.ok, error: last.error, fetched: last.fetched, linked: last.linked },
    extension_login: login,
  };
}

// ── Payments 2.0 imports ───────────────────────────────────────────────────
function importResult(r) {
  return {
    filed: r.results.some(x => ['stub', 'list'].includes(x.outcome)),
    results: r.results.map(x => ({
      kind: x.kind, outcome: x.outcome, message: x.message || undefined, pay_date: x.pay_date, how_payday_was_chosen: x.how,
      lines: x.lines, already_imported: x.already_imported, auto_matched: x.auto_matched, needs_review: x.needs_review,
      list_total: dollars(x.list_cents), gross: dollars(x.gross_cents), payday_status: x.status,
      suggested_pay_date: x.suggested, sessions_from: x.first_date, sessions_to: x.last_date, preview: x.preview,
    })),
    skipped: r.skipped,
    next_step: r.results.some(x => x.outcome === 'needs_date')
      ? "Not filed: the list couldn't be placed on a payday for certain. Ask the user which payday it is (suggested_pay_date is Ritzoini's guess) and call again with pay_date."
      : undefined,
  };
}

async function uploadStub(a) {
  if (a.pdf_base64) {
    const buffer = fileBuffer(a.pdf_base64);
    if (buffer.subarray(0, 1024).indexOf('%PDF') < 0) throw new Error('pdf_base64 is not a PDF');
    const name = String(a.filename || 'pay-stub.pdf');
    return importResult(await importBatch([{ originalname: /\.pdf$/i.test(name) ? name : `${name}.pdf`, buffer, mimetype: 'application/pdf' }]));
  }
  const gross = Number(a.gross);
  if (!(gross > 0)) throw new Error('give pdf_base64, or pay_date and gross (a positive dollar amount)');
  const hours = a.hours == null ? null : Number(a.hours);
  if (hours != null && !(hours >= 0)) throw new Error('hours must be a number');
  const stub = {
    pay_date: needDate(a.pay_date, 'pay_date'), gross_cents: Math.round(gross * 100), stub_hours: hours,
    period_start: optDate(a.period_start, 'period_start'), period_end: optDate(a.period_end, 'period_end'),
  };
  const r = await S.attachStub(stub, null);
  if (r.skipped) return importResult({ results: [], skipped: [{ file: 'pay stub data', reason: r.reason }] });
  return importResult({ results: [{ kind: 'stub', outcome: r.ok ? 'stub' : 'error', message: r.reason, pay_date: r.pay_date, gross_cents: stub.gross_cents, status: r.status }], skipped: [] });
}

// Rows go in as a small workbook: that path reads every row as a session, where
// pasted text has sentences that look like prose filtered out of it.
function rowsToFile(rows) {
  const lines = rows.map((r, i) => {
    const [y, m, d] = needDate(r?.date, `rows[${i}].date`).split('-').map(Number);
    const name = [r.group, r.time].map(v => String(v || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
    const line = `${name} ${m}/${d}/${y}`;
    if (!hasText(r.group) || !P.parseLine(line)) throw new Error(`rows[${i}] can't be read as a session ("${line.trim()}"); group must be the name as the office wrote it`);
    return [line];
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(lines), 'Sessions');
  return { originalname: 'session-list.xlsx', buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
}

async function uploadPaidList(a) {
  const given = [a.file_base64, a.text, a.rows?.length].filter(Boolean).length;
  if (given !== 1) throw new Error('give exactly one of: file_base64 (with filename), text, or rows');
  const pay_date = optDate(a.pay_date, 'pay_date');
  let r;
  if (a.text) r = await importBatch([], { text: String(a.text), pay_date });
  else if (a.rows) r = await importBatch([rowsToFile(a.rows)], { pay_date });
  else {
    if (!/\.(xlsx|xls|csv|pdf|eml|txt)$/i.test(String(a.filename || ''))) throw new Error('filename is required and must end in .xlsx, .xls, .csv, .pdf, .eml or .txt');
    r = await importBatch([{ originalname: a.filename, buffer: fileBuffer(a.file_base64) }], { pay_date });
  }
  const out = importResult(r);
  if (!r.results.length && r.skipped.some(s => /no stub or session list/.test(s.reason))) out.next_step = 'No session lines were found. Each line must end in its date ("Sensory Gym 5:45 PM 4/16/2026"). For a table in another layout, send it as rows: [{ group, time, date }].';
  return out;
}

// ── Payments 2.0 results: paid / unpaid / missing ──────────────────────────
async function matchResults(a, data) {
  const limit = Math.min(a.limit || 100, 500);
  const pay_date = optDate(a.pay_date, 'pay_date'), from = optDate(a.date_from, 'date_from'), to = optDate(a.date_to, 'date_to');
  const inRange = d => (!from || d >= from) && (!to || d <= to);
  const [{ ledger, ecw, ecwByRitz }, sum, items, aside, review] = await Promise.all([data(), S.summary(), D.loadItems(), S.getSetAside(), S.reviewQueue()]);
  const payday = new Map(ledger.paydays.map(p => [p.id, p]));
  const rowById = new Map(ledger.rows.map(r => [r.id, r]));
  const reviewById = new Map(review.map(r => [r.id, r]));
  if (pay_date && !ledger.paydays.some(p => p.pay_date === pay_date)) throw new Error(`nothing is on file for payday ${pay_date}; payments_status lists the paydays`);

  const lines = items.filter(i => inRange(i.session_date) && (!pay_date || payday.get(i.payday_id)?.pay_date === pay_date))
    .sort((x, y) => String(y.session_date).localeCompare(String(x.session_date)));
  const lineOut = i => ({ line_id: i.id, line: i.raw_line || i.billing_name_raw, date: i.session_date, amount: dollars(i.amount_cents), pay_date: payday.get(i.payday_id)?.pay_date || null });
  const sessionOut = r => ({ session_id: r.id, date: r.date, time: r.time, group: r.group_name || r.group, billing_name: r.billing_name, amount: dollars(r.amount_cents), locked_at: r.locked_at, ecw_status: ecwByRitz.get(r.id)?.status || null, days_waiting: r.days_waiting });
  const list = (rows, map) => ({ count: rows.length, amount: dollars(rows.reduce((t, r) => t + (r.amount_cents || 0), 0)), shown: Math.min(rows.length, limit), items: rows.slice(0, limit).map(map) });
  const sessions = st => ledger.rows.filter(r => r.status === st && inRange(r.date));

  return {
    filter: { pay_date, date_from: from, date_to: to },
    paid: list(lines.filter(i => i.session_id), i => { const r = rowById.get(i.session_id); return { ...lineOut(i), matched: i.match_status, session_id: i.session_id, group: r?.group_name || r?.group || null, time: r?.time || null }; }),
    // Not tied to one payday, so left out when a single payday is asked for.
    unpaid: pay_date ? undefined : {
      owed: list(sessions('owed'), sessionOut),
      waiting_on_lock: list(sessions('needs_action'), sessionOut),
      no_note_and_not_locked: list(sessions('not_run'), sessionOut),
      billed_in_ecw_but_on_no_pay_list: (ecw.sessions || []).filter(e => e.status === 'unpaid' && inRange(e.date)).length,
    },
    missing: {
      lines_without_a_session: list(lines.filter(i => !i.session_id && !aside[i.id]), i => ({ ...lineOut(i),
        candidates: (reviewById.get(i.id)?.candidates || []).slice(0, 5).map(c => ({ session_id: c.session_id, group: c.group, time: c.time, status: c.status, already_paid_on: c.paid_on })) })),
      lines_set_aside: list(lines.filter(i => !i.session_id && aside[i.id]), i => ({ ...lineOut(i), reason: aside[i.id].reason })),
      paydays_missing_a_stub_or_list: (sum.slots || []).filter(s => !s.future && s.missing?.length && (!pay_date || s.pay_date === pay_date))
        .map(s => ({ pay_date: s.pay_date, period: `${s.period_start} to ${s.period_end}`, missing: s.missing })),
    },
    paydays: ledger.paydays.filter(p => !pay_date || p.pay_date === pay_date).slice(0, pay_date ? 1 : 12).map(p => {
      const c = sum.paydays.find(x => x.id === p.id) || {};
      return { pay_date: p.pay_date, status: p.status, gross: dollars(p.gross_cents), list_total: dollars(c.list_cents), lines: c.sessions ?? 0, unmatched: c.unmatched ?? 0 };
    }),
  };
}

// ── tool list ──────────────────────────────────────────────────────────────
const sessionId = { type: 'string', description: 'Ritzoini session id, from search_sessions or lock_queue' };
const why = { type: 'string', description: 'Why, in a few words. Saved in the activity log. No clinical details.' };
const ymd = d => ({ type: 'string', description: `${d}YYYY-MM-DD` });
const importSummary = (what, out) => {
  const f = out?.results?.find(r => ['stub', 'list'].includes(r.outcome));
  return f ? `filed ${what} for payday ${f.pay_date}` : `${what} not filed`;
};
const importDetails = out => (out ? { results: out.results.map(r => ({ kind: r.kind, outcome: r.outcome, pay_date: r.pay_date, lines: r.lines, auto_matched: r.auto_matched, needs_review: r.needs_review, message: r.message })), skipped: out.skipped } : {});

function operatorTools({ data }) {
  return [
    {
      name: 'get_session', title: 'One session, live', annotations: READ,
      description: "One session's current Ritzoini state straight from the database: status, ready to lock, locked, paid, whether it has a note, and whether the note went to Zoho. No note text.",
      inputSchema: { type: 'object', properties: { session_id: sessionId }, required: ['session_id'] },
      run: a => sessionState(a.session_id),
    },
    {
      name: 'zoho_sync_status', title: 'Zoho sync status', annotations: { ...READ, openWorldHint: true },
      description: `Completed sessions whose note is not in Zoho, with the reason, plus the note delivery setting and the last group sync. The scheduled sync only retries the last ${AUTO_POST_DAYS} days; older ones need repost_zoho_note. With session_id, checks that one session in Zoho live: record found, has a note, approved, locked. extension_login says whether the eCW extension is signed in and when it last reported. No note text.`,
      inputSchema: { type: 'object', properties: { session_id: sessionId, days_back: { type: 'integer', minimum: 1, maximum: 730, description: 'Default 90' } } },
      run: zohoStatus,
    },
    {
      name: 'update_session', title: "Change a session's status or lock flags", annotations: { ...WRITE, openWorldHint: true },
      description: "Changes a session's status, Ready to Lock and/or Locked; give only what should change. To fix a cancelled session still marked Ready to Lock: if it really was cancelled send ready_to_lock: false; if it did happen send status: \"completed\". Setting cancelled or skipped clears Ready to Lock. Setting scheduled on a session whose time has passed lets it complete by itself. Setting completed sends the session's note to Zoho (groups with AI notes get one written if there is none). locked changes the lock in Zoho too, and does NOT lock anything in eCW: only set it true once eCW shows the visit locked. Marking ready_to_lock true makes the eCW extension lock the visit in eCW on its next run. A status change never moves notes or adds a replacement session; the Group page's Cancel does that.",
      inputSchema: { type: 'object', required: ['session_id'], properties: {
        session_id: sessionId, status: { type: 'string', enum: ['scheduled', 'completed', 'cancelled', 'skipped'] },
        ready_to_lock: { type: 'boolean' }, locked: { type: 'boolean' }, reason: why } },
      run: updateSession,
      write: { area: 'locking', action: 'update_session', describe: (a, out) => ({
        summary: out ? `${out.changed ? 'Changed' : 'No change to'} ${label(out.session)}${out.changed ? `: ${FLAGS.filter(k => out.before[k] !== out.after[k]).map(k => `${k} ${out.before[k]} → ${out.after[k]}`).join(', ')}` : ''}` : 'Session update failed',
        details: { session_id: a.session_id, asked: flagsOf(a), reason: a.reason, before: out?.before, after: out?.after, sessions: out && [logRef(out.session)] } }) },
    },
    {
      name: 'repost_zoho_note', title: "Post a session's note to Zoho", annotations: { ...WRITE, openWorldHint: true },
      description: "Sends one session's existing Ritzoini note to its Zoho record now, at any age and whether or not it was sent before. It replaces the note text currently in Zoho. Refused if the Zoho record is locked, no Zoho record exists for that group and date, the session has no note, or it was cancelled.",
      inputSchema: { type: 'object', required: ['session_id'], properties: { session_id: sessionId, reason: why } },
      run: repostNote,
      write: { area: 'zoho', action: 'repost_note', describe: (a, out) => ({
        summary: out ? `${out.reposted ? 'Reposted' : 'Posted'} note to Zoho: ${label(out.session)}` : 'Zoho repost failed',
        details: { session_id: a.session_id, reason: a.reason, zoho_occurrence_id: out?.session.zoho_occurrence_id, sessions: out && [logRef(out.session)] } }) },
    },
    {
      name: 'upload_pay_stub', title: 'Upload a pay stub', annotations: FILE,
      description: 'Files a pay stub in Payments 2.0: either the PDF (pdf_base64) or its figures (pay_date and gross, ideally with the pay period). A session list printed on the PDF is filed too. Sending the same stub again changes nothing; a different gross for a payday that already has a stub is refused.',
      inputSchema: { type: 'object', properties: {
        pdf_base64: { type: 'string', description: 'The PDF file, base64' }, filename: { type: 'string' },
        pay_date: ymd('Without a PDF: the pay date, '), gross: { type: 'number', description: "Without a PDF: this period's gross pay in dollars, e.g. 1650.00" },
        period_start: ymd(''), period_end: ymd(''), hours: { type: 'number' } } },
      run: uploadStub,
      write: { area: 'payments', action: 'upload_stub', describe: (a, out) => ({ summary: importSummary('pay stub', out), details: { source: a.pdf_base64 ? 'pdf' : 'data', filename: a.filename, ...importDetails(out) } }) },
    },
    {
      name: 'upload_paid_sessions', title: "Upload the office's paid-session list", annotations: FILE,
      description: "Files the billing office's list of paid sessions in Payments 2.0 and matches it to sessions. Give exactly one of: file_base64 with filename (the email attachment or the .eml), text (the list pasted from the email, each line ending in its date), or rows (a table you have already read). Sessions already on a payday are skipped, so re-sending is harmless. If the outcome is needs_date nothing was filed: call again with pay_date. Amounts come from Ritzoini's pay rates, not from the list.",
      inputSchema: { type: 'object', properties: {
        file_base64: { type: 'string', description: '.xlsx, .xls, .csv, .pdf, .eml or .txt, base64' }, filename: { type: 'string', description: 'Required with file_base64, with its extension' },
        text: { type: 'string', description: 'One session per line, e.g. "Sensory Gym 5:45 PM 4/16/2026"' },
        rows: { type: 'array', items: { type: 'object', required: ['group', 'date'], properties: { group: { type: 'string', description: 'Name exactly as the office wrote it' }, time: { type: 'string', description: 'e.g. "5:45 PM"' }, date: ymd('Session date, ') } } },
        pay_date: ymd('The payday the list belongs to, if known, ') } },
      run: uploadPaidList,
      write: { area: 'payments', action: 'upload_list', describe: (a, out) => ({ summary: importSummary('paid-session list', out), details: { source: a.file_base64 ? 'file' : a.rows ? 'rows' : 'text', filename: a.filename, asked_pay_date: a.pay_date, ...importDetails(out) } }) },
    },
    {
      name: 'payment_match_results', title: 'Payment match results', annotations: READ,
      description: 'Payments 2.0 results. paid: pay-list lines matched to a session. unpaid: sessions owed (locked over 7 days ago, on no payday), waiting on a lock, or with no note. missing: pay-list lines that match no session (with candidates) and paydays with no stub or list. Filter by one payday (leaves out unpaid) or by session date.',
      inputSchema: { type: 'object', properties: { pay_date: ymd('One payday, '), date_from: ymd('Session date from, '), date_to: ymd('Session date to, '), limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Most items per list, default 100' } } },
      run: a => matchResults(a, data),
    },
  ];
}

module.exports = { operatorTools, importResult, MCP_USER };
