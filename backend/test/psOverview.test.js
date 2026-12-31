// Peers pages: the 3-business-day rule, clients per peer, the weekly scorecard, and the
// routes against a small in-memory database. Run: node --test test/psOverview.test.js
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'test';
process.env.RESEND_API_KEY ||= 're_test';
process.env.AIRTABLE_SUPERVISOR_RECORD_ID = 'sup';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dueDate, daysLate, mondayOf } = require('../utils/businessDays');
const O = require('../utils/psOverview');

test('due by the end of the 3rd business day', () => {
  assert.equal(dueDate('2026-12-14'), '2026-12-17');
  assert.equal(dueDate('2026-12-16'), '2026-12-21');   // over a weekend
  assert.equal(dueDate('2026-12-20'), '2026-12-23');   // held on Sunday
  assert.equal(dueDate('2026-12-23'), '2026-12-29');   // Christmas and a weekend
  assert.equal(dueDate('2026-12-31'), '2027-01-06');   // New Year's Day
  assert.equal(daysLate('2026-12-17', '2026-12-29'), 7);
  assert.equal(daysLate('2026-12-18', '2026-12-19'), 0);   // Saturday isn't a day late
  assert.equal(mondayOf('2026-12-20'), '2026-12-14');
  assert.equal(mondayOf('2026-12-14'), '2026-12-14');
});

test('signature day and diagnoses', () => {
  assert.deepEqual(O.signedDates('x Electronically Signed by Sample Peer, NYCPS on 12/18/2026 at 9:00 AM'), { first: '2026-12-18', last: '2026-12-18' });
  assert.equal(O.signedDates('no signature 12/18/2026'), null);
  assert.deepEqual(O.diagnoses('F90.2 - ADHD, combined type F34.1 - Dysthymic disorder'), ['F90.2 ADHD, combined type', 'F34.1 Dysthymic disorder']);
});

const periods = [
  { peer_airtable_id: 'p1', peer_name: 'Bell, Marcus', entered_on: '2026-01-01', left_on: null },
  { peer_airtable_id: 'p2', peer_name: 'Bell, Markus', entered_on: '2026-01-01', left_on: null },
  { peer_airtable_id: 'p3', peer_name: 'Gone, Peer', entered_on: '2026-01-01', left_on: '2026-12-15' },
  { peer_airtable_id: 'p4', peer_name: 'Spelled, Odd', entered_on: '2026-01-01', left_on: null },
];
let seq = 0;
const row = o => ({ id: `r${++seq}`, eid: `e${seq}`, version: 1, pid: 'c1', peer_name: 'Bell, Marcus, NYCPS', patient_name: 'Hart, Owen',
  visit_date: '12/14/2026', status: 'signed', reopen_reason: null, actioned_at: '2026-12-18T15:00:00Z', ...o });

test('near spellings are never merged', () => {
  const m = O.peerMatcher(periods, { p4: 'Spelt, Odd, CRPA' });
  assert.equal(m('Bell, Marcus, NYCPS'), 'p1');
  assert.equal(m('Bell, Markus, CRPA'), 'p2');
  assert.equal(m('Bell, Marcos'), null);
  assert.equal(m('Spelt, Odd, CRPA'), 'p4');   // the calendar linked to that peer
});

test('clients per peer', () => {
  const rows = [row({ visit_date: '12/01/2026', age: '23', dx: 'F32.1 - Old' }), row({ visit_date: '12/20/2026', age: '24', dx: 'F41.1 - Anxiety', status: 'pending' }),
    row({ peer_name: 'Nobody, Known' })];
  const out = O.peerClients(rows, periods);
  assert.equal(out.peers.p1.to_review, 1);
  assert.deepEqual(out.peers.p1.clients, [{ pid: 'c1', name: 'Hart, Owen', last_seen: '2026-12-20', notes: 2, age: '24', dx: ['F41.1 Anxiety'] }]);
  assert.deepEqual(out.unmatched, [{ name: 'Nobody, Known', notes: 1 }]);
});

