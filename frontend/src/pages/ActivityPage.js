import { useState, useEffect, useCallback } from 'react';
import { api } from '../utils/api';

// Admin-only running log of Co-Sign and session-locking activity
// (backend: routes/activity.js, utils/activityLog.js).

const DEFAULT_USER = 'office@corsolutions.io';
const PAGE = 100;
const TZ = 'America/New_York';

const ACTIONS = {
  pull:            { label: 'Pulled',          color: '#1d4ed8', bg: '#dbeafe' },
  review_batch:    { label: 'AI review',       color: '#6d28d9', bg: '#ede9fe' },
  sign:            { label: 'Signed',          color: '#12855C', bg: '#dcfce7' },
  reopen:          { label: 'Reopened',        color: '#b45309', bg: '#fef3c7' },
  lock:            { label: 'Locked',          color: '#12855C', bg: '#dcfce7' },
  unlock:          { label: 'Unlocked',        color: '#b91c1c', bg: '#fee2e2' },
  ready_to_lock:   { label: 'Ready to Lock',   color: '#0e7490', bg: '#cffafe' },
  unready_to_lock: { label: 'Cleared Ready',   color: '#b91c1c', bg: '#fee2e2' },
  zoho_ready:      { label: 'Zoho → Ready',    color: '#0e7490', bg: '#cffafe' },
  zoho_locked:     { label: 'Zoho → Locked',   color: '#12855C', bg: '#dcfce7' },
};

