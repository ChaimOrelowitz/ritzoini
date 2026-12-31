// Start and end dates on the caseload: add, correct or delete a stint. These drive payroll.
import { useState } from 'react';
import { api } from '../../utils/api';
import { Empty, full, Modal, span, Table, today } from './ui';

const blank = { peer_airtable_id: '', entered_on: '', left_on: '', note: '' };

export function AddAssignment({ knownPeers, onDone }) {
  const [form, setForm] = useState(blank);
  const [busy, setBusy] = useState(false);
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));
  async function add() {
    if (!form.peer_airtable_id || !form.entered_on) return alert('Pick a peer and an assignment date.');
    setBusy(true);
    try {
      const peer = knownPeers.find(p => p.airtable_id === form.peer_airtable_id);
      await api.post('/ps/caseload/periods', { ...form, peer_name: peer?.peer_name, left_on: form.left_on || null });
      await onDone();
    } catch (ex) { alert(ex.message); }
    finally { setBusy(false); }
  }
  return (
    <div className="note t line" style={{ alignItems: 'flex-end' }}>
      <label className="l">Peer
        <select className="form-input" value={form.peer_airtable_id} onChange={set('peer_airtable_id')}>
          <option value="">Select…</option>
          {knownPeers.map(p => <option key={p.airtable_id} value={p.airtable_id}>{p.peer_name}</option>)}
        </select></label>
      <label className="l">Start date<input type="date" className="form-input" value={form.entered_on} onChange={set('entered_on')} /></label>
      <label className="l">End date (optional)<input type="date" className="form-input" value={form.left_on} onChange={set('left_on')} /></label>
      <label className="l" style={{ flex: '1 1 160px' }}>Note<input className="form-input" value={form.note} onChange={set('note')} /></label>
      <button className="btn btn-gold" onClick={add} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
    </div>
  );
}

// `phones` (peer id → phone) adds the peer and phone columns, for a list of several peers.
export function AssignmentTable({ rows, reload, phones = null }) {
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await api.patch(`/ps/caseload/periods/${edit.id}`, { entered_on: edit.entered_on, left_on: edit.left_on || null, note: edit.note || null });
      setEdit(null); await reload();
    } catch (ex) { alert(ex.message); }
    finally { setBusy(false); }
  }
  async function remove(p) {
    if (!window.confirm(`Delete this assignment row for ${p.peer_name}? This changes payroll.`)) return;
    try { await api.delete(`/ps/caseload/periods/${p.id}`); await reload(); }
    catch (ex) { alert(ex.message); }
  }
  const set = k => e => setEdit(v => ({ ...v, [k]: e.target.value }));

  if (!rows.length) return <Empty>None.</Empty>;
  return (
    <>
      <Table head={[...(phones ? ['Peer', 'Phone'] : []), 'Start', 'End', 'Days', 'Source', 'Note', '']} rows={rows.map(p => ({ key: p.id, cells: [
        ...(phones ? [p.peer_name, phones[p.peer_airtable_id] || '—'] : []),
        full(p.entered_on), p.left_on ? full(p.left_on) : <span className="tag">current</span>, span(p.entered_on, p.left_on || today()), p.source, p.note || '',
        <span className="line" style={{ flexWrap: 'nowrap' }}>
          <button className="btn btn-xs" onClick={() => setEdit({ ...p })}>Edit</button>
          <button className="btn btn-danger btn-xs" aria-label={`Delete ${p.peer_name}`} onClick={() => remove(p)}>✕</button>
        </span>] }))} />
      {edit && (
        <Modal title={edit.peer_name} onClose={() => setEdit(null)}
          subtitle="Editing these changes payroll. Leave the end date empty if the peer is still on your caseload.">
          <div style={{ display: 'grid', gap: 12 }}>
            <label className="l">Start date<input type="date" className="form-input" value={edit.entered_on || ''} onChange={set('entered_on')} /></label>
            <label className="l">End date<input type="date" className="form-input" value={edit.left_on || ''} onChange={set('left_on')} /></label>
            <label className="l">Note<input className="form-input" value={edit.note || ''} onChange={set('note')} /></label>
            <div className="line">
              <button className="btn btn-gold" onClick={save} disabled={busy}>Save</button>
              <button className="btn" onClick={() => setEdit(null)}>Cancel</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
