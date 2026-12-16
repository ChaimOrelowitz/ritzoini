// MCP operator tools test — the real connector, session handler and Payments 2.0
// importer against an in-memory database and a fake Zoho. Nothing here reaches
// Supabase, Zoho, Anthropic or email.
//
// Run: node --test test/mcpOperator.test.js

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const PDFDocument = require('pdfkit');
const XLSX = require('xlsx');

const SECRET = 's'.repeat(40);
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOTE = 'CLINICAL NOTE TEXT';
let db, zoho, generated, nextId;

// Just enough of the Supabase query builder for the code under test.
function table(name) {
  const filters = []; let op = 'select', payload, one = false, opts = {}, rng = null, lim = null;
  const rows = () => (db[name] ||= []);
  const withGroup = r => (name === 'sessions' ? { ...r, group: db.groups.find(g => g.id === r.group_id) || null } : r);
  const run = () => {
    if (op === 'insert' || op === 'upsert') {
      const added = [].concat(payload).map(r => ({ id: r.id || `row-${nextId++}`, ...r }));
      for (const r of added) { const at = op === 'upsert' && r.key ? rows().findIndex(x => x.key === r.key) : -1; if (at >= 0) rows()[at] = r; else rows().push(r); }
      return { data: one ? added[0] : added, error: null };
    }
    let hit = rows().filter(r => filters.every(f => f(r)));
    if (op === 'update') hit.forEach(r => Object.assign(r, payload));
    if (rng) hit = hit.slice(rng[0], rng[1] + 1);
    if (lim != null) hit = hit.slice(0, lim);
    const data = structuredClone(hit.map(withGroup));
    if (opts.head) return { count: hit.length, error: null };
    return one ? { data: data[0] || null, error: null } : { data, count: data.length, error: null };
  };
  const q = {
    select: (_c, o) => { opts = o || {}; return q; }, insert: p => { op = 'insert'; payload = p; return q; }, upsert: p => { op = 'upsert'; payload = p; return q; },
    update: p => { op = 'update'; payload = p; return q; },
    eq: (c, v) => { filters.push(r => r[c] === v); return q; }, neq: (c, v) => { filters.push(r => r[c] !== v); return q; },
    is: (c, v) => { filters.push(r => (r[c] ?? null) === v); return q; }, in: (c, v) => { filters.push(r => v.includes(r[c])); return q; },
    not: (c, o, v) => { if (o === 'is') filters.push(r => (r[c] ?? null) !== v); return q; },
    gte: (c, v) => { filters.push(r => r[c] >= v); return q; }, lt: (c, v) => { filters.push(r => r[c] < v); return q; },
    order: () => q, or: () => q, limit: n => { lim = n; return q; }, range: (a, b) => { rng = [a, b]; return q; },
    single: () => { one = true; return q; }, maybeSingle: () => { one = true; return q; },
    then: (ok, no) => Promise.resolve().then(run).then(ok, no),
  };
  return q;
}
const stub = (rel, exports) => { const f = require.resolve(path.join('..', rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };

stub('db/supabase', { from: table, storage: { from: () => ({ upload: async () => ({ error: null }) }) } });
stub('utils/mailer', { sendSoapNoteEmail: async () => { throw new Error('no email in tests'); } });
stub('utils/noteGenerator', { generateSessionNote: async () => { generated++; return 'GENERATED'; } });
stub('utils/zohoCrm', {
  setOccurrenceLock: async (id, locked) => { zoho.locks.push([id, locked]); },
  postSoapNoteToZoho: async id => {
    if (zoho.fail) throw new Error(zoho.fail);
    zoho.posts.push(id);
    Object.assign(db.sessions.find(s => s.id === id), { zoho_posted: true, zoho_posted_at: new Date().toISOString(), zoho_note_id: 'occ1' });
  },
  zohoSessionState: async () => ({ occurrence_found: true, has_note: true, approved: true, locked: false }),
});

process.env.MCP_SECRET = SECRET;
process.env.ECW_INGEST_KEY = 'k'.repeat(32);
const express = require('express');
const app = express(); app.use('/mcp', express.json({ limit: '30mb' }), require('../routes/mcp'));
app.use('/api/ecw-lock', express.json(), require('../routes/ecwLock'));
let srv, base;
const rpc = async (method, params, secret = SECRET, bearer = false) => {
  const r = await fetch(`${base}/mcp${bearer ? '' : `/${secret}`}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: r.status, body: await r.json() };
};
const call = async (name, args = {}) => {
  const { body } = await rpc('tools/call', { name, arguments: args });
  assert.ok(!JSON.stringify(body).includes(NOTE), `${name} must not return note text`);
  return body.result.isError ? { error: body.result.content[0].text } : body.result.structuredContent;
};
const S = n => db.sessions.find(s => s.id === uuid(n));
const log = () => db.activity_log.filter(e => e.user_email === 'mcp@api' && e.details.tool);

before(() => new Promise(r => { console.log = () => {}; console.error = () => {}; srv = app.listen(0, () => { base = `http://127.0.0.1:${srv.address().port}`; r(); }); }));
after(() => srv.close());
beforeEach(() => {
  zoho = { posts: [], locks: [], fail: null }; generated = 0; nextId = 1;
  const s = (n, date, x = {}) => ({ id: uuid(n), group_id: 'g1', session_number: n, session_date: date, ecw_time: '17:45:00', status: 'completed', ready_to_lock: false, locked: false, paid: false, zoho_posted: false, zoho_note_id: null, soap_note: NOTE, notes: NOTE, ...x });
  db = {
    groups: [{ id: 'g1', group_name: 'Sensory Gym', internal_name: 'SG', name: 'SG', billing_name: 'Sensory Gym', status: 'active', ai_notes: true, zoho_session_id: 'z1', default_duration: 45 }],
    sessions: [
      s(1, '2026-04-16'),
      s(2, '2026-04-23', { status: 'cancelled', ready_to_lock: true, zoho_note_id: 'occ1', zoho_posted: true }),
      s(3, '2026-04-30', { locked: true, zoho_note_id: 'occ3' }),
      s(4, '2026-05-07', { soap_note: null, notes: null }),
    ],
    pay_rates: [{ id: 'r', effective_date: '2026-01-01', amount_cents: 5500 }],
    activity_log: [], paydays: [], payday_items: [], group_aliases: [], app_config: [], zoho_groups: [],
  };
});

test('one key, by link or Bearer header; anything else is refused', async () => {
  assert.equal((await rpc('tools/list', {}, 'x'.repeat(40))).status, 401);
  const { body } = await rpc('tools/list', {}, SECRET, true);
  const names = body.result.tools.map(t => t.name);
  for (const n of ['get_session', 'zoho_sync_status', 'update_session', 'repost_zoho_note', 'upload_pay_stub', 'upload_paid_sessions', 'payment_match_results']) assert.ok(names.includes(n), n);
  assert.equal(body.result.tools.find(t => t.name === 'update_session').annotations.readOnlyHint, false);
});

test('cancelled session still Ready to Lock: the flag can be cleared, and it is logged', async () => {
  const r = await call('update_session', { session_id: uuid(2), ready_to_lock: false, reason: 'was cancelled' });
  assert.equal(r.changed, true);
  assert.deepEqual(r.after, { status: 'cancelled', ready_to_lock: false, locked: false });
  assert.equal(S(2).ready_to_lock, false);
  assert.equal(log().length, 1);
  assert.deepEqual([log()[0].details.ok, log()[0].details.reason, log()[0].details.before.ready_to_lock], [true, 'was cancelled', true]);
});

test('a cancelled session that did happen: completed keeps its note (never regenerated) and posts it', async () => {
  const r = await call('update_session', { session_id: uuid(2), status: 'completed' });
  assert.deepEqual(r.after, { status: 'completed', ready_to_lock: true, locked: false });
  assert.equal(S(2).soap_note, NOTE);
  assert.equal(generated, 0);
  assert.deepEqual(zoho.posts, [uuid(2)]);
});

test('cancelling clears Ready to Lock and leaves every note where it was', async () => {
  S(1).ready_to_lock = true;
  const r = await call('update_session', { session_id: uuid(1), status: 'cancelled' });
  assert.deepEqual(r.after, { status: 'cancelled', ready_to_lock: false, locked: false });
  assert.equal(S(1).soap_note, NOTE);
  assert.equal(db.sessions.length, 4);
});

test('scheduled hands the status back to the automatic rules', async () => {
  await call('update_session', { session_id: uuid(2), status: 'scheduled', ready_to_lock: false });
  assert.deepEqual([S(2).status, S(2).status_manual_override, S(2).ready_to_lock], ['scheduled', false, false]);
});

test('refused changes write nothing and are logged as failed', async () => {
  assert.match((await call('update_session', { session_id: uuid(2), locked: true })).error, /cancelled/);
  assert.match((await call('update_session', { session_id: uuid(3), status: 'cancelled' })).error, /locked or paid/);
  assert.match((await call('update_session', { session_id: uuid(1), status: 'paid' })).error, /status must be/);
  assert.match((await call('update_session', { session_id: uuid(1), ready_to_lock: 'no' })).error, /true or false/);
  assert.match((await call('update_session', { session_id: uuid(1) })).error, /nothing to change/);
  assert.match((await call('update_session', { session_id: uuid(99), locked: true })).error, /not found/);
  assert.equal(S(3).status, 'completed');
  assert.deepEqual(log().map(e => e.details.ok), Array(6).fill(false));
});

test('locking updates Zoho the way the Locked checkbox does', async () => {
  S(1).zoho_note_id = 'occ9';
  await call('update_session', { session_id: uuid(1), locked: true });
  assert.ok(S(1).locked && S(1).locked_at);
  assert.deepEqual(zoho.locks, [['occ9', true]]);
});

test('repost works at any age; failures are reported and logged', async () => {
  const r = await call('repost_zoho_note', { session_id: uuid(1) });
  assert.equal(r.posted, true); assert.equal(r.warning, undefined);
  assert.deepEqual(zoho.posts, [uuid(1)]);
  assert.match((await call('repost_zoho_note', { session_id: uuid(4) })).error, /no note/);
  assert.match((await call('repost_zoho_note', { session_id: uuid(2) })).error, /cancelled/);
  zoho.fail = 'Occurrence occ1 is locked in Zoho; not overwriting';
  assert.match((await call('repost_zoho_note', { session_id: uuid(1) })).error, /locked in Zoho/);
  assert.deepEqual(log().map(e => [e.action, e.details.ok]), [['repost_note', true], ['repost_note', false], ['repost_note', false], ['repost_note', false]]);
});

test('zoho_sync_status separates what the sync will retry from what needs a repost', async () => {
  const r = await call('zoho_sync_status', { days_back: 730 });
  const old = r.note_not_in_zoho.find(x => x.session_id === uuid(1));
  assert.equal(old.retried_automatically, false); assert.equal(old.next_step, 'use repost_zoho_note');
  assert.deepEqual(r.no_note_written.map(x => x.session_id), [uuid(4)]);
});

test('pay stub: PDF or figures, same stub twice is harmless', async () => {
  const pdf = await new Promise(res => { const d = new PDFDocument(), c = []; d.on('data', x => c.push(x)); d.on('end', () => res(Buffer.concat(c)));
    for (const l of ['RTG ASSOCIATES', 'Pay Date: 04/30/2026', 'Pay Period: 04/05/2026 - 04/18/2026', 'Gross Pay 55.00', 'Net Pay 50.00']) d.text(l); d.end(); });
  const a = await call('upload_pay_stub', { pdf_base64: pdf.toString('base64') });
  assert.deepEqual([a.filed, a.results[0].pay_date, a.results[0].gross], [true, '2026-04-30', 55]);
  const again = await call('upload_pay_stub', { pay_date: '2026-04-30', gross: 55 });
  assert.equal(again.filed, false); assert.match(again.skipped[0].reason, /already has this stub/);
  const b = await call('upload_pay_stub', { pay_date: '2026-05-14', gross: 110.5, period_start: '2026-04-19', period_end: '2026-05-02' });
  assert.equal(b.filed, true); assert.equal(db.paydays.find(p => p.pay_date === '2026-05-14').gross_cents, 11050);
  assert.match((await call('upload_pay_stub', { pay_date: '2026-02-30', gross: 5 })).error, /real date/);
  assert.match((await call('upload_pay_stub', { pdf_base64: Buffer.from('hello').toString('base64') })).error, /not a PDF/);
  assert.ok(!JSON.stringify(log()).includes(pdf.toString('base64').slice(0, 60)), 'file contents stay out of the log');
});

test('paid-session list: rows, text and spreadsheet match sessions; results read back', async () => {
  const r = await call('upload_paid_sessions', { pay_date: '2026-04-30', rows: [{ group: 'Sensory Gym', time: '5:45 PM', date: '2026-04-16' }, { group: 'Payments Received Group', date: '2026-04-17' }] });
  assert.deepEqual([r.results[0].lines, r.results[0].auto_matched, r.results[0].needs_review], [2, 1, 1]);
  assert.equal(S(1).paid, true);

  const t = await call('upload_paid_sessions', { pay_date: '2026-05-14', text: 'Sensory Gym 5:45 PM 4/30/2026' });
  assert.equal(t.results[0].auto_matched, 1);

  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Group Name', 'Date'], ['Sensory Gym 5:45 PM', '5/7/2026']]), 'a');
  const x = await call('upload_paid_sessions', { pay_date: '2026-05-14', filename: 'list.xlsx', file_base64: XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }) });
  assert.equal(x.results[0].lines, 1);

  const m = await call('payment_match_results', { pay_date: '2026-04-30' });
  assert.equal(m.paid.count, 1); assert.equal(m.paid.items[0].session_id, uuid(1));
  assert.equal(m.missing.lines_without_a_session.count, 1);
  assert.equal(m.unpaid, undefined);
  assert.match((await call('payment_match_results', { pay_date: '2020-01-02' })).error, /nothing is on file/);
});

test('a list with no certain payday is held, not filed', async () => {
  const r = await call('upload_paid_sessions', { text: 'Sensory Gym 5:45 PM 4/16/2026' });
  assert.equal(r.filed, false); assert.equal(r.results[0].outcome, 'needs_date'); assert.match(r.next_step, /pay_date/);
  assert.equal(db.payday_items.length, 0);
  assert.match((await call('upload_paid_sessions', { text: 'a', rows: [{ group: 'b', date: '2026-04-16' }] })).error, /exactly one/);
  assert.match((await call('upload_paid_sessions', { rows: [{ group: '', date: '2026-04-16' }] })).error, /rows\[0\]/);
});

test('import_pay_email still files an email as received', async () => {
  const r = await call('import_pay_email', { subject: 'Payroll 4/30/2026', sent_date: '2026-04-28', pay_date: '2026-04-30', body: 'Hi,\nSensory Gym 5:45 PM 4/16/2026\nThanks' });
  assert.equal(r.results[0].auto_matched, 1);
  assert.equal(log()[0].action, 'import');
});

test('lock_queue lists the cancelled-but-flagged session apart, with its id', async () => {
  S(1).ready_to_lock = true;
  const r = await call('lock_queue');
  assert.ok(r, 'lock_queue answers');
  assert.deepEqual(r.cancelled_but_still_ready_to_lock.map(x => x.session_id), [uuid(2)]);
  assert.deepEqual(r.ready_to_lock_in_ritzoini_not_locked.map(x => x.session_id), [uuid(1)]);
});

const beat = async (body, key = process.env.ECW_INGEST_KEY) => (await fetch(`${base}/api/ecw-lock/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ecw-key': key }, body: JSON.stringify(body) })).status;
const age = (key, ms) => { const r = db.app_settings.find(x => x.key === key), v = JSON.parse(r.value); v.at = new Date(Date.now() - ms).toISOString(); r.value = JSON.stringify(v); };

test('heartbeat: needs the extension key and a known status, and stores only its own fields', async () => {
  assert.equal(await beat({ status: 'logged_in' }, 'x'.repeat(32)), 401);
  assert.equal(await beat({ status: 'fine' }), 400);
  assert.equal(await beat({ status: 'signed_out', last_login_attempt: 'soon' }), 400);
  assert.equal(db.app_settings, undefined);
  assert.equal(await beat({ status: 'locked_out_paused', last_login_attempt: '2026-12-15T10:00:00Z', last_error: 'e'.repeat(500), extension_version: '1.8.0', auto_sign_in: true, username: 'someone', password: 'hunter2' }), 200);
  assert.ok(!/someone|hunter2/.test(JSON.stringify(db)));
  assert.equal(JSON.parse(db.app_settings[0].value).last_error.length, 200);
});

test('heartbeat shows in lock_queue and in both forms of zoho_sync_status', async () => {
  assert.equal((await call('lock_queue')).ecw_data.extension_login.heartbeat_at, null);
  await beat({ status: 'otp_required', last_login_attempt: '2026-12-15T10:00:00Z', last_error: 'eCW is asking for a one-time code', extension_version: '1.8.0', auto_sign_in: true });
  for (const x of [(await call('lock_queue')).ecw_data.extension_login, (await call('zoho_sync_status')).extension_login, (await call('zoho_sync_status', { session_id: uuid(1) })).extension_login]) {
    assert.deepEqual([x.status, x.last_error, x.last_login_attempt, x.extension_version, x.auto_sign_in, x.heartbeat_late, x.minutes_ago],
      ['otp_required', 'eCW is asking for a one-time code', '2026-12-15T10:00:00.000Z', '1.8.0', true, false, 0]);
    assert.ok(Date.parse(x.heartbeat_at));
  }
});

test('a copy on another computer does not hide that the unattended PC went quiet', async () => {
  await beat({ status: 'logged_in', auto_sign_in: true });
  age('ecw_heartbeat_auto', 3 * 36e5);
  await beat({ status: 'no_tab', auto_sign_in: false });
  const x = (await call('lock_queue')).ecw_data.extension_login;
  assert.deepEqual([x.status, x.minutes_ago, x.heartbeat_late], ['logged_in', 180, true]);
  assert.match(x.note, /No heartbeat for 180 minutes/);
  age('ecw_heartbeat_auto', 8 * 864e5);
  assert.equal((await call('lock_queue')).ecw_data.extension_login.status, 'no_tab');
});