test('weekly scorecard', () => {
  const on = row({}), late = row({ visit_date: '12/15/2026' }), again = { eid: 'k', visit_date: '12/16/2026' };
  const k1 = row({ ...again, status: 'superseded', reopen_reason: 'fix' }), k2 = row({ ...again, version: 2, status: 'pending', actioned_at: null });
  const left = row({ peer_name: 'Gone, Peer', visit_date: '12/16/2026' }), noDate = row({}), crm = row({ eid: 'crm:9' });
  const lateSign = row({ actioned_at: '2026-12-23T15:00:00Z' });
  const rows = [on, late, k1, k2, left, noDate, crm, lateSign];
  const d = x => ({ first: x, last: x });
  const signed = new Map([[on.id, d('2026-12-17')], [late.id, d('2026-12-19')], [k1.id, d('2026-12-18')], [k2.id, d('2026-12-22')],
    [left.id, d('2026-12-16')], [noDate.id, null], [crm.id, d('2026-12-29')], [lateSign.id, d('2026-12-16')]]);
  const missing = [{ peer_airtable_id: 'p1', client: 'Quinn, Nora', date: '2026-12-17', state: 'open', due: '2026-12-22', late: true, days_late: 4 },
    { peer_airtable_id: 'p1', client: 'Quinn, Nora', date: '2026-12-29', state: 'open', due: '2027-01-04', late: false, days_late: 0 },
    { peer_airtable_id: 'p1', client: 'Quinn, Nora', date: '2026-12-17', state: 'sent_back', due: '2026-12-22', late: true, days_late: 4 }];
  const out = O.numbers({ rows, periods, signed, missing, missingSince: '2026-12-01', today: '2026-12-30' });
  const w = out.weeks.find(x => x.week === '2026-12-14');
  assert.deepEqual(w.total, { notes: 6, on_time: 3, late: 1, unsigned: 1, no_date: 1, kicked_back: 1, cosigned: 3, cosigned_late: 1, clients: 2 });
  assert.equal(w.peers.p3, undefined);                       // left on the 15th, session on the 16th
  assert.equal(w.unsigned_known, true);
  assert.equal(out.weeks.find(x => x.week === '2026-11-30').unsigned_known, false);
  assert.deepEqual(out.waiting, { total: 1, past_due: 1, no_date: 0, peers: { p1: 1 } });
  assert.equal(out.items.find(i => i.kind === 'late').days, 0);   // due Friday, signed Saturday
  for (const [kind, n] of [['late', 1], ['unsigned', 1], ['no_date', 1], ['kicked_back', 1], ['cosigned_late', 1]])
    assert.equal(out.items.filter(i => i.kind === kind).length, n, kind);
});

test('many notes signed on one day are flagged, not hidden', () => {
  const rows = ['14', '15', '16', '17', '18'].map(d => row({ visit_date: `12/${d}/2026` }));
  const signed = new Map(rows.map(r => [r.id, { first: '2026-12-29', last: '2026-12-29' }]));
  const out = O.numbers({ rows, periods, signed, missing: null, today: '2026-12-30' });
  assert.deepEqual(out.batches, [{ peer: 'p1', signed: '2026-12-29', notes: 5, late: 5, from: '2026-12-14', to: '2026-12-18' }]);
  assert.equal(out.weeks[2].total.late, 5);
  assert.equal(out.weeks[2].unsigned_known, false);
});

// ── routes ───────────────────────────────────────────────────────
const supabase = require('../db/supabase');
const db = { ps_notes: [], ps_caseload_periods: periods.map(p => ({ ...p, supervisor_airtable_id: 'sup' })), activity_log: [], app_settings: [], portal_capture_templates: [],
  profiles: [{ id: 'admin', role: 'admin' }, { id: 'sup', role: 'supervisor' }, { id: 'co', role: 'supervisor', ps_cosign: true }, { id: 'pay', role: 'supervisor', ps_payroll_only: true }] };
