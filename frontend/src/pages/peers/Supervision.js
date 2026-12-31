// This week's cohort meeting, the recurring schedule and past meetings (from Airtable).
import { cohortOf, Empty, full, short, Table } from './ui';

// Which cohort meets this week. Weekly slots always meet; every-other-week slots alternate,
// anchored on the last date that cohort actually met: an Airtable session record if there is
// one, otherwise the most common "Last Supervision" date among the cohort's peers on the
// slot's weekday.
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayNum = iso => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const GONE = new Set(['Deactivated', 'No Longer Working']);

function cohortAnchor(cohort, dow, sessions, peers) {
  const held = sessions
    .filter(x => x.date && cohortOf(x.cohort) === cohort && (!x.status || !/cancel/i.test(x.status)))
    .map(x => x.date.slice(0, 10)).sort();
  if (held.length) return held[held.length - 1];
  const tally = {};
  peers.forEach(p => {
    const d = p.last_supervision && p.last_supervision.slice(0, 10);
    if (!d || cohortOf(p.cohort) !== cohort) return;
    if (new Date(d + 'T12:00:00').getDay() !== dow) return;
    tally[d] = (tally[d] || 0) + 1;
  });
  const best = Object.entries(tally).sort((a, b) => (b[1] - a[1]) || b[0].localeCompare(a[0]))[0];
  return best ? best[0] : null;
}

export function ThisWeek({ schedule, sessions, peers }) {
  const now = new Date();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
  const slots = schedule.filter(s => s.active && !s.manual && DOW.includes(s.day)).map(s => {
    const dow = DOW.indexOf(s.day);
    const date = isoDay(new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + dow));
    const cohort = cohortOf(s.cohort);
    let meets = true;
    if (/other/i.test(s.frequency || '')) {
      const anchor = cohortAnchor(cohort, dow, sessions, peers);
      meets = anchor ? Math.round((dayNum(date) - dayNum(anchor)) / 7) % 2 === 0 : null;
    }
    return { ...s, cohort, date, meets };
  });
  if (!slots.length) return null;
  const on = slots.filter(s => s.meets === true), off = slots.filter(s => s.meets === false), unknown = slots.filter(s => s.meets === null);

  return (
    <div className="sup">
      {!on.length && !unknown.length && <h3>No group supervision this week</h3>}
      {on.map(s => {
        const members = peers.filter(p => cohortOf(p.cohort) === s.cohort && !GONE.has(p.status))
          .sort((a, b) => (a.peer_name || '').localeCompare(b.peer_name || ''));
        return (
          <div key={s.airtable_id}>
            <div className="line wide">
              <h3>{s.cohort ? `Cohort ${s.cohort}` : 'Group'} {s.date < isoDay(now) ? 'met' : 'meets'} {s.date === isoDay(now) ? 'today' : `${s.day}, ${short(s.date)}`}</h3>
              <span>{s.start}–{s.end}</span>
              {s.zoom && <a className="btn btn-gold" href={s.zoom} target="_blank" rel="noreferrer">Join Zoom</a>}
              {s.phone && s.phone !== 'unknown' && <span className="sub">Phone {s.phone}</span>}
            </div>
            {members.length > 0 && (
              <div className="names" style={{ marginTop: 10 }}>
                {members.map(p => <span key={p.peer_airtable_id || p.airtable_id} title={`Last supervision: ${full(p.last_supervision)}`}>{p.peer_name}{p.status && p.status !== 'Active' ? ` · ${p.status}` : ''}</span>)}
              </div>
            )}
          </div>
        );
      })}
      {unknown.map(s => <p key={s.airtable_id} className="amb">{s.cohort ? `Cohort ${s.cohort}` : s.name}: every other week, but there’s no past meeting to tell which week. Check Airtable.</p>)}
      {off.length > 0 && <p className="sub">Off this week: {off.map(s => `Cohort ${s.cohort || '?'} (next ${short(isoDay(new Date(new Date(s.date + 'T12:00:00').getTime() + 7 * 86400000)))})`).join(', ')}</p>}
    </div>
  );
}

export function Meetings({ schedule, sessions }) {
  return (
    <>
      <h3 style={{ margin: '18px 0 4px' }}>Recurring schedule</h3>
      {!schedule.length ? <Empty>No supervision schedule in Airtable yet.</Empty> : (
        <Table head={['When', 'Cohort', 'How often', 'Zoom', 'Phone']} rows={schedule.map(s => ({ key: s.airtable_id, cells: [
          <>{s.manual || !s.day ? 'Manual session' : `${s.day}s, ${s.start}–${s.end}`} {!s.active && <span className="tag g">inactive</span>}</>,
          cohortOf(s.cohort) || '—', s.frequency || '—',
          s.zoom ? <span style={{ overflowWrap: 'anywhere' }}>{s.zoom}</span> : '—', s.phone && s.phone !== 'unknown' ? s.phone : '—'] }))} />
      )}
      <h3 style={{ margin: '24px 0 4px' }}>Past meetings{sessions.length ? ` (${sessions.length})` : ''}</h3>
      {!sessions.length
        ? <Empty>No supervision sessions recorded in Airtable yet. They appear here once they’re logged there.</Empty>
        : <Table head={['Date', 'Day', 'Time', 'Cohort', 'Status', 'Attended']} rows={sessions.map(s => ({ key: s.airtable_id, cells: [
            full(s.date), s.day || '—', s.start ? `${s.start}–${s.end}` : '—', cohortOf(s.cohort) || '—', s.status || '—', s.attended ?? '—'] }))} />}
    </>
  );
}