const dayKey  = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });
const dayName = iso => new Date(iso).toLocaleDateString('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const timeOf  = iso => new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const shortWho = email => (email ? email.split('@')[0] : 'Automatic');

function Chip({ action }) {
  const a = ACTIONS[action] || { label: action, color: 'var(--gray-600)', bg: 'var(--gray-100)' };
  return (
    <span style={{ display: 'inline-block', minWidth: 96, textAlign: 'center', fontSize: '0.72rem', fontWeight: 600,
                   padding: '3px 8px', borderRadius: 999, color: a.color, background: a.bg, flexShrink: 0 }}>
      {a.label}
    </span>
  );
}

// What sits under an entry when it's opened: the notes or sessions it touched.
function Details({ d }) {
  const rows = [];
  for (const n of d.notes || []) rows.push(
    <div key={'n' + n.eid} style={{ padding: '3px 0' }}>
      <strong>{n.patient || `Encounter ${n.eid}`}</strong>
      {n.peer && <span style={{ color: 'var(--gray-500)' }}> · peer {n.peer}</span>}
      {n.visit_date && <span style={{ color: 'var(--gray-500)' }}> · {n.visit_date}</span>}
      {n.ok === false && <span style={{ color: '#b91c1c' }}> · failed{n.message ? `: ${n.message}` : ''}</span>}
      {n.reason && <div style={{ color: 'var(--gray-600)', whiteSpace: 'pre-wrap', margin: '2px 0 4px 12px' }}>“{n.reason}”</div>}
    </div>);
  for (const s of d.sessions || []) rows.push(
    <div key={'s' + s.session_id} style={{ padding: '3px 0' }}>
      <strong>{s.group || 'Session'}</strong>
      {s.session_date && <span style={{ color: 'var(--gray-500)' }}> · {s.session_date}</span>}
      {s.session_number != null && <span style={{ color: 'var(--gray-500)' }}> · #{s.session_number}</span>}
      {s.zoho_modified_by && <span style={{ color: 'var(--gray-500)' }}> · changed in Zoho by {s.zoho_modified_by}
        {s.zoho_modified_at ? ` at ${timeOf(s.zoho_modified_at)}` : ''}</span>}
    </div>);
  for (const e of d.errors || []) rows.push(
    <div key={'e' + e.eid} style={{ color: '#b91c1c', padding: '3px 0' }}>Encounter {e.eid}: {e.message}</div>);
  if (d.zoho && d.zoho !== 'updated') rows.push(<div key="z" style={{ color: '#b45309' }}>Zoho: {d.zoho}</div>);
  if (d.error) rows.push(<div key="err" style={{ color: '#b91c1c' }}>{d.error}</div>);
  if (d.stats) rows.push(
    <div key="st" style={{ color: 'var(--gray-600)' }}>
      {Object.entries(d.stats).filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k}: ${v}`).join(' · ')}
    </div>);
  if (d.backfilled) rows.push(
    <div key="bf" style={{ color: 'var(--gray-400)', fontStyle: 'italic' }}>Reconstructed from earlier records when the log was set up.</div>);
  return rows.length ? <div style={{ fontSize: '0.8rem', margin: '6px 0 2px 168px' }}>{rows}</div> : null;
}

function Entry({ e }) {
  const [open, setOpen] = useState(false);
  const d = e.details || {};
  const hasMore = (d.notes?.length || d.sessions?.length || d.errors?.length || d.error || d.stats || d.backfilled
                   || (d.zoho && d.zoho !== 'updated'));
  return (
    <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--gray-100)', cursor: hasMore ? 'pointer' : 'default' }}
         onClick={() => hasMore && setOpen(o => !o)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: '0.86rem' }}>
        <span style={{ width: 62, color: 'var(--gray-500)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{timeOf(e.at)}</span>
        <Chip action={e.action} />
        <span style={{ flex: 1, minWidth: 0 }}>{e.summary}</span>
        <span style={{ color: e.user_email ? 'var(--navy)' : 'var(--gray-400)', fontSize: '0.78rem', flexShrink: 0 }}>
          {shortWho(e.user_email)}
        </span>
        <span style={{ width: 12, color: 'var(--gray-400)', flexShrink: 0 }}>{hasMore ? (open ? '▾' : '▸') : ''}</span>
      </div>
      {open && <Details d={d} />}
    </div>
  );
}

export default function ActivityPage() {
  const [users, setUsers]   = useState([]);
  const [user, setUser]     = useState(DEFAULT_USER);
  const [auto, setAuto]     = useState(true);
  const [area, setArea]     = useState('');
  const [items, setItems]   = useState(null);
  const [more, setMore]     = useState(false);
  const [error, setError]   = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => { api.getActivityUsers().then(setUsers).catch(() => {}); }, []);

  const params = useCallback(extra => {
    const p = { limit: PAGE, ...extra };
    if (user) { p.user = user; if (auto) p.auto = '1'; }
    if (area) p.area = area;
    return p;
  }, [user, auto, area]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const rows = await api.getActivity(params());
      setItems(rows); setMore(rows.length === PAGE);
    } catch (err) { setError(err.message); setItems([]); }
    finally { setLoading(false); }
  }, [params]);

  useEffect(() => { load(); }, [load]);
  // A running log: refresh every minute while the page is open.
  useEffect(() => { const t = setInterval(load, 60000); return () => clearInterval(t); }, [load]);

  async function loadOlder() {
    if (!items?.length) return;
    setLoading(true);
    try {
      const rows = await api.getActivity(params({ before: items[items.length - 1].at }));
      setItems(cur => [...cur, ...rows]); setMore(rows.length === PAGE);
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }

  const days = [];
  for (const e of items || []) {
    const k = dayKey(e.at);
    if (!days.length || days[days.length - 1].key !== k) days.push({ key: k, name: dayName(e.at), entries: [] });
    days[days.length - 1].entries.push(e);
  }

  const missingTable = /activity_log/.test(error);

  return (
    <div>
      <div className="page-header" style={{ alignItems: 'flex-start' }}>
        <div>
          <h2 style={{ margin: 0 }}>Activity Log</h2>
          <p style={{ margin: '4px 0 0', color: 'var(--gray-500)', fontSize: '0.88rem' }}>
            Co-Sign (pulling, reviewing, signing, reopening) and session locking, newest first. Only you can see this page.
          </p>
        </div>
        <button className="btn btn-primary btn-sm" onClick={load} disabled={loading}>{loading ? 'Loading…' : '↻ Refresh'}</button>
      </div>

      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16, fontSize: '0.84rem' }}>
        <label>Person{' '}
          <select value={user} onChange={e => setUser(e.target.value)}
                  style={{ fontSize: '0.84rem', padding: '5px 7px', borderRadius: 6, border: '1px solid var(--gray-300)' }}>
            <option value="">Everyone</option>
            {[...new Set([DEFAULT_USER, ...users])].map(u => <option key={u} value={u}>{u}</option>)}
          </select>
        </label>
        {user && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />
            Include automatic Zoho syncs
          </label>
        )}
        <div style={{ display: 'flex', gap: 6 }}>
          {[['', 'All'], ['cosign', 'Co-Sign'], ['locking', 'Locking']].map(([v, l]) => (
            <button key={v} className={`btn btn-sm ${area === v ? 'btn-primary' : 'btn-outline'}`} onClick={() => setArea(v)}>{l}</button>
          ))}
        </div>
      </div>

      {error && (
        <div className="alert alert-error" style={{ margin: '0 0 14px' }}>
          {missingTable
            ? 'The activity_log table doesn’t exist yet — paste backend/db/activity_log.sql into the Supabase SQL editor and run it.'
            : error}
        </div>
      )}

      {items === null ? <div className="loading-screen"><div className="spinner" /></div> : (
        <>
          {!days.length && !error && <div className="card" style={{ padding: 20, color: 'var(--gray-500)' }}>No activity yet.</div>}
          {days.map(day => (
            <div key={day.key} className="card" style={{ marginBottom: 14, overflow: 'hidden' }}>
              <div style={{ padding: '9px 16px', background: 'var(--gray-50, #f8fafc)', borderBottom: '1px solid var(--gray-100)',
                            fontWeight: 600, color: 'var(--navy)', fontSize: '0.86rem' }}>
                {day.name} <span style={{ color: 'var(--gray-400)', fontWeight: 400 }}>· {day.entries.length} entr{day.entries.length === 1 ? 'y' : 'ies'}</span>
              </div>
              {day.entries.map(e => <Entry key={e.id} e={e} />)}
            </div>
          ))}
          {more && (
            <div style={{ textAlign: 'center', margin: '8px 0 24px' }}>
              <button className="btn btn-outline btn-sm" onClick={loadOlder} disabled={loading}>Load older</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
