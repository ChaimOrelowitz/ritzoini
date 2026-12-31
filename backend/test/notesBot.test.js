// Notes bot API test — the real router against a fake database, InSync engine
// and mailer. Nothing here reaches InSync, Supabase, Anthropic or email.
//
// Run: node --test test/notesBot.test.js

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const KEY = 'k'.repeat(40);
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let notes, log, calls, settings, updateError;

// Just enough of the Supabase query builder for the calls the router makes.
function table(name) {
  const filters = []; let patch = null, head = false, single = false, range = null;
  const get = (r, c) => (c === 'ai_flags->review->>decision' ? r.ai_flags?.review?.decision : r[c]);
  const run = () => {
    if (name === 'app_settings') return { data: Object.entries(settings).map(([key, value]) => ({ key, value })), error: null };
    if (name !== 'ps_notes') return { data: [], error: null };
    const rows = notes.filter(r => filters.every(f => f(r)));
    if (patch) { if (updateError) return { error: { message: updateError } }; rows.forEach(r => Object.assign(r, patch)); return { data: null, error: null }; }
    if (head) return { count: rows.length, error: null };
    if (single) return { data: rows[0] ? structuredClone(rows[0]) : null, error: null };
    return { data: range ? rows.slice(range[0], range[1] + 1) : rows, count: rows.length, error: null };
  };
  const q = {
    select: (_c, o) => { head = !!o?.head; return q; }, update: p => { patch = p; return q; },
    eq: (c, v) => { filters.push(r => get(r, c) === v); return q; }, is: (c, v) => { filters.push(r => (get(r, c) ?? null) === v); return q; },
    in: (c, v) => { filters.push(r => name !== 'ps_notes' || v.includes(get(r, c))); return q; },
    order: () => q, range: (a, b) => { range = [a, b]; return q; }, maybeSingle: () => { single = true; return q; },
    then: (ok, no) => Promise.resolve(run()).then(ok, no),
  };
  return q;
}
const stub = (rel, exports) => { const f = require.resolve(path.join('..', rel)); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };

