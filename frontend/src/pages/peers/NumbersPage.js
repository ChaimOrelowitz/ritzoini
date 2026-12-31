// Numbers, answer first: four figures, then who needs attention. A figure opens its detail
// underneath; every longer table starts folded.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../utils/api';
import useLate, { uncheckedPeers } from './useLate';
import { cosignPct, dated, GOAL, last4, pct, show } from './scorecard';
import { addDays, Chevron, clock, day, dueText, DueLabel, Empty, isLate, list, Modal, plural, Section, short } from './ui';

const KIND = { late: 'Signed late', unsigned: 'Not signed, past due', cosigned_late: 'My co-sign was late', kicked_back: 'Kicked back', no_date: 'No signature date found' };

export default function NumbersPage() {
  const [late, reloadLate] = useLate(true);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [names, setNames] = useState({});
  const [current, setCurrent] = useState([]);
  const [pick, setPick] = useState('last4');
  const [detail, setDetail] = useState(null);   // { title, items }
  const [panel, setPanel] = useState(null);     // which figure is open
  const [fold, setFold] = useState({});
  const folds = key => ({ open: !!fold[key], onToggle: () => setFold(f => ({ ...f, [key]: !f[key] })) });

  const load = useCallback(() => api.get('/ps/overview/numbers').then(d => { setData(d); setError(null); }).catch(ex => setError(ex.message)), []);
  useEffect(() => { load(); }, [load, late.data]);
  useEffect(() => {
    api.get('/ps/caseload/history').then(h => setNames(Object.fromEntries(list(h).map(p => [p.peer_airtable_id, p.peer_name])))).catch(() => {});
    api.get('/ps/caseload').then(c => setCurrent(list(c))).catch(() => {});
  }, []);

  const nameOf = id => names[id] || 'Unknown peer';
  const weekName = w => `${short(w)} – ${short(addDays(w, 6))}`;
  const showItems = (kinds, title, match) => setDetail({ title, items: data.items.filter(i => kinds.includes(i.kind) && match(i)) });
  const press = (n, kinds, title, match, bad = n > 0) => (n
    ? <button className={bad ? 'bad' : ''} onClick={() => showItems(kinds, title, match)}>{n}</button> : 0);

  const recent = data ? data.weeks.slice(0, 4).map(w => w.week) : [];
  const noDate = data ? data.weeks.reduce((n, w) => n + w.total.no_date, 0) : 0;
  const notes = data ? data.weeks.reduce((n, w) => n + w.total.notes, 0) : 0;

  const all = data && last4(data);
  const lateRows = late.data ? late.data.sessions.filter(isLate) : null;
  const unchecked = uncheckedPeers(late), blind = new Set(unchecked.map(p => p.peer_airtable_id));

  // One line per current peer: a problem, on track, or not enough to say.
  const peers = data && late.data ? current.map(p => {
    const t = last4(data, p.peer_airtable_id), now = lateRows.filter(s => s.peer_airtable_id === p.peer_airtable_id);
    return { id: p.peer_airtable_id, name: p.peer_name, t, now, pct: pct(t), blind: blind.has(p.peer_airtable_id) };
  }).sort((a, b) => a.name.localeCompare(b.name)) : null;
  const trouble = peers && peers.filter(p => p.now.length || (p.pct !== null && p.pct < GOAL))
    .sort((a, b) => (a.pct ?? 100) - (b.pct ?? 100) || b.now.length - a.now.length);
  const others = peers && peers.filter(p => !trouble.includes(p));
  const fine = others && others.filter(p => !p.blind && p.pct !== null), unsure = others && others.filter(p => p.blind || p.pct === null);

  const figure = (key, value, label, note, bad, tone = 'bad') => (
    <button type="button" className={`fig${bad ? ` ${tone}` : ''}${panel === key ? ' on' : ''}`} aria-expanded={panel === key} onClick={() => setPanel(p => (p === key ? null : key))}>
      <span className="v">{value}</span><span className="b">{label}</span><span className="sub">{note}</span>
    </button>
  );
  const overall = all && pct(all);

  return (
    <div className="pz">
      <h1>Numbers</h1>
      <p className="sub" style={{ marginTop: 8 }}>A note is due by the end of the 3rd business day after the session.</p>
      {error && <p className="note r">Couldn’t work out the numbers: {error} <button className="btn" onClick={load}>Try again</button></p>}
      {late.error && <p className="note r">Couldn’t check InSync, so late notes are unknown right now: {late.error} <button className="btn" onClick={() => reloadLate(true)}>Try again</button></p>}

      <div className="figs">
        {figure('weeks', all ? show(overall) : '…', 'on time, last 4 weeks', !all ? 'Working it out' : overall === null ? 'No dated notes yet' : overall >= GOAL ? `Goal is ${GOAL}%. Met.` : `Goal is ${GOAL}%`, all && overall !== null && overall < GOAL)}
        {figure('late', lateRows ? lateRows.length : late.error ? '?' : '…', 'late right now', lateRows ? (lateRows.length ? 'Session held, no note' : 'Nothing overdue') : late.error ? 'Couldn’t check' : 'Checking InSync', lateRows?.length > 0)}
        {figure('mine', data ? data.waiting.past_due : '…', 'of my co-signs overdue', data ? `${data.waiting.total} waiting in all` : 'Working it out', data?.waiting.past_due > 0)}
        {figure('blind', late.data ? unchecked.length : late.error ? '?' : '…', unchecked.length === 1 ? 'peer I can’t check' : 'peers I can’t check', late.data ? (unchecked.length ? 'May have late notes too' : 'Everyone is checked') : late.error ? 'Couldn’t check' : 'Checking InSync', unchecked.length > 0, 'warn')}
      </div>

      {panel && (
        <div className="figpanel">
          {panel === 'late' && <LateNow late={late} reload={reloadLate} />}
          {panel === 'blind' && <NotChecked late={late} reload={reloadLate} />}
          {panel === 'mine' && data && (
            <Section title={`Waiting for my co-sign (${data.waiting.total})`} actions={<Link className="btn" to="/ps/cosign">Open Notes</Link>}>
              <p style={{ paddingTop: 14 }}>
                <span className={data.waiting.past_due ? 'red' : 'grn'}>{data.waiting.past_due ? `${data.waiting.past_due} past 3 business days since the peer signed.` : 'None past 3 business days.'}</span>
                {data.waiting.no_date > 0 && <span className="sub"> {data.waiting.no_date} with no signature date I could read.</span>}
              </p>
            </Section>
          )}
          {panel === 'weeks' && data && (
            <Section title="Week by week">
              {data.insync_error && <p className="note">InSync couldn’t be read, so notes nobody signed yet are missing from these numbers: {data.insync_error}</p>}
              {noDate > 0 && <p className="note">{noDate} of {notes} notes have no signature date I could read. They’re left out of the percentages. <button className="link" onClick={() => setDetail({ title: 'No signature date found', items: data.items.filter(i => i.kind === 'no_date') })}>See them</button></p>}
              <Weeks data={data} press={press} showItems={showItems} weekName={weekName} />
            </Section>
          )}
        </div>
      )}

      <Section title={`Who needs attention${trouble ? ` (${trouble.length})` : ''}`}>
        {!peers ? !error && !late.error && <Empty>Working it out…</Empty> : !trouble.length ? <Empty>Nobody, among the peers I can check.</Empty>
          : trouble.map(p => <Trouble key={p.id} p={p} onLate={() => showItems(['late', 'unsigned'], `${p.name}: late, last 4 weeks`, i => i.peer === p.id && recent.includes(i.week))} />)}
        {fine?.length > 0 && <p className="who"><span className="grn">On track ({fine.length}):</span> {fine.map(p => p.name).join('; ')}</p>}
        {unsure?.length > 0 && <p className="who"><span className="amb">Can’t tell yet ({unsure.length}):</span> {unsure.map(p => p.name).join('; ')}</p>}
      </Section>

      {data && (
        <Section title="Every peer, side by side" {...folds('peers')} actions={fold.peers && (
          <select className="form-input" aria-label="Weeks" value={pick} onChange={e => setPick(e.target.value)}>
            <option value="last4">Last 4 weeks</option>
            {data.weeks.map(w => <option key={w.week} value={w.week}>{weekName(w.week)}</option>)}
          </select>
        )}>
          <ByPeer data={data} pick={pick} recent={recent} current={current} nameOf={nameOf} press={press} />
        </Section>
      )}

      <Stuck current={current} fold={folds('stuck')} />

      {data && data.batches.length > 0 && (
        <Section title={`Signed in one batch (${data.batches.length})`} {...folds('batch')}>
          <p className="sub" style={{ marginTop: 10 }}>Many late notes signed on the same day usually means they were stuck, not late. They still count as late above.</p>
          {data.batches.map(b => (
            <div className="late" key={`${b.peer}${b.signed}`}>
              <span className="b">{nameOf(b.peer)}</span><span>Sessions {short(b.from)} to {short(b.to)}</span><span>Signed {day(b.signed)}</span><span>{b.notes} notes, {b.late} late</span>
            </div>
          ))}
        </Section>
      )}

      {detail && (
        <Modal title={detail.title} subtitle={plural(detail.items.length, 'note')} width={720} onClose={() => setDetail(null)}>
          {detail.items.map((i, n) => (
            <div className="late" key={n}>
              <span className="b">{i.pid ? <Link to={`/ps/client/${encodeURIComponent(i.pid)}`}>{i.client}</Link> : i.client}</span>
              <span>{nameOf(i.peer)}</span><span>{day(i.session)}</span>
              <span>{i.kind === 'late' ? `Due ${short(i.due)}, signed ${short(i.done)}${i.days ? `, ${plural(i.days, 'day')} late` : ''}`
                : i.kind === 'unsigned' ? dueText(i.due, i.days, true)
                : i.kind === 'cosigned_late' ? `Peer signed ${short(i.signed)}, I signed ${short(i.done)}` : KIND[i.kind]}</span>
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}

// Unsigned notes come from the InSync check, which reaches back 30 days.
const unsignedCell = (w, value) => (w.unsigned_known ? value : <span className="sub" title="InSync is only checked for the last 30 days">—</span>);

function Weeks({ data, press, showItems, weekName }) {
  const weeks = [...data.weeks].reverse();
  const row = (label, fn) => <tr><td>{label}</td>{weeks.map(w => <td key={w.week}>{fn(w.total, w, i => i.week === w.week)}</td>)}</tr>;
  const of = w => `week of ${short(w.week)}`;
  const share = (p, kinds, title, w, match) => (p === null ? '—' : p === 100 ? '100%'
    : <button className={p < GOAL ? 'bad' : ''} onClick={() => showItems(kinds, `${title}, ${of(w)}`, match)}>{p}%</button>);
  return (
    <div className="scroll"><table className="sc">
      <thead><tr><th>Sessions held</th>{weeks.map(w => <th key={w.week}>{weekName(w.week)}</th>)}</tr></thead>
      <tbody>
        {row('Peer notes on time', (t, w, m) => share(pct(t), ['late', 'unsigned'], 'Not on time', w, m))}
        {row('My co-signs on time', (t, w, m) => share(cosignPct(t), ['cosigned_late'], 'I co-signed late', w, m))}
        {row('Notes on time', t => `${t.on_time} of ${dated(t)}`)}
        {row('Late', (t, w, m) => press(t.late, ['late'], `Signed late, ${of(w)}`, m))}
        {row('Unsigned, past due', (t, w, m) => unsignedCell(w, press(t.unsigned, ['unsigned'], `Unsigned, ${of(w)}`, m)))}
        {row('I co-signed late', (t, w, m) => press(t.cosigned_late, ['cosigned_late'], `I co-signed late, ${of(w)}`, m))}
        {row('Kicked back', (t, w, m) => press(t.kicked_back, ['kicked_back'], `Kicked back, ${of(w)}`, m, false))}
      </tbody>
    </table></div>
  );
}

function ByPeer({ data, pick, recent, current, nameOf, press }) {
  const weeks = pick === 'last4' ? recent : [pick];
  const week = pick !== 'last4' && data.weeks.find(w => w.week === pick);
  const ids = [...new Set([...current.map(p => p.peer_airtable_id), ...data.weeks.filter(w => weeks.includes(w.week)).flatMap(w => Object.keys(w.peers))])]
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  if (!ids.length) return <Empty>No peers.</Empty>;
  return (
    <div className="scroll"><table className="sc">
      <thead><tr><th>Peer</th><th>On time</th>{week && <th>Clients</th>}<th>Notes</th><th>On time</th><th>Late</th><th>Unsigned</th><th>Kicked back</th><th>Waiting for me</th></tr></thead>
      <tbody>{ids.map(id => {
        const t = week ? week.peers[id] || { ...last4({ weeks: [] }), clients: 0 } : last4(data, id);
        const match = i => i.peer === id && weeks.includes(i.week), p = pct(t), n = nameOf(id);
        return (
          <tr key={id}>
            <td><Link to={`/ps/peer/${id}`}>{n}</Link></td>
            <td><span className={p !== null && p < GOAL ? 'red' : 'b'}>{show(p)}</span></td>
            {week && <td>{t.clients}</td>}
            <td>{t.notes}</td><td>{t.on_time}</td>
            <td>{press(t.late, ['late'], `${n}: signed late`, match)}</td>
            <td>{week ? unsignedCell(week, press(t.unsigned, ['unsigned'], `${n}: unsigned`, match)) : press(t.unsigned, ['unsigned'], `${n}: unsigned`, match)}</td>
            <td>{press(t.kicked_back, ['kicked_back'], `${n}: kicked back`, match, false)}</td>
            <td>{data.waiting.peers[id] || 0}</td>
          </tr>
        );
      })}</tbody>
    </table></div>
  );
}

// ── Late right now ───────────────────────────────────────────────
// Sessions on the peers' InSync calendars that ended with no note submitted.

const noteState = s => (s.state === 'not_started' ? 'Not started' : s.state === 'open' ? 'Started, not submitted'
  : s.state === 'other_time' ? `Note at ${s.note_start_minutes === null ? 'an unknown time' : clock(s.note_start_minutes)}` : 'Needs correction');

function LateNow({ late, reload }) {
  const { data, error, busy } = late;
  const [peer, setPeer] = useState('');
  const [soon, setSoon] = useState(false);

  if (!data) return (
    <Section title="Late right now">
      {error ? <p className="note r">Couldn’t check InSync, so late notes are unknown right now: {error} <button className="btn" onClick={() => reload(true)}>Try again</button></p>
        : <Empty>Reading your peers’ InSync calendars…</Empty>}
    </Section>
  );

  const unchecked = uncheckedPeers(late);
  const names = [...new Set(data.sessions.map(s => s.peer_name))].sort();
  const rows = data.sessions.filter(s => !peer || s.peer_name === peer);
  const pastDue = rows.filter(isLate).sort((a, b) => a.date.localeCompare(b.date));
  const notYet = rows.filter(s => ['not_started', 'open'].includes(s.state) && !isLate(s)).sort((a, b) => a.date.localeCompare(b.date));
  const otherTime = rows.filter(s => s.state === 'other_time'), sentBack = rows.filter(s => s.state === 'sent_back');

  return (
    <Section title={`Late right now (${pastDue.length})`} actions={(
      <>
        <select className="form-input" value={peer} onChange={e => setPeer(e.target.value)} aria-label="Filter by peer">
          <option value="">All peers</option>
          {names.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
        <button className="btn" onClick={() => reload(true)} disabled={busy}>{busy ? 'Checking InSync…' : 'Check InSync now'}</button>
      </>
    )}>
      <p className="sub" style={{ marginTop: 10 }}>Checked {new Date(data.checked_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. Sessions since {short(data.since)}.</p>
      {!pastDue.length ? <Empty>No late notes{unchecked.length ? ' among the peers being checked' : ''}.</Empty> : pastDue.map(s => <LateRow key={s.visit_id} s={s} />)}
      {otherTime.length > 0 && (
        <><h3 style={{ margin: '24px 0 4px' }}>Check these ({otherTime.length})</h3><p className="sub">A note exists for that client that day, but at a different time.</p>{otherTime.map(s => <LateRow key={s.visit_id} s={s} />)}</>
      )}
      {sentBack.length > 0 && (
        <><h3 style={{ margin: '24px 0 4px' }}>Sent back, waiting for the peer’s correction ({sentBack.length})</h3>{sentBack.map(s => <LateRow key={s.visit_id} s={s} />)}</>
      )}
      <h3 style={{ marginTop: 20 }}><button className="link line" style={{ textDecoration: 'none', font: 'inherit' }} aria-expanded={soon} onClick={() => setSoon(o => !o)}><Chevron open={soon} />Not due yet ({notYet.length})</button></h3>
      {soon && (notYet.length ? notYet.map(s => <LateRow key={s.visit_id} s={s} />) : <Empty>None.</Empty>)}
    </Section>
  );
}

function NotChecked({ late, reload }) {
  const [saving, setSaving] = useState(false);
  async function link(peerId, calendarId) {
    setSaving(true);
    try { await api.post('/ps/late-notes/link', { peer_airtable_id: peerId, calendar_id: calendarId }); await reload(); }
    catch (ex) { alert(ex.message); }
    finally { setSaving(false); }
  }
  const { data, busy } = late;
  if (!data) return <Section title="Peers I can’t check"><Empty>{late.error ? 'InSync couldn’t be read.' : 'Reading your peers’ InSync calendars…'}</Empty></Section>;
  const all = uncheckedPeers(late), wait = saving || busy;
  const group = (title, text, state) => {
    const rows = all.filter(p => p.state === state);
    return rows.length > 0 && (
      <div style={{ marginTop: 20 }}>
        <h3>{title} ({rows.length})</h3><p className="sub" style={{ marginBottom: 8 }}>{text}</p>
        {rows.map(p => <Unchecked key={p.peer_airtable_id} p={p} calendars={data.unlinked_calendars} busy={wait} link={link} />)}
      </div>
    );
  };
  return (
    <Section title={`Peers I can’t check (${all.length})`} actions={<button className="btn" onClick={() => reload(true)} disabled={busy}>{busy ? 'Checking InSync…' : 'Check InSync now'}</button>}>
      {!all.length && <Empty>Everyone is checked.</Empty>}
      {group('Spelled differently in InSync', 'If it’s the same person, press Yes. You only do it once.', 'confirm')}
      {group('InSync won’t show me their calendar', 'Whoever manages InSync has to give you access. Then press Check InSync now.', 'not_visible')}
      {group('Some days didn’t load', 'Late notes on those days may be missing.', 'unread')}
    </Section>
  );
}

// A peer with a problem, in words. Opens to the notes that are late now.
function Trouble({ p, onLate }) {
  const [open, setOpen] = useState(false);
  const past = p.t.late + p.t.unsigned;
  return (
    <div className="peer">
      <button type="button" className={`tr${open ? ' open' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <Chevron open={open} />
        <span className="b">{p.name}</span>
        <span>{p.now.length ? <span className="red">{plural(p.now.length, 'note')} late now</span> : <span className="sub">nothing late now</span>}</span>
        <span>{p.pct === null ? <span className="sub">no dated notes</span> : <><span className={p.pct < GOAL ? 'red' : 'grn'}>{p.pct}% on time</span> <span className="sub">({p.t.on_time} of {dated(p.t)})</span></>}{p.blind && <span className="amb"> · can’t fully check</span>}</span>
      </button>
      {open && (
        <div className="pd">
          {[...p.now].sort((a, b) => a.date.localeCompare(b.date)).map(s => (
            <div className="late" key={s.visit_id}><span className="b">{s.client}</span><span>{day(s.date)}, {clock(s.start_minutes)}</span><span className="sub">{noteState(s)}</span><span><DueLabel s={s} /></span></div>
          ))}
          <div className="line wide" style={{ marginTop: 14 }}>
            {past > 0 && <button className="btn" onClick={onLate}>See all {past} late in the last 4 weeks</button>}
            <Link to={`/ps/peer/${p.id}`}>Open {p.name}’s page</Link>
          </div>
        </div>
      )}
    </div>
  );
}

function LateRow({ s }) {
  return (
    <div className="late" title={s.type}>
      <span className="b">{s.peer_name}</span>
      <span>{s.client}, {day(s.date)}, {clock(s.start_minutes)}</span>
      <span className="sub">{noteState(s)}</span>
      <span>{s.state === 'sent_back' ? (s.sent_back_at ? `Sent back ${new Date(s.sent_back_at).toLocaleDateString()}` : '—') : s.state === 'other_time' ? '' : <DueLabel s={s} />}</span>
    </div>
  );
}

function Unchecked({ p, calendars, busy, link }) {
  const [pick, setPick] = useState('');
  return (
    <div className="un">
      <strong>{p.peer_name}</strong>
      {p.state === 'confirm' && (
        <>
          <span>Is this the same person as the InSync name on the button?
            {p.other_provider && <strong className="red"> Careful: InSync also has “{p.other_provider}”, whose calendar you can’t see.</strong>}</span>
          {p.suggestions.map(c => <button key={c.id} className="btn btn-gold" disabled={busy} onClick={() => link(p.peer_airtable_id, c.id)}>Yes, {c.name}</button>)}
        </>
      )}
      {p.state === 'not_visible' && (
        <>
          <span>{p.lost_access ? 'You no longer have access to this calendar.' : 'You can’t see this calendar in InSync.'}{' '}
            Ask for access to {p.insync_name ? `“${p.insync_name}”` : 'their schedule'}.</span>
          <select className="form-input" value={pick} onChange={e => setPick(e.target.value)} aria-label={`Calendar for ${p.peer_name}`}>
            <option value="">Under another name?</option>
            {calendars.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          {pick && <button className="btn btn-gold" disabled={busy} onClick={() => link(p.peer_airtable_id, pick)}>Link</button>}
        </>
      )}
      {p.state === 'unread' && (
        <span>InSync didn’t show this calendar for {plural(p.unread_days.length, 'day')} ({p.unread_days.slice(0, 5).map(short).join(', ')}{p.unread_days.length > 5 ? '…' : ''}). Late notes on those days may be missing.</span>
      )}
    </div>
  );
}

// ── Peers told me it's stuck ─────────────────────────────────────

function Stuck({ current, fold }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.get('/ps/overview/stuck').then(r => { setRows(list(r)); setError(null); }).catch(ex => setError(ex.message)), []);
  useEffect(() => { load(); }, [load]);
  async function send(path, body) {
    setBusy(true);
    try { await api.post(path, body); setForm(null); await load(); }
    catch (ex) { alert(ex.message); }
    finally { setBusy(false); }
  }
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));
  const waiting = (rows || []).filter(r => !r.done_at), done = (rows || []).filter(r => r.done_at);

  return (
    <Section title={`Peers told me it’s stuck${rows ? ` (${waiting.length})` : ''}`}
      {...fold} actions={fold.open && <button className="btn" onClick={() => setForm(f => (f ? null : { peer: '', client: '', said: '' }))}>{form ? 'Cancel' : '+ Add'}</button>}>
      <p className="sub" style={{ marginTop: 10 }}>Write it down the day they tell you. The date is kept as your record.</p>
      {error && <p className="note r">Couldn’t read this list: {error}</p>}
      {form && (
        <div className="note t line" style={{ alignItems: 'flex-end' }}>
          <label className="l">Peer<select className="form-input" value={form.peer} onChange={set('peer')}><option value="">Select…</option>{current.map(p => <option key={p.period_id}>{p.peer_name}</option>)}</select></label>
          <label className="l">Client (optional)<input className="form-input" value={form.client} onChange={set('client')} /></label>
          <label className="l" style={{ flex: '1 1 220px' }}>What they told you<input className="form-input" value={form.said} onChange={set('said')} /></label>
          <button className="btn btn-gold" disabled={busy} onClick={() => send('/ps/overview/stuck', form)}>Save</button>
        </div>
      )}
      {rows && !waiting.length && <Empty>Nothing stuck.</Empty>}
      {[...waiting, ...done.slice(0, 10)].map(r => (
        <div className="late" key={r.id}>
          <span className="b">{r.peer}</span><span>{r.client ? `${r.client}: ` : ''}{r.said}</span><span className="sub">Told me {new Date(r.at).toLocaleDateString()}</span>
          <span>{r.done_at ? <span className="grn">Sorted {new Date(r.done_at).toLocaleDateString()}</span>
            : <button className="btn" disabled={busy} onClick={() => send(`/ps/overview/stuck/${r.id}/done`, {})}>Sorted out</button>}</span>
        </div>
      ))}
    </Section>
  );
}
