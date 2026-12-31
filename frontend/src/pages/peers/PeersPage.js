// The Peers landing page: this week's meeting, then the caseload by cohort, each peer opening
// to the clients they are seeing. Payroll-only accounts get their report here instead.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../utils/api';
import { useAuth } from '../../context/AuthContext';
import useLate, { uncheckedPeers } from './useLate';
import { AddAssignment, AssignmentTable } from './Assignments';
import { Meetings, ThisWeek } from './Supervision';
import { Chevron, cohortOf, day, Empty, isLate, list, plural, Section, short, StatusTag, Table, Texting } from './ui';
import PayrollPage from './PayrollPage';

export default function PeersPage() {
  const { profile } = useAuth();
  return profile?.ps_payroll_only === true ? <PayrollPage readOnly /> : <Peers profile={profile} />;
}

function Peers({ profile }) {
  const canNotes = profile?.role === 'admin' || profile?.ps_cosign === true;
  const [d, setD] = useState(null);
  const [clients, setClients] = useState(null);
  const [late, reloadLate] = useLate(canNotes);
  const [open, setOpen] = useState(new Set());
  const [fold, setFold] = useState({});
  const [adding, setAdding] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [texting, setTexting] = useState(null);
  const loadTexting = useCallback(() => api.get('/ps/caseload/texting').then(setTexting).catch(ex => setTexting({ error: ex.message, peers: {} })), []);
  useEffect(() => { loadTexting(); }, [loadTexting]);

  const load = useCallback(async () => {
    const [caseload, history, known, runs, s] = await Promise.all([
      api.get('/ps/caseload').catch(() => []), api.get('/ps/caseload/history').catch(() => []),
      api.get('/ps/caseload/known-peers').catch(() => []), api.get('/ps/caseload/runs').catch(() => []),
      api.get('/ps/supervision').catch(() => null)]);
    setD({ caseload: list(caseload), history: list(history), known: list(known), runs: list(runs), schedule: list(s?.schedule), sessions: list(s?.sessions) });
  }, []);
  useEffect(() => { load(); }, [load]);
  // Read again once InSync has been checked: that is when linked calendar names are known.
  useEffect(() => {
    if (canNotes) api.get('/ps/overview/peers').then(setClients).catch(ex => setClients({ error: ex.message, peers: {}, unmatched: [] }));
  }, [canNotes, late.data]);

  async function syncNow() {
    setSyncing(true);
    try {
      const r = await api.post('/ps/caseload/sync');
      const bits = [];
      if (r.entered?.length)  bits.push(`${r.entered.length} joined: ${r.entered.map(p => p.name).join(', ')}`);
      if (r.departed?.length) bits.push(`${r.departed.length} left: ${r.departed.map(p => p.name).join(', ')}`);
      alert(bits.length ? bits.join('\n') : `No changes. ${r.peers_seen} peers on caseload.`);
      await load();
      loadTexting();
      if (canNotes) reloadLate(true);
    } catch (ex) { alert(ex.message); }
    finally { setSyncing(false); }
  }

  if (!d) return <div className="pz"><h1>Peers</h1><Empty>Loading…</Empty></div>;

  const lastRun = d.runs[0];
  const lateRows = late.data ? late.data.sessions.filter(isLate) : [];
  const unchecked = uncheckedPeers(late);
  const cohorts = [...new Set(d.caseload.map(p => cohortOf(p.cohort)))].sort((a, b) => (a === null) - (b === null) || String(a).localeCompare(String(b)));
  const past = d.history.filter(p => p.left_on);
  const phones = Object.fromEntries(d.known.map(p => [p.airtable_id, p.phone]));
  const total = clients ? new Set(d.caseload.flatMap(p => (clients.peers[p.peer_airtable_id]?.clients || []).map(c => c.pid || c.name))).size : null;
  const toggle = id => setOpen(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const folds = key => ({ open: !!fold[key], onToggle: () => setFold(f => ({ ...f, [key]: !f[key] })) });

  return (
    <div className="pz">
      <div className="head">
        <h1>Peers</h1>
        <div className="line">
          <button className="btn" onClick={() => setAdding(a => !a)}>{adding ? 'Cancel' : '+ Add assignment'}</button>
          <button className="btn btn-gold" onClick={syncNow} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync from Airtable'}</button>
        </div>
      </div>
      <p className="sub">
        {plural(d.caseload.length, 'peer')}{total ? ` seeing ${plural(total, 'client')}` : ''}.
        {lastRun && ` Airtable last checked ${new Date(lastRun.ran_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`}
      </p>
      {lastRun && !lastRun.ok && <p className="note r">The last Airtable sync failed: {lastRun.error}</p>}
      {adding && <AddAssignment knownPeers={d.known} onDone={async () => { setAdding(false); await load(); }} />}

      <ThisWeek schedule={d.schedule} sessions={d.sessions} peers={d.caseload} />

      {canNotes && (
        <p style={{ marginTop: 18 }} role="status">
          {late.error ? <><span className="red">Couldn’t check InSync, so late notes are unknown right now.</span> <Link to="/ps/numbers">See what to do</Link></>
            : !late.data ? <span className="sub">Checking InSync for late notes…</span>
            : <>
                <span className={lateRows.length ? 'red' : 'grn'}>{lateRows.length ? `${plural(lateRows.length, 'note')} late right now.` : 'No notes late right now.'}</span>{' '}
                {unchecked.length > 0 && <span className="amb">{plural(unchecked.length, 'peer')} not being checked. </span>}
                <Link to="/ps/numbers">{unchecked.length ? 'See what to do' : 'See Numbers'}</Link>
              </>}
        </p>
      )}
      {texting && !texting.column && <p className="note">{texting.error ? `Couldn’t read who has texting from Airtable: ${texting.error}`
        : texting.candidates?.length > 1 ? `Airtable has more than one texting column, so I didn’t guess: ${texting.candidates.join(', ')}.`
        : 'I couldn’t find a texting column on the Peers table in Airtable.'}</p>}
      {clients?.error && <p className="note r">Couldn’t read the clients: {clients.error}</p>}

      {!d.caseload.length && <Empty>No peers on your caseload yet. Try “Sync from Airtable”.</Empty>}
      {cohorts.map(c => {
        const rows = d.caseload.filter(p => cohortOf(p.cohort) === c).sort((a, b) => String(a.peer_name).localeCompare(String(b.peer_name)));
        return (
          <Section key={c || 'none'} title={`${c ? `Cohort ${c}` : 'No cohort'} (${rows.length})`}>
            {rows.map(p => <PeerRow key={p.period_id} p={p} texting={texting} canNotes={canNotes} open={open.has(p.peer_airtable_id)} toggle={() => toggle(p.peer_airtable_id)}
              info={clients && (clients.peers[p.peer_airtable_id] || { clients: [], to_review: 0 })}
              late={late.data ? lateRows.filter(s => s.peer_airtable_id === p.peer_airtable_id) : null} />)}
          </Section>
        );
      })}

      {clients?.unmatched?.length > 0 && (
        <Section title={`Names on notes I couldn’t match to a peer (${clients.unmatched.length})`} {...folds('names')}>
          <p className="sub" style={{ marginTop: 10 }}>These people wrote notes in the last 90 days, but the name in InSync isn’t the name in Airtable. If one is on your caseload, confirm their calendar on <Link to="/ps/numbers">Numbers</Link>.</p>
          <Table head={['Name in InSync', 'Notes']} rows={clients.unmatched.map(u => [u.name || 'No name', u.notes])} />
        </Section>
      )}
      <Section title={`Past peers (${past.length})`} {...folds('past')}><AssignmentTable rows={past} reload={load} phones={phones} /></Section>
      <Section title="Meeting schedule and past meetings" {...folds('meet')}><Meetings schedule={d.schedule} sessions={d.sessions} /></Section>
      <Section title="Airtable sync history" {...folds('sync')}>
        {!d.runs.length ? <Empty>No syncs yet.</Empty> : (
          <Table head={['When', 'Peers', 'Joined', 'Left', 'Result']} rows={d.runs.map(r => ({ key: r.id, cells: [
            new Date(r.ran_at).toLocaleString(), r.peers_seen ?? '—', r.entered ?? 0, r.departed ?? 0,
            r.ok ? 'OK' : <span className="red">{r.error || 'Failed'}</span>] }))} />
        )}
      </Section>
    </div>
  );
}

function PeerRow({ p, texting, info, late, open, toggle, canNotes }) {
  const n = info?.clients.length;
  const lateFor = c => (late || []).filter(s => s.client === c.name).length;
  return (
    <div className="peer">
      <button type="button" className={`pb${open ? ' open' : ''}`} aria-expanded={open} onClick={toggle}>
        <Chevron open={open} />
        <span className="b">{p.peer_name}</span>
        <span><StatusTag status={p.status} /></span>
        <span>{canNotes && (info ? plural(n, 'client') : '…')}</span>
        <span>{p.phone || ''}<span className="tx"><Texting info={texting} id={p.peer_airtable_id} /></span></span>
        <span>{late && (late.length ? <span className="red">{plural(late.length, 'note')} late</span> : <span className="sub">none late</span>)}</span>
        <span>{info && (info.to_review ? `${info.to_review} to sign` : '')}</span>
      </button>
      {open && (
        <div className="pd">
          {!canNotes ? null : !info ? <Empty>Loading…</Empty> : !n ? <Empty>No notes found under this name in the last 90 days.</Empty>
            : info.clients.map(c => <ClientRow key={c.pid || c.name} c={c} late={lateFor(c)} />)}
          <p style={{ marginTop: 14 }}><Link to={`/ps/peer/${p.peer_airtable_id}`}>Open {p.peer_name}’s page</Link></p>
        </div>
      )}
    </div>
  );
}

export function ClientRow({ c, late }) {
  const cells = (
    <>
      <span className="b">{c.name}</span>
      <span>{c.age != null ? `Age ${c.age}` : ''}</span>
      <span>{c.dx.join('; ') || <span className="sub">No diagnosis on the note</span>}</span>
      <span>Last seen {day(c.last_seen)}{late > 0 && <span className="red"> · {late} late</span>}</span>
      <Chevron />
    </>
  );
  return c.pid ? <Link className="cr" to={`/ps/client/${encodeURIComponent(c.pid)}`} title={`${plural(c.notes, 'note')}, newest ${short(c.last_seen)}`}>{cells}</Link> : <div className="cr">{cells}</div>;
}
