// What the Peers pages show about the notes already in ps_notes: who each peer is seeing,
// and the weekly scorecard. Pure functions; routes/psOverview.js does the reading.

const { normalizeName } = require('./portalMatch');
const { nyDate } = require('./workHours');
const { dueDate, daysLate, mondayOf, addDays } = require('./businessDays');

// '12/09/2026 …' → '2026-12-09'
function isoOf(us) {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(us || '');
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}
const usOf = iso => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };

// The signature line(s) at the foot of a note: first and last signing day, or null.
// A stored note was read before the co-sign, so these are the peer's own signatures.
function signedDates(text) {
  const days = [...String(text || '').matchAll(/Electronically\s+Signed\s+by\b[\s\S]{0,160}?\bon\s+(\d{1,2}\/\d{1,2}\/\d{4})/gi)]
    .map(m => isoOf(m[1])).sort();
  return days.length ? { first: days[0], last: days[days.length - 1] } : null;
}

// 'F90.2 - ADHD, combined type F34.1 - Dysthymic disorder' → ['F90.2 ADHD, combined type', …]
function diagnoses(text) {
  const out = [];
  const re = /([A-Z]\d{2}(?:\.\w+)?)\s*-\s*(.*?)(?=\s[A-Z]\d{2}(?:\.\w+)?\s*-\s|$)/g;
  for (const m of String(text || '').replace(/\s+/g, ' ').trim().matchAll(re)) if (m[2].trim()) out.push(`${m[1]} ${m[2].trim()}`);
  return out;
}

// Note author → caseload peer. Only the caseload name or the name on the calendar that is
// linked to the peer counts: near spellings can be two different people.
function peerMatcher(periods, insyncNames = {}) {
  const ids = new Map();
  for (const p of periods) for (const name of [p.peer_name, insyncNames[p.peer_airtable_id]]) {
    const key = normalizeName(name);
    if (!key) continue;
    if (!ids.has(key)) ids.set(key, new Set());
    ids.get(key).add(p.peer_airtable_id);
  }
  return name => { const s = ids.get(normalizeName(name)); return s && s.size === 1 ? [...s][0] : null; };
}

// Rows → one entry per encounter, versions oldest first.
function byEncounter(rows) {
  const m = new Map();
  for (const r of rows) { if (!m.has(r.eid)) m.set(r.eid, []); m.get(r.eid).push(r); }
  for (const v of m.values()) v.sort((a, b) => a.version - b.version);
  return [...m.values()];
}

// Who each current peer is seeing, from their notes. Newest note supplies age and diagnosis.
function peerClients(rows, periods, insyncNames) {
  const match = peerMatcher(periods, insyncNames);
  const peers = {}, unmatched = new Map();
  for (const versions of byEncounter(rows)) {
    const n = versions[versions.length - 1], date = isoOf(n.visit_date);
    if (!date) continue;
    const id = match(n.peer_name);
    if (!id) { unmatched.set(n.peer_name, (unmatched.get(n.peer_name) || 0) + 1); continue; }
    const p = peers[id] ||= { clients: {}, to_review: 0 };
    if (n.status === 'pending') p.to_review++;
    const key = n.pid || n.patient_name;
    const c = p.clients[key] ||= { pid: n.pid || null, name: n.patient_name, last_seen: '', notes: 0, age: null, dx: [] };
    c.notes++;
    if (date >= c.last_seen) {
      c.last_seen = date; c.name = n.patient_name;
      c.age = n.age ?? c.age;
      const dx = diagnoses(n.dx);
      if (dx.length) c.dx = dx;
    }
  }
  for (const p of Object.values(peers)) p.clients = Object.values(p.clients).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { peers, unmatched: [...unmatched].map(([name, notes]) => ({ name, notes })).sort((a, b) => b.notes - a.notes) };
}

const blank = () => ({ notes: 0, on_time: 0, late: 0, unsigned: 0, no_date: 0, kicked_back: 0, cosigned: 0, cosigned_late: 0, clients: new Set() });
const BATCH_NOTES = 5, BATCH_LATE = 3;