function from(table) {
  let rows = db[table].map(r => ({ ...r })), head = false, single = false, insert = null;
  const q = {
    select(_c, o) { head = o?.head; return q; }, eq(k, v) { rows = rows.filter(r => String(r[k]) === String(v)); return q; },
    in(k, v) { rows = rows.filter(r => v.includes(r[k])); return q; }, is(k, v) { rows = rows.filter(r => (r[k] ?? null) === v); return q; },
    or(f) { q.or.last = f; const term = f.match(/ilike\.%(.*?)%/)[1].toLowerCase(); rows = rows.filter(r => [r.patient_name, r.peer_name, r.note_data?.fullNoteText].some(x => String(x || '').toLowerCase().includes(term))); return q; },
    order(k, o) { rows.sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (o?.ascending === false ? -1 : 1)); return q; },
    range(a, b) { rows = rows.slice(a, b + 1); return q; }, limit(n) { rows = rows.slice(0, n); return q; },
    single() { single = true; return q; }, maybeSingle() { single = true; return q; },
    insert(r) { insert = r; return q; },
    then(ok, no) {
      if (insert) { db[table].push({ id: db[table].length + 1, at: `2026-12-30T00:00:0${db[table].length}Z`, ...insert }); return Promise.resolve({ error: null }).then(ok, no); }
      const flat = rows.map(r => ({ ...r, text: r.note_data?.fullNoteText, age: r.note_data?.age, dx: r.note_data?.diagnosis }));
      return Promise.resolve(head ? { count: rows.length, error: null } : { data: single ? flat[0] || null : flat, error: null }).then(ok, no);
    },
  };
  return q;
}
let server, base;
before(async () => {
  Object.defineProperty(supabase, 'from', { value: from, configurable: true });
  Object.defineProperty(supabase, 'auth', { value: { getUser: async t => ({ data: { user: { id: t, email: `${t}@example.com` } }, error: null }) }, configurable: true });
  const app = require('express')();
  app.use(require('express').json());
  app.use('/api/ps', require('../routes/peerSupervision'));
  app.use('/api/ps/overview', require('../routes/psOverview'));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://localhost:${server.address().port}/api/ps/overview`;
});
after(() => server.close());
const call = async (who, path, body) => {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${who}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const us = back => { const { addDays } = require('../utils/businessDays'); return O.usOf(addDays(require('../utils/workHours').nyDate(new Date()), -back)); };

test('only co-sign access gets in', async () => {
  for (const path of ['/counts', '/peers', '/notes?peer=p1', '/clients/c1', '/search?q=x', '/numbers', '/stuck']) {
    assert.equal((await call('sup', path)).status, 403, path);
    assert.equal((await call('pay', path)).status, 403, path);
    assert.equal((await call('co', path)).status, 200, path);
  }
  assert.equal((await call('sup', '/stuck', { peer: 'x', said: 'y' })).status, 403);
});

test('notes, clients and search', async () => {
  const nd = t => ({ fullNoteText: `${t} Electronically Signed by A on ${us(4)}`, age: 24, diagnosis: 'F41.1 - Anxiety' });
  db.ps_notes = [row({ eid: 'a', visit_date: us(5), status: 'superseded', note_data: nd('went to the library'), ingested_at: '1' }),
    row({ eid: 'a', version: 2, visit_date: us(5), status: 'pending', ai_verdict: 'flagged', note_data: nd('went to the park'), ingested_at: '2' }),
    row({ eid: 'b', visit_date: us(3), peer_name: 'Bell, Markus', note_data: nd('cooking'), ingested_at: '3' })];
  assert.deepEqual((await call('admin', '/counts')).body, { for_me: 1 });
  const mine = (await call('admin', '/notes?peer=p1')).body.notes;
  assert.deepEqual(mine.map(n => [n.eid, n.version]), [['a', 2]]);
  const c = (await call('admin', '/clients/c1')).body;
  assert.deepEqual([c.age, c.dx, c.notes.map(n => [n.eid, n.peerId])], [24, ['F41.1 Anxiety'], [['b', 'p2'], ['a', 'p1']]]);
  assert.deepEqual((await call('admin', '/search?q=COOKING')).body.notes.map(n => n.eid), ['b']);
  assert.deepEqual((await call('admin', `/search?q=${encodeURIComponent('park),status.eq.(x')}`)).status, 200);
  assert.deepEqual((await call('admin', '/search?q=park&status=signed')).body.notes, []);
  assert.equal((await call('admin', '/peers')).body.peers.p1.clients[0].notes, 1);
});

test('numbers still answer when InSync does not', async () => {
  const r = (await call('admin', '/numbers')).body;
  assert.ok(r.insync_error);
  assert.equal(r.weeks.length, 6);
  assert.equal(r.waiting.total, 1);
  assert.ok(r.weeks.every(w => !w.unsigned_known));
});

test('stuck list keeps the date and is never erased', async () => {
  assert.equal((await call('co', '/stuck', { peer: 'Bell, Marcus', said: '' })).status, 400);
  await call('co', '/stuck', { peer: 'Bell, Marcus', client: 'Hart, Owen', said: 'Will not go through' });
  let l = (await call('co', '/stuck')).body;
  assert.equal(l.length, 1); assert.equal(l[0].said, 'Will not go through'); assert.equal(l[0].done_at, null);
  await call('co', `/stuck/${l[0].id}/done`, {});
  l = (await call('co', '/stuck')).body;
  assert.ok(l[0].at && l[0].done_at);
});