const engine = {
  login: async () => { calls.login++; },
  bulkSign: async list => { calls.sign.push(...list); return list[0].eid === 'rejected' ? { signed: 0, failed: 1 } : { signed: 1, failed: 0 }; },
  reopenNote: async a => { calls.reopen.push(a); return a.eid === 'billed' ? { ok: false, message: 'claim generated' } : { ok: true }; },
};
let releaseBatch = null, ingest = null;
stub('db/supabase', { from: table });
stub('utils/psEngine', { buildPsEngine: async () => engine });
stub('utils/psIngest', { ingestQueue: (...a) => ingest(...a), awaitingCount: async () => notes.filter(n => !n.ai_verdict).length });
stub('utils/psBatch', { isBatchRunning: () => false, runReviewBatch: async a => { calls.batch.push(a); if (releaseBatch) await releaseBatch; return { reviewed: 2, flagged: 1, clean: 1, remaining: 0 }; } });
stub('utils/reopenNotify', { sendReopenNotification: async a => { calls.mail.push(a); return { emailSent: true }; } });
stub('routes/peerSupervision', { composeSuggestedReopenMessage: (_m, review) => review?.reopen_message_to_peer || '' });
stub('utils/activityLog', { logActivity: async e => { log.push(e); }, plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}` });

const session = (peer_name, state, late, extra = {}) => ({ visit_id: 'v', eid: null, peer_airtable_id: 'rec', peer_name, client: 'Client, Sample', type: 'Peer', date: '2026-12-21', start_minutes: 780, state, hours: 99, due: '2026-12-24', late, days_late: late ? 4 : 0, ...extra });
stub('utils/peerNoteTimeliness', { getReport: async () => ({ checked_at: 'now', since: '2026-12-01', unlinked_calendars: [{ id: '9', name: 'Someone Else' }],
  sessions: [session('Alder, Ruth', 'not_started', true), session('Alder, Ruth', 'open', true, { date: '2026-12-18', start_minutes: 0 }), session('Birch, Sam', 'not_started', false), session('Birch, Sam', 'sent_back', true)],
  peers: [{ peer_name: 'Alder, Ruth', state: 'linked' }, { peer_name: 'Birch, Sam', state: 'linked' }, { peer_name: 'Cedar, Noah', state: 'not_visible' }] }) });
process.env.AIRTABLE_SUPERVISOR_RECORD_ID = 'sup';

process.env.NOTES_BOT_API_KEY = KEY;
const express = require('express');
const app = express(); app.use(express.json()); app.use('/b', require('../routes/notesBot'));
let srv, base;
const call = async (method, url, body, key = KEY) => {
  const r = await fetch(base + url, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const finished = async id => { for (let i = 0; i < 100; i++) { const { body } = await call('GET', `/jobs/${id}`); if (body.status !== 'running') return body; await new Promise(r => setTimeout(r, 5)); } throw new Error('job never finished'); };

const note = (n, eid, verdict, decision, extra = {}) => ({
  id: uuid(n), eid, pid: 'p' + n, version: 1, status: 'pending', ai_verdict: verdict, patient_name: 'Pt ' + n, peer_name: 'Peer', visit_date: '12/01/2026',
  ai_flags: { machine: [], review: decision ? { decision, issues: [], reopen_message_to_peer: decision === 'PASS' ? '' : 'Fix the response section.' } : null },
  note_data: { cosignId: 'C' + n, cosignReqId: 'R' + n, structuredText: 'secret text ' + n }, ...extra });

before(() => new Promise(r => { srv = app.listen(0, () => { base = `http://127.0.0.1:${srv.address().port}/b`; r(); }); }));
after(() => srv.close());
beforeEach(() => {
  log = []; calls = { login: 0, sign: [], reopen: [], mail: [], batch: [] }; settings = {}; updateError = null; releaseBatch = null;
  ingest = async () => ({ pulled: 3, new: 1, revised: 1, skipped: 1, cantLoad: 0 });
  delete process.env.NOTES_BOT_READ_ONLY; process.env.NOTES_BOT_API_KEY = KEY;
  notes = [note(1, 'clean1', 'clean', 'PASS'), note(2, 'flag1', 'flagged', 'REOPEN_TO_PEER'), note(3, 'wait1', null, null),
           note(4, 'err1', 'flagged', 'AI_REVIEW_ERROR'), note(5, 'rejected', 'clean', 'PASS'), note(6, 'billed', 'flagged', 'REOPEN_TO_PEER'),
           note(7, 'old', 'clean', 'PASS', { status: 'superseded' })];
});

test('key: missing, wrong and unset are refused; the description is public', async () => {
  assert.equal((await call('GET', '/notes', null, null)).status, 401);
  assert.equal((await call('GET', '/notes', null, 'x'.repeat(40))).status, 401);
  assert.equal((await call('POST', '/sign', { note_ids: [uuid(1)] }, 'nope')).status, 401);
  delete process.env.NOTES_BOT_API_KEY;
  assert.equal((await call('GET', '/notes')).status, 503);
  process.env.NOTES_BOT_API_KEY = 'short';
  assert.equal((await call('GET', '/notes', null, 'short')).status, 503);
  const r = await fetch(base + '/openapi.json'); assert.equal(r.status, 200);
  assert.equal(calls.sign.length, 0);
});

test('every documented operation exists', async () => {
  const spec = require('../docs/notesBotOpenapi');
  for (const [p, ops] of Object.entries(spec.paths)) for (const m of Object.keys(ops)) {
    const r = await call(m.toUpperCase(), p.replace('{id}', uuid(1)), m === 'post' ? { note_ids: 'bad', from: 'bad' } : undefined);
    assert.ok(!/No such endpoint/.test(r.body.error || ''), `${m} ${p}`);
  }
});

test('list has no note text; detail does', async () => {
  const l = await call('GET', '/notes?review=flagged');
  assert.equal(l.body.total, 3); assert.ok(!JSON.stringify(l.body).includes('secret text'));
  const d = await call('GET', `/notes/${uuid(2)}`);
  assert.equal(d.body.note_text, 'secret text 2'); assert.equal(d.body.suggested_reopen_reason, 'Fix the response section.');
  assert.equal((await call('GET', '/notes/nope')).status, 404);
});

test('sign: only clean, reviewed, current notes; ids come from our row; one rejection stays pending', async () => {
  const r = await call('POST', '/sign', { note_ids: [1, 2, 3, 4, 5, 7, 99].map(uuid) });
  assert.deepEqual(r.body.results.map(x => x.ok), [true, false, false, false, false, false, false]);
  assert.equal(r.body.signed, 1);
  assert.deepEqual(calls.sign, [{ eid: 'clean1', cosignId: 'C1', cosignReqId: 'R1' }, { eid: 'rejected', cosignId: 'C5', cosignReqId: 'R5' }]);
  assert.equal(calls.login, 1);
  assert.equal(notes[0].status, 'signed'); assert.equal(notes[4].status, 'pending');
  assert.equal(notes[0].ai_flags.human_review, undefined); assert.equal(notes[0].ai_flags.bot_action.action, 'signed');
  assert.equal(log[0].user.email, 'notes-bot@api');
});

test('sign: override signs a flagged note, never an unreviewed or failed one', async () => {
  const r = await call('POST', '/sign', { note_ids: [2, 3, 4].map(uuid), override_reason: 'Checked' });
  assert.deepEqual(r.body.results.map(x => x.ok), [true, false, false]);
  assert.equal(notes[1].ai_flags.bot_action.reason, 'Checked');
});

test('repeated and simultaneous signs act once', async () => {
  const rs = await Promise.all([1, 2, 3].map(() => call('POST', '/sign', { note_ids: [uuid(1), uuid(1)] })));
  assert.equal(rs.reduce((n, r) => n + r.body.signed, 0), 1); assert.equal(calls.sign.length, 1);
});

test('a save failure after InSync accepted is a warning, not a failure', async () => {
  updateError = 'db down';
  const r = await call('POST', '/sign', { note_ids: [uuid(1)] });
  assert.equal(r.body.results[0].ok, true); assert.match(r.body.results[0].warning, /Do not retry/);
});

test('reopen: suggested reason, blocked claim, email switch, missing reason', async () => {
  const r = await call('POST', '/reopen', { note_ids: [2, 6, 1].map(uuid) });
  assert.deepEqual(r.body.results.map(x => x.ok), [true, false, false]);
  assert.equal(calls.reopen[0].reason, 'Fix the response section.');
  assert.equal(notes[1].status, 'reopened'); assert.equal(notes[5].status, 'pending'); assert.equal(calls.mail.length, 1);
  settings.ps_reopen_email_enabled = 'false';
  const s = await call('POST', '/reopen', { note_ids: [uuid(1)], reason: 'Wrong date' });
  assert.equal(s.body.results[0].ok, true); assert.equal(s.body.results[0].email_sent, false); assert.equal(calls.mail.length, 1);
});

test('dry run changes nothing and must be a real boolean', async () => {
  const r = await call('POST', '/sign', { note_ids: [uuid(1), uuid(2)], dry_run: true });
  assert.deepEqual(r.body.results.map(x => x.ok), [true, false]);
  assert.equal((await call('POST', '/reopen', { note_ids: [uuid(2)], dry_run: true })).body.results[0].ok, true);
  assert.equal((await call('POST', '/sign', { note_ids: [uuid(1)], dry_run: 'true' })).status, 400);
  assert.deepEqual([calls.login, calls.sign.length, calls.reopen.length, log.length], [0, 0, 0, 0]);
});

test('read-only mode and bad input', async () => {
  for (const b of [{}, { note_ids: [] }, { note_ids: ['1 or 1'] }, { note_ids: Array.from({ length: 21 }, (_, i) => uuid(i)) }])
    assert.equal((await call('POST', '/sign', b)).status, 400);
  process.env.NOTES_BOT_READ_ONLY = 'on';
  assert.equal((await call('POST', '/sign', { note_ids: [uuid(1)] })).status, 403);
  assert.equal((await call('POST', '/reopen', { note_ids: [uuid(2)] })).status, 403);
  assert.equal((await call('GET', '/notes')).status, 200);
});

test('jobs: pull reports, one at a time, failed reviews can be retried, errors surface', async () => {
  const p = await call('POST', '/pull', { from: '2026-12-01' }); assert.equal(p.status, 202);
  assert.equal((await finished(p.body.job_id)).result.new, 1);
  assert.equal((await call('POST', '/pull', { from: '12/01/2026' })).status, 400);
  let go; releaseBatch = new Promise(r => { go = r; });
  const v = await call('POST', '/review', { note_ids: [uuid(4)] });
  assert.equal((await call('POST', '/pull')).status, 409);
  go(); assert.equal((await finished(v.body.job_id)).result.reviewed, 2);
  assert.equal(notes[3].ai_verdict, null); assert.deepEqual(calls.batch[0].ids, [uuid(4)]);
  ingest = async () => { throw new Error('InSync login failed'); };
  const f = await finished((await call('POST', '/pull')).body.job_id);
  assert.equal(f.status, 'failed'); assert.equal(f.error, 'InSync login failed');
});

test('late sessions: overdue apart from not due, and unchecked peers are named', async () => {
  assert.equal((await call('GET', '/late-sessions', null, null)).status, 401);
  const { status, body } = await call('GET', '/late-sessions');
  assert.equal(status, 200);
  assert.deepEqual(body.late.map(s => [s.peer, s.session_date, s.start_time, s.note, s.days_late]),
    [['Alder, Ruth', '2026-12-18', '12:00 AM', 'started, not submitted', 4], ['Alder, Ruth', '2026-12-21', '1:00 PM', 'no note started', 4]]);
  assert.equal(body.late_count, 2);
  assert.deepEqual([body.not_due_yet.length, body.other.length, body.complete], [1, 1, false]);
  assert.deepEqual(body.not_checked.map(p => p.peer), ['Cedar, Noah']);
  assert.ok(!JSON.stringify(body).includes('Someone Else'));
  const one = (await call('GET', '/late-sessions?peer=birch')).body;
  assert.deepEqual([one.late_count, one.not_due_yet.length, one.complete, one.peers_matched], [0, 1, true, 1]);
  assert.equal((await call('GET', '/late-sessions?peer=nobody')).body.peers_matched, 0);
  assert.equal(calls.login, 0);
});
