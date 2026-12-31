// One peer: their numbers, clients, every note, and their dates on the caseload.
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../utils/api';
import { useAuth } from '../../context/AuthContext';
import useLate from './useLate';
import { AssignmentTable } from './Assignments';
import NoteList from './NoteList';
import { ClientRow } from './PeersPage';
import { dated, GOAL, last4, pct, show } from './scorecard';
import { cohortOf, Empty, full, isLate, list, plural, Section, StatusTag, Texting } from './ui';

export default function PeerPage() {
  const { id } = useParams();
  const { profile } = useAuth();
  const canNotes = profile?.role === 'admin' || profile?.ps_cosign === true;
  const [base, setBase] = useState(null);
  const [work, setWork] = useState(null);
  const [days, setDays] = useState(90);
  const [numbers, setNumbers] = useState(null);
  const [late] = useLate(canNotes);
  const [texting, setTexting] = useState(null);
  useEffect(() => { api.get('/ps/caseload/texting').then(setTexting).catch(() => {}); }, []);

  const load = useCallback(async () => {
    const [caseload, history, known] = await Promise.all([api.get('/ps/caseload').catch(() => []), api.get('/ps/caseload/history').catch(() => []), api.get('/ps/caseload/known-peers').catch(() => [])]);
    setBase({ now: list(caseload).find(p => p.peer_airtable_id === id), stints: list(history).filter(p => p.peer_airtable_id === id), known: list(known).find(p => p.airtable_id === id) });
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!canNotes) return undefined;
    let on = true;
    Promise.all([api.get('/ps/overview/peers'), api.get(`/ps/overview/notes?peer=${encodeURIComponent(id)}&days=${days}`)])
      .then(([p, n]) => on && setWork({ clients: p.peers[id]?.clients || [], notes: n.notes, since: n.since }))
      .catch(ex => on && setWork({ error: ex.message, clients: [], notes: [] }));
    return () => { on = false; };
  }, [canNotes, id, days, late.data]);
  useEffect(() => {
    if (canNotes) api.get('/ps/overview/numbers').then(setNumbers).catch(ex => setNumbers({ error: ex.message }));
  }, [canNotes]);

  const back = <Link className="back" to="/ps">← Peers</Link>;
  if (!base) return <div className="pz">{back}<Empty>Loading…</Empty></div>;
  const { now, stints, known } = base;
  const name = now?.peer_name || known?.peer_name || stints[0]?.peer_name;
  if (!name) return <div className="pz">{back}<h1>Peer not found</h1></div>;

  const t = numbers?.weeks && last4(numbers, id);
  const lateRows = late.data ? late.data.sessions.filter(s => isLate(s) && s.peer_airtable_id === id) : [];
  const phone = now?.phone || known?.phone;

  return (
    <div className="pz">
      {back}
      <div className="head"><h1>{name}</h1><StatusTag status={now ? now.status : known?.status} /></div>
      <dl className="dl">
        <div><dt>Cohort</dt><dd>{cohortOf(now?.cohort || known?.cohort) || '—'}</dd></div>
        <div><dt>Phone</dt><dd>{phone ? <a href={`tel:${phone}`}>{phone}</a> : '—'}</dd></div>
        {texting?.column && id in texting.peers && <div><dt>Texting</dt><dd><Texting info={texting} id={id} /></dd></div>}
        {now && <div><dt>Email</dt><dd>{now.email ? <a href={`mailto:${now.email}`}>{now.email}</a> : '—'}</dd></div>}
        <div><dt>{now ? 'On my caseload since' : 'Left my caseload'}</dt><dd>{full(now ? now.entered_on : stints[0]?.left_on)}</dd></div>
        {now && <div><dt>Last supervision</dt><dd>{full(now.last_supervision)}</dd></div>}
      </dl>

      {canNotes && (
        <div className="sup" style={{ marginTop: 22 }}>
          <h3>Last 4 weeks</h3>
          {numbers?.error ? <p className="red">Couldn’t work out the numbers: {numbers.error}</p> : !t ? <p className="sub">Working it out…</p> : (
            <div className="line wide">
              <span className={pct(t) !== null && pct(t) < GOAL ? 'red' : 'b'}>{show(pct(t))} on time{dated(t) ? ` (${t.on_time} of ${dated(t)})` : ''}</span>
              <span>{t.late + t.unsigned} late</span><span>{t.kicked_back} kicked back</span>
              <span>{numbers.waiting.peers[id] || 0} waiting for my co-sign</span>
              <Link to="/ps/numbers">See Numbers</Link>
            </div>
          )}
        </div>
      )}

      {canNotes && (!work ? <Empty>Loading clients and notes…</Empty> : (
        <>
          {work.error && <p className="note r">Couldn’t read the notes: {work.error}</p>}
          <Section title={`Clients (${work.clients.length})`}>
            {!work.clients.length ? <Empty>No notes found under this name in the last 90 days.</Empty>
              : work.clients.map(c => <ClientRow key={c.pid || c.name} c={c} late={lateRows.filter(s => s.client === c.name).length} />)}
          </Section>
          <NoteList notes={work.notes} who="client" note={work.since && (
            <>Since {full(work.since)}. {days < 730 && <button className="link" onClick={() => { setWork(null); setDays(730); }}>Show 2 years</button>}</>
          )} />
        </>
      ))}

      <Section title={`Dates on my caseload (${plural(stints.length, 'stint')})`}><AssignmentTable rows={stints} reload={load} /></Section>
    </div>
  );
}