// The weekly scorecard. `signed` is Map(row id → signedDates). `missing` is the late-note
// report's sessions, or null when InSync couldn't be read; it reaches back to `missingSince`.
function numbers({ rows, periods, insyncNames, signed, missing, missingSince, today, weeks = 6 }) {
  const match = peerMatcher(periods, insyncNames);
  const mine = (id, date) => periods.some(p => p.peer_airtable_id === id && date >= p.entered_on && (!p.left_on || date <= p.left_on));
  const thisWeek = mondayOf(today);
  const list = Array.from({ length: weeks }, (_, i) => addDays(thisWeek, -7 * i));
  const out = new Map(list.map(w => [w, { week: w, total: blank(), peers: {} }]));
  const items = [], batches = new Map();
  const waiting = { total: 0, past_due: 0, no_date: 0, peers: {} };
  const count = (week, id, f) => { const w = out.get(week); f(w.total); f(w.peers[id] ||= blank()); };

  for (const versions of byEncounter(rows)) {
    const first = versions[0], last = versions[versions.length - 1];
    if (String(first.eid).startsWith('crm:') || last.status === 'superseded') continue;   // not decided here
    const id = match(last.peer_name), date = isoOf(last.visit_date);
    if (!id || !date || !mine(id, date)) continue;
    const ok = d => (d && d >= date ? d : null);          // signed before the session = unreadable
    const signedOn = ok(signed.get(first.id)?.first), resigned = ok(signed.get(last.id)?.last);
    const due = dueDate(date), cosignDue = resigned && dueDate(resigned);
    const base = { peer: id, client: last.patient_name, pid: last.pid || null, session: date, start: last.start_time || null };

    if (last.status === 'pending') {
      waiting.total++; waiting.peers[id] = (waiting.peers[id] || 0) + 1;
      if (!cosignDue) waiting.no_date++; else if (cosignDue < today) waiting.past_due++;
    }
    const week = mondayOf(date);
    if (!out.has(week)) continue;
    const kicked = versions.some(v => v.status === 'reopened' || v.reopen_reason);
    count(week, id, t => {
      t.notes++; t.clients.add(last.pid || last.patient_name);
      if (!signedOn) t.no_date++; else if (signedOn > due) t.late++; else t.on_time++;
      if (kicked) t.kicked_back++;
    });
    if (signedOn && signedOn > due) items.push({ ...base, kind: 'late', week, due, done: signedOn, days: daysLate(due, signedOn) });
    if (!signedOn) items.push({ ...base, kind: 'no_date', week, due });
    if (kicked) items.push({ ...base, kind: 'kicked_back', week, due });
    if (last.status === 'signed' && last.actioned_at && cosignDue) {
      const done = nyDate(new Date(last.actioned_at)), isLate = done > cosignDue;
      count(week, id, t => { t.cosigned++; if (isLate) t.cosigned_late++; });
      if (isLate) items.push({ ...base, kind: 'cosigned_late', week, signed: resigned, due: cosignDue, done, days: daysLate(cosignDue, done) });
    }
    if (signedOn) {
      const b = batches.get(`${id}|${signedOn}`) || { peer: id, signed: signedOn, notes: 0, late: 0, from: date, to: date };
      b.notes++; if (signedOn > due) b.late++;
      if (date < b.from) b.from = date;
      if (date > b.to) b.to = date;
      batches.set(`${id}|${signedOn}`, b);
    }
  }

  for (const s of missing || []) {
    if (!['not_started', 'open'].includes(s.state) || !s.late || !out.has(mondayOf(s.date))) continue;
    const week = mondayOf(s.date);
    count(week, s.peer_airtable_id, t => { t.notes++; t.unsigned++; t.clients.add(s.client); });
    items.push({ peer: s.peer_airtable_id, client: s.client, session: s.date, kind: 'unsigned', week, due: s.due, state: s.state, days: s.days_late });
  }

  const close = t => ({ ...t, clients: t.clients.size });
  return {
    today,
    weeks: list.map(w => {
      const x = out.get(w);
      return { week: w, total: close(x.total), peers: Object.fromEntries(Object.entries(x.peers).map(([k, v]) => [k, close(v)])),
        unsigned_known: !!missing && w >= missingSince };
    }),
    items: items.sort((a, b) => a.session.localeCompare(b.session)),
    waiting,
    batches: [...batches.values()].filter(b => b.notes >= BATCH_NOTES && b.late >= BATCH_LATE).sort((a, b) => b.signed.localeCompare(a.signed)),
  };
}

module.exports = { isoOf, usOf, signedDates, diagnoses, peerMatcher, byEncounter, peerClients, numbers };
