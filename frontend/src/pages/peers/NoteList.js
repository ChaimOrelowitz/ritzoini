// A searchable, sortable list of notes. Each opens to its full text; Read and Versions open
// the same windows as the Notes page, read-only.
import { useMemo, useState } from 'react';
import { api } from '../../utils/api';
import { BotChip, NoteBody, NoteModal, VersionsModal } from '../PSCoSignPage';
import { Chevron, day, Empty, isoOf, plural, Section } from './ui';

const STATUS = { pending: ['Waiting for me', 'a'], reopened: ['Sent back', 'r'], signed: ['Signed', ''], superseded: ['Older version', 'g'] };
const ORDER = ['pending', 'reopened', 'signed', 'superseded'];

export default function NoteList({ notes, who, note: hint }) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('new');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [open, setOpen] = useState(new Set());
  const [reading, setReading] = useState(null);
  const [versions, setVersions] = useState(null);

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase();
    const list = notes.map(n => ({ n, date: isoOf(n.visitDate) })).filter(({ n, date }) =>
      (!from || date >= from) && (!to || date <= to)
      && (!term || `${n.patientName} ${n.peerName} ${n.fullNoteText}`.toLowerCase().includes(term)));
    const newest = (a, b) => b.date.localeCompare(a.date);
    list.sort(sort === 'old' ? (a, b) => a.date.localeCompare(b.date)
      : sort === 'status' ? (a, b) => ORDER.indexOf(a.n.status) - ORDER.indexOf(b.n.status) || newest(a, b) : newest);
    return list;
  }, [notes, q, sort, from, to]);

  const toggle = id => setOpen(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allOpen = shown.length > 0 && shown.every(({ n }) => open.has(n.id));
  async function showVersions(eid) {
    try { setVersions(await api.get(`/ps/cosign/notes/${encodeURIComponent(eid)}/versions`)); }
    catch (ex) { alert(ex.message); }
  }

  return (
    <Section title={`Notes (${notes.length})`} actions={shown.length > 0 && (
      <button className="btn" onClick={() => setOpen(allOpen ? new Set() : new Set(shown.map(({ n }) => n.id)))}>{allOpen ? 'Close all' : 'Open all'}</button>
    )}>
      <div className="line" style={{ marginTop: 14, alignItems: 'flex-end' }}>
        <label className="l" style={{ flex: '1 1 220px' }}>Search these notes<input className="form-input" type="search" value={q} onChange={e => setQ(e.target.value)} /></label>
        <label className="l">Sort<select className="form-input" value={sort} onChange={e => setSort(e.target.value)}>
          <option value="new">Newest first</option><option value="old">Oldest first</option><option value="status">By status</option></select></label>
        <label className="l">From<input className="form-input" type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="l">To<input className="form-input" type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
        {(q || from || to) && <button className="btn" onClick={() => { setQ(''); setFrom(''); setTo(''); }}>Clear</button>}
      </div>
      {hint && <p className="sub" style={{ marginTop: 10 }}>{hint}</p>}
      {!shown.length ? <Empty>{notes.length ? 'No notes match.' : 'No notes found.'}</Empty> : (
        <div style={{ marginTop: 6 }}>
          {(q || from || to) && <p className="sub">{plural(shown.length, 'note')} found</p>}
          {shown.map(({ n, date }) => {
            const [word, tone] = STATUS[n.status] || [n.status, 'g'];
            const isOpen = open.has(n.id);
            return (
              <div className="nt" key={n.id}>
                <button type="button" aria-expanded={isOpen} onClick={() => toggle(n.id)}>
                  <Chevron open={isOpen} />
                  <span className="b">{day(date)}{n.startTimeStr ? `, ${n.startTimeStr}` : ''}</span>
                  <span>{who === 'peer' ? n.peerName : n.patientName}{n.totalTime ? <span className="sub"> · {n.totalTime}</span> : null}{n.version > 1 ? <span className="sub"> · version {n.version}</span> : null}</span>
                  <span className={`tag ${tone}`}>{word}</span>
                </button>
                {isOpen && (
                  <div>
                    <div className="line" style={{ marginBottom: 12 }}>
                      <button className="btn btn-xs" onClick={() => setReading(n)}>Read</button>
                      {n.version > 1 && <button className="btn btn-xs" onClick={() => showVersions(n.eid)}>Versions</button>}
                      <BotChip note={n} />
                    </div>
                    {n.reopenReason && <p className="amb" style={{ marginBottom: 10 }}>Sent back: {n.reopenReason}</p>}
                    <NoteBody text={n.fullNoteText} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <NoteModal note={reading} onClose={() => setReading(null)} canAct={false} />
      <VersionsModal versions={versions} onClose={() => setVersions(null)} />
    </Section>
  );
}
