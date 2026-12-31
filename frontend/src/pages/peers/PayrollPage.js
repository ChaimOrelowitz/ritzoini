// Payroll: 14-day pay periods. Payroll-only accounts get this page read-only at /ps, and may
// call only GET /ps/payroll/*.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../utils/api';
import { Chevron, Empty, full, list, plural } from './ui';

export default function PayrollPage({ readOnly = false }) {
  const [periods, setPeriods] = useState(null);
  const [open, setOpen] = useState(undefined);
  const load = useCallback(async () => {
    const p = list(await api.get('/ps/payroll/periods').catch(() => []));
    setPeriods(p);
    setOpen(o => (o === undefined ? p.find(x => !x.open)?.start || p[0]?.start || null : o));
  }, []);
  useEffect(() => { load(); }, [load]);

  return (
    <div className="pz">
      <h1>{readOnly ? 'Payroll Report' : 'Payroll'}</h1>
      {!periods ? <Empty>Loading…</Empty> : !periods.length ? <Empty>No pay periods yet. Add an assignment first.</Empty> : (
        <>
          <p className="sub" style={{ margin: '8px 0 16px' }}>
            26 pay periods a year, 14 days each.{!readOnly && ' Finalizing freezes the numbers so later date edits can’t change a report you already sent.'}
          </p>
          {periods.map(p => <Period key={p.start} p={p} expanded={open === p.start} readOnly={readOnly}
            onToggle={() => setOpen(open === p.start ? null : p.start)} reload={load} />)}
        </>
      )}
    </div>
  );
}

function Period({ p, expanded, onToggle, reload, readOnly }) {
  const [rep,  setRep]  = useState(null);
  const [busy, setBusy] = useState(false);
  const report = useCallback(() => api.get(`/ps/payroll/report?start=${p.start}`), [p.start]);

  useEffect(() => {
    if (!expanded) return;
    report().then(setRep).catch(ex => alert(ex.message));
  }, [expanded, report]);

  // Do something to this period, then show what the server now holds.
  async function change(fn) {
    setBusy(true);
    try { await fn(); setRep(await report()); await reload(); }
    catch (ex) { alert(ex.message); }
    finally { setBusy(false); }
  }
  function finalize(replace) {
    if (p.open && !window.confirm(
      `This pay period runs through ${full(p.end)} and hasn’t ended yet. ` +
      `Finalizing now freezes a partial count. Continue?`)) return;
    change(() => api.post('/ps/payroll/finalize', { start: p.start, replace, allow_incomplete: p.open }));
  }
  function setFlag(patch) {
    if (rep?.snapshot) change(() => api.patch(`/ps/payroll/snapshots/${rep.snapshot.id}`, patch));
  }
  function unfinalize() {
    if (!window.confirm('Un-finalize this period? The frozen snapshot sent to billing will be deleted.')) return;
    change(() => api.delete(`/ps/payroll/snapshots/${rep.snapshot.id}`));
  }
  // A bare <a href> would 401 -- these routes need the JWT attached.
  async function download(kind) {
    try { await api.download(`/ps/payroll/report.${kind}?start=${p.start}`, `peer-payroll-${p.start}.${kind}`); }
    catch (ex) { alert(ex.message); }
  }
  async function copyEmail() {
    try {
      const { subject, body } = await api.get(`/ps/payroll/email-text?start=${p.start}`);
      await navigator.clipboard.writeText(`Subject: ${subject}\n\n${body}`);
      alert('Email text copied to clipboard.');
    } catch (ex) { alert(ex.message); }
  }

  const head = ['Peer', 'Assigned', 'Removed', 'From', 'Through', 'Days', 'Calculation', 'Amount'];
  return (
    <div className="per">
      <button type="button" aria-expanded={expanded} onClick={onToggle}>
        <Chevron open={expanded} />
        <span className="b">{full(p.start)} – {full(p.end)}</span>
        <span className="sub">pay {full(p.pay_date)}</span>
        {p.open      && <span className="tag">projected</span>}
        {p.drifted   && <span className="tag a">dates changed since finalized</span>}
        {p.finalized && <span className="tag g">finalized</span>}
        {p.sent      && <span className="tag">sent</span>}
        {p.paid      && <span className="tag">paid</span>}
        <span className="sub">{plural(p.totals?.peers ?? 0, 'peer')}</span>
        <span className="amt">{p.totals?.total}</span>
      </button>
      {expanded && (
        <div>
          {p.open && <p className="note t">This period runs through {full(p.end)}. These totals assume everyone currently assigned stays to the end. They’re a projection, not an earned amount.</p>}
          {rep?.drifted && <p className="note">Assignment dates have changed since this was finalized. The frozen report shows {rep.totals.total}; today’s dates would give {rep.live_totals?.total}. Re-finalize to update it, or leave it as the record of what you sent.</p>}
          {!rep ? <Empty>Loading…</Empty> : (
            <>
              <table className="stack">
                <thead><tr>{head.map(h => <th key={h} className={['Days', 'Amount'].includes(h) ? 'num' : undefined}>{h}</th>)}</tr></thead>
                <tbody>
                  {rep.rows.map(r => (
                    <tr key={r.period_id}>
                      <td className="b">{r.peer_name}</td>
                      <td data-l="Assigned">{full(r.entered_on)}</td>
                      <td data-l="Removed">{full(r.left_on)}</td>
                      <td data-l="From">{full(r.counted_from)}</td>
                      <td data-l="Through">{full(r.counted_through)}</td>
                      <td data-l="Days" className="num">{r.days}</td>
                      <td data-l="Calculation" className="sub">{r.calculation}</td>
                      <td data-l="Amount" className="num b">{r.amount}</td>
                    </tr>
                  ))}
                  <tr>
                    <td className="b" colSpan={5}>{rep.totals.peers} peers · {rep.totals.peer_days} peer-days</td>
                    <td data-l="Days" className="num b">{rep.totals.peer_days}</td>
                    <td data-l="" />
                    <td data-l="Total" className="num b">{rep.totals.total}</td>
                  </tr>
                </tbody>
              </table>
              <div className="line" style={{ marginTop: 14 }}>
                <button className="btn" onClick={() => download('pdf')}>Download PDF</button>
                <button className="btn" onClick={() => download('csv')}>Download CSV</button>
                <button className="btn" onClick={copyEmail}>Copy email text</button>
                {!readOnly && (!rep.finalized
                  ? <button className="btn btn-gold" onClick={() => finalize(false)} disabled={busy}>Finalize period</button>
                  : <>
                      <button className="btn" onClick={() => finalize(true)} disabled={busy}>Re-finalize</button>
                      <button className="btn btn-danger" onClick={unfinalize} disabled={busy}>Un-finalize</button>
                      <label className="line"><input type="checkbox" checked={!!rep.snapshot?.sent_to_billing_at} disabled={busy} onChange={e => setFlag({ sent: e.target.checked })} />Sent to billing</label>
                      <label className="line"><input type="checkbox" checked={!!rep.snapshot?.paid} disabled={busy} onChange={e => setFlag({ paid: e.target.checked })} />Paid</label>
                      {rep.snapshot?.paid_at && <span className="sub">paid {new Date(rep.snapshot.paid_at).toLocaleDateString()}</span>}
                    </>)}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
