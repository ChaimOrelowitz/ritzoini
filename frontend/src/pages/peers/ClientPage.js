// One client: the top line, what the peer is working on, and every note.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../../utils/api';
import { noteFacts, segmentNote } from '../PSCoSignPage';
import NoteList from './NoteList';
import { day, Empty, isoOf } from './ui';

// Taken word for word from the newest note, so nothing here is invented.
function peerWork(notes) {
  const n = notes.find(x => x.fullNoteText);
  if (!n) return null;
  const segs = segmentNote(n.fullNoteText);
  const say = re => (segs.find(s => s.label && re.test(s.label) && s.value.trim())?.value || '').replace(/\s+/g, ' ').trim();
  return { date: isoOf(n.visitDate), problems: noteFacts(n).problems, focus: say(/^focus of the meeting/i), plan: say(/^plan$/i) };
}
const brief = t => (t.length > 420 ? `${t.slice(0, 420).replace(/\s+\S*$/, '')}…` : t);

export default function ClientPage() {
  const { pid } = useParams();
  const [d, setD] = useState(null);
  useEffect(() => {
    let on = true;
    setD(null);
    api.get(`/ps/overview/clients/${encodeURIComponent(pid)}`).then(x => on && setD(x)).catch(ex => on && setD({ error: ex.message }));
    return () => { on = false; };
  }, [pid]);

  const latest = d?.notes?.[0];
  const back = latest?.peerId ? <Link className="back" to={`/ps/peer/${latest.peerId}`}>← {latest.peerName}</Link> : <Link className="back" to="/ps">← Peers</Link>;
  if (!d) return <div className="pz">{back}<Empty>Loading…</Empty></div>;
  if (d.error) return <div className="pz">{back}<p className="note r">Couldn’t read this client: {d.error}</p></div>;
  if (!latest) return <div className="pz">{back}<h1>Client not found</h1></div>;
  const w = peerWork(d.notes);

  return (
    <div className="pz">
      {back}
      <h1>{latest.patientName}</h1>
      <dl className="dl">
        <div><dt>Age</dt><dd>{d.age ?? '—'}</dd></div>
        <div><dt>Diagnosis</dt><dd>{d.dx.join('; ') || '—'}</dd></div>
        <div><dt>Peer</dt><dd>{latest.peerId ? <Link to={`/ps/peer/${latest.peerId}`}>{latest.peerName}</Link> : latest.peerName}</dd></div>
        <div><dt>Last session</dt><dd>{day(isoOf(latest.visitDate))}</dd></div>
      </dl>
      <div className="syn">
        <div>
          <h2>Peer work</h2>
          {!w ? <p className="sub">No note text yet.</p> : (
            <>
              {w.problems.length > 0 && <p><span className="b">Working on: </span>{w.problems.join('; ')}</p>}
              {w.focus && <p><span className="b">Last session: </span>{brief(w.focus)}</p>}
              {w.plan && <p><span className="b">Plan: </span>{brief(w.plan)}</p>}
              {!w.problems.length && !w.focus && !w.plan && <p className="sub">The newest note has no focus or plan section. Open it below.</p>}
              <p className="sub">From the note of {day(w.date)}.</p>
            </>
          )}
        </div>
        <div><h2>Therapy work</h2><p className="sub">Not connected yet. Therapy notes aren’t in this app.</p></div>
      </div>
      <NoteList notes={d.notes} who="peer" />
    </div>
  );
}
