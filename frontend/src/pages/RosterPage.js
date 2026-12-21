import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../utils/api';
import CreateGroupModal from '../components/admin/CreateGroupModal';

const DAY_ORDER = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ZOHO_ORG = '871314197';
const zohoSessionUrl = (id) => `https://crm.zoho.com/crm/org${ZOHO_ORG}/tab/Session/${id}`;

function fmtDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd || '');
  return m ? `${m[2]}/${m[3]}/${m[1]}` : (ymd || '—');
}
function fmtTime(hm) {
  const m = /^(\d{1,2}):(\d{2})/.exec(hm || '');
  if (!m) return '';
  const h = +m[1];
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
}
// Zoho Status ("Active" / "Completed") → a css-safe key for badges + filtering.
function statusKey(s) {
  return String(s || '').trim().toLowerCase();
}
// Activity minus the numbers, e.g. "Surprise Crafts 5:20" → "Surprise Crafts".
function activityText(a) {
  return String(a || '').replace(/\d[\d:.]*/g, '').replace(/\s+/g, ' ').trim();
}

// Small horizontal bar chart: groups per Zoho therapist, for the selected
// status filter. One series, so no legend; your bar is the darker shade, every
// bar carries its count, and hovering shows the active / completed split.
const FILTER_LABEL = { active: 'Active', completed: 'Completed', total: 'All' };
function TherapistChart({ counts, failed, filter }) {
  const rows = (counts || [])
    .map(r => ({ ...r, n: r[filter] ?? r.total }))
    .filter(r => r.n > 0)
    .sort((a, b) => (b.is_me - a.is_me) || (b.n - a.n));   // you first, then most groups
  const note = { fontSize: '0.78rem', color: 'var(--gray-600)' };
  return (
    <div className="stat-card" style={{ padding: '12px 16px' }}>
      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--gray-500)', textTransform: 'uppercase',
                    letterSpacing: '0.04em', marginBottom: 6 }}>
        {FILTER_LABEL[filter]} groups by therapist
      </div>
      {failed && <div style={{ ...note, color: '#b91c1c', fontWeight: 600 }}>Sync unsuccessful</div>}
      {!counts && !failed && <div style={note}>Loading…</div>}
      {counts && !rows.length && <div style={note}>No groups.</div>}
      {/* Two columns of name + count — compact, no bars. */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: 18 }}>
        {rows.map(r => (
          <div key={r.therapist}
               title={`${r.therapist}: ${r.active} active · ${r.completed} completed · ${r.total} total`}
               style={{ display: 'flex', alignItems: 'baseline', gap: 6, padding: '2px 0', fontSize: '0.8rem',
                        borderBottom: '1px solid var(--gray-100)' }}>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                           color: r.is_me ? 'var(--navy)' : 'var(--gray-700)', fontWeight: r.is_me ? 700 : 400 }}>
              {r.is_me ? 'You' : r.therapist}
            </span>
            <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700,
                           color: r.is_me ? 'var(--navy)' : 'var(--gray-700)' }}>{r.n}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const th = { padding: '8px 12px', textAlign: 'left', fontWeight: 600, color: 'var(--gray-500)', fontSize: '0.68rem', textTransform: 'uppercase', letterSpacing: '0.04em', whiteSpace: 'nowrap' };
// The last Zoho sync's report (button or hourly), saved by the backend after
// every run. Lines appear only for things that happened; errors are red.
// Session times step (backend utils/zohoSchedule): what it changed, or would
// change while it's in preview, and what it left for a person to look at.
function ScheduleReport({ s }) {
  const [open, setOpen] = useState(false);
  if (!s) return null;
  const preview = s.mode !== 'apply';
  const n = (s.sessionChangeCount ?? s.sessionChanges?.length ?? 0) + (s.groupChanges?.length || 0);
  const nReview = s.reviewCount ?? s.review?.length ?? 0;
  const head = preview
    ? `Session times (preview, nothing changed): would change ${n}, ${nReview} to review`
    : `Session times: changed ${n}, ${nReview} to review`;
  const row = { padding: '1px 0 1px 14px', color: 'var(--gray-700)' };
  return (
    <div style={{ marginTop: 4 }}>
      <button onClick={() => setOpen(o => !o)} style={{ ...linkBtn, color: preview ? '#b45309' : 'var(--gray-700)', textDecoration: 'none', fontSize: '0.82rem' }}>
        {open ? '▾' : '▸'} {head}
      </button>
      {open && (
        <div style={{ marginTop: 4 }}>
          {(s.groupChanges || []).map((c, i) => (
            <div key={'g' + i} style={row}>{c.group}: group time {fmtTime(c.old)} → {fmtTime(c.new)}</div>
          ))}
          {(s.sessionChanges || []).map((c, i) => (
            <div key={'s' + i} style={row}>{c.group}, {fmtDate(c.date)}: {fmtTime(c.old)} → {fmtTime(c.new)} <span style={{ color: 'var(--gray-500)' }}>({c.why})</span></div>
          ))}
          {s.sessionChangeCount > (s.sessionChanges || []).length && <div style={row}>…and {s.sessionChangeCount - s.sessionChanges.length} more</div>}
          {!!nReview && <div style={{ fontWeight: 600, color: 'var(--navy)', marginTop: 6 }}>Needs review</div>}
          {(s.review || []).map((c, i) => (
            <div key={'r' + i} style={row}>{c.group}{c.date ? `, ${fmtDate(c.date)}` : ''}: {c.reason}</div>
          ))}
          {s.reviewCount > (s.review || []).length && <div style={row}>…and {s.reviewCount - s.review.length} more</div>}
        </div>
      )}
    </div>
  );
}

const SOURCE_LABEL = { manual: 'Sync button', hourly: 'hourly automatic sync', scheduler: 'scheduled sync' };
function SyncReport({ r }) {
  if (!r) return null;
  const when = new Date(r.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const who = r.source === 'manual' && r.by ? ` by ${r.by.split('@')[0]}` : '';
  const lines = [];
  if (r.ok) {
    lines.push(`Fetched ${r.fetched ?? 0} Zoho groups (all therapists)` + (r.linked ? `, linked ${r.linked} to existing Ritzoini groups` : ''));
    if (r.autoAdded?.length) lines.push(`Auto-added ${r.autoAdded.length} new group${r.autoAdded.length !== 1 ? 's' : ''}: ${r.autoAdded.map(g => g.name).join(', ')}`);
    if (r.cancelled) lines.push(`Cancelled ${r.cancelled} session${r.cancelled !== 1 ? 's' : ''} to match Zoho` + (r.skippedLocked ? ` (skipped ${r.skippedLocked} locked)` : ''));
    for (const x of r.extended || []) lines.push(`Extended ${x.group} to ${fmtDate(x.new_end)} (+${x.added} session${x.added !== 1 ? 's' : ''})`);
    if (r.instructorsLinked || r.instructorsCreated)
      lines.push(`Instructors: linked ${r.instructorsLinked}` + (r.instructorsCreated ? `, added ${r.instructorsCreated} new` : ''));
    if (lines.length === 1) lines.push('No other changes.');
  }
  const errs = r.ok ? (r.stepErrors || []) : [r.error || 'Sync failed'];
  return (
    <div className="stat-card" style={{ padding: '12px 16px', marginBottom: 18, fontSize: '0.82rem',
                                        borderColor: errs.length ? '#fecaca' : undefined }}>
      <div style={{ fontWeight: 600, color: r.ok ? 'var(--navy)' : '#b91c1c', marginBottom: 6 }}>
        {r.ok ? 'Last sync' : 'Last sync unsuccessful'}
        <span style={{ fontWeight: 400, color: 'var(--gray-600)' }}> · {when} · {SOURCE_LABEL[r.source] || r.source}{who}</span>
      </div>
      {lines.map((l, i) => <div key={i} style={{ color: 'var(--gray-700)', padding: '1px 0' }}>{l}</div>)}
      {r.ok && <ScheduleReport s={r.schedule} />}
      {errs.map((e, i) => <div key={'e' + i} style={{ color: '#b91c1c', padding: '1px 0' }}>⚠ {e}</div>)}
    </div>
  );
}

const linkBtn = { background: 'none', border: 'none', padding: 0, color: 'var(--gray-500)', cursor: 'pointer', textDecoration: 'underline' };
const td = { padding: '8px 12px', fontSize: '0.82rem', color: 'var(--gray-700)', verticalAlign: 'top' };

export default function RosterPage() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);

  const [instructors, setInstructors] = useState([]);
  const [filter, setFilter] = useState('active');
  const [collapsed, setCollapsed] = useState(() => new Set());   // days folded shut; all open by default
  const [counts, setCounts] = useState(null);                     // groups per therapist (chart)
  const [countsFailed, setCountsFailed] = useState(false);
  const [lastSync, setLastSync] = useState(null);
  const toggleDay = day => setCollapsed(cur => {
    const next = new Set(cur);
    next.has(day) ? next.delete(day) : next.add(day);
    return next;
  });
  const load = useCallback(async () => {
    try {
      const [r, ins, tc, ls] = await Promise.all([
        api.getRoster(), api.getInstructors().catch(() => []), api.getTherapistCounts().catch(() => null),
        api.getLastZohoSync().catch(() => null),
      ]);
      setLastSync(ls);
      setRows(r);
      setCounts(tc);
      setCountsFailed(!tc);
      setInstructors((ins || []).slice().sort((a, b) => (a.last_name || '').localeCompare(b.last_name || '')));
      return r;
    } catch (err) { setError(err.message); setCountsFailed(true); return []; }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function linkInstructor(zohoInstructorId, ritzId) {
    try { await api.linkZohoInstructor(zohoInstructorId, ritzId || null); await load(); }
    catch (err) { setError('Link failed: ' + err.message); }
  }

  const [addPrefill, setAddPrefill] = useState(null); // { _zohoId, ...form fields }

  function startAdd(g) {
    const desc = [
      g.group_name,
      activityText(g.group_activity),
      g.group_type,
      g.age_range && `Ages ${g.age_range}`,
    ].filter(Boolean).join(' · ');
    setAddPrefill({
      _zohoId:         g.id,
      group_name:      g.group_name,
      internal_name:   g.session_code || g.group_name,
      description:     desc,
      supervisor_name: 'Chaim Orelowitz Supervisor',
      instructor_id:   g.ritzoini_instructor_id || '',
      start_date:      g.start_date || '',
      end_date:        g.end_date || '',
      start_time:      g.start_time || '',
      ecw_time:        g.start_time || '',
      total_sessions:  g.how_many_sessions || '',
    });
  }

  async function onGroupCreated(created) {
    const zid = addPrefill?._zohoId;
    if (created?.id && zid) {
      try { await api.updateGroup(created.id, { zoho_session_id: zid }); }
      catch (err) { setError('Group created, but linking to Zoho failed: ' + err.message); }
    }
    setAddPrefill(null);
    await load();
  }

  // The backend saves a report of every sync run; reloading picks it up and
  // the Sync report panel shows it — on failure too.
  async function sync() {
    setSyncing(true); setError('');
    try { await api.syncZohoGroups(); }
    catch (err) { setError('Sync failed: ' + err.message); }
    finally { await load(); setSyncing(false); }
  }


  if (!rows && !error) return <div className="loading-screen"><div className="spinner" /></div>;

  const all = rows || [];
  const stats = {
    total:     all.length,
    active:    all.filter(g => statusKey(g.status) === 'active').length,
    completed: all.filter(g => statusKey(g.status) === 'completed').length,
  };
  const visible = filter === 'total' ? all : all.filter(g => statusKey(g.status) === filter);

  const byDay = {};
  visible.forEach(g => { (byDay[g.class_day || 'Unscheduled'] ||= []).push(g); });
  // Within each day, order groups by start time (early → late; blanks last).
  Object.values(byDay).forEach(list =>
    list.sort((a, b) => (a.start_time || '99:99').localeCompare(b.start_time || '99:99')));
  const days = Object.keys(byDay).sort((a, b) => {
    const ia = DAY_ORDER.indexOf(a), ib = DAY_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const missingPhones = (rows || []).filter(g => g.phone_missing).length;

  return (
    <div style={{ padding: '28px 32px', maxWidth: 1240, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 12 }}>
        <h2 style={{ margin: 0, color: 'var(--navy)', fontWeight: 700 }}>Roster</h2>
        <button className="btn btn-outline btn-sm" onClick={sync} disabled={syncing} style={{ color: '#6941C6' }}>
          {syncing ? 'Syncing…' : '↻ Sync from Zoho'}
        </button>
      </div>
      <p style={{ margin: '0 0 18px', fontSize: '0.85rem', color: 'var(--gray-500)' }}>
        Your groups, synced from Zoho. {visible.length} group{visible.length !== 1 ? 's' : ''}
        {missingPhones > 0 && (
          <span style={{ color: '#b45309', fontWeight: 600 }}> · ⚠ {missingPhones} missing an instructor phone</span>
        )}
      </p>

      {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}
      <SyncReport r={lastSync} />

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'stretch', marginBottom: 24 }}>
      <div className="stats-row" style={{ marginBottom: 0, flex: '1 1 480px', alignContent: 'start' }}>
        {[
          { key: 'total',     label: 'Total Groups', value: stats.total,     color: 'var(--navy)' },
          { key: 'active',    label: 'Active',       value: stats.active,    color: '#10b981'     },
          { key: 'completed', label: 'Completed',    value: stats.completed, color: '#6b7280'     },
        ].map(({ key, label, value, color }) => (
          <div
            key={key}
            className="stat-card"
            onClick={() => setFilter(key)}
            style={{
              cursor: 'pointer',
              outline: filter === key ? `2px solid ${color}` : '2px solid transparent',
              transition: 'outline 0.15s, box-shadow 0.15s',
              boxShadow: filter === key ? `0 0 0 1px ${color}20` : undefined,
            }}
          >
            <div className="stat-value" style={{ color }}>{value}</div>
            <div className="stat-label">{label}</div>
          </div>
        ))}
      </div>
      <div style={{ flex: '0 1 340px', minWidth: 260 }}>
        <TherapistChart counts={counts} failed={countsFailed} filter={filter} />
      </div>
      </div>

      {days.length === 0 && !error && (
        <div style={{ padding: 32, textAlign: 'center', color: 'var(--gray-600)' }}>
          {all.length === 0
            ? 'No groups. Click “Sync from Zoho” to pull the latest.'
            : `No ${filter} groups.`}
        </div>
      )}

      {days.length > 1 && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12, margin: '-10px 0 10px', fontSize: '0.78rem' }}>
          <button onClick={() => setCollapsed(new Set())} style={linkBtn}>Expand all</button>
          <button onClick={() => setCollapsed(new Set(days))} style={linkBtn}>Collapse all</button>
        </div>
      )}

      {days.map(day => (
        <section key={day} style={{ marginBottom: 16 }}>
          {/* Same day header as the Groups page (DashboardPage DaySection). */}
          <button onClick={() => toggleDay(day)} aria-expanded={!collapsed.has(day)}
            style={{
              width: '100%', textAlign: 'left',
              background: 'var(--navy)', color: 'white',
              border: 'none', borderRadius: 'var(--radius)',
              padding: '10px 16px', cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 10,
              fontSize: '0.95rem', fontWeight: 700, marginBottom: 8,
            }}>
            <span style={{ fontSize: '0.75rem', transition: 'transform 0.15s', display: 'inline-block',
                           transform: collapsed.has(day) ? 'rotate(0deg)' : 'rotate(90deg)' }}>▶</span>
            {day}
            <span style={{ marginLeft: 'auto', fontSize: '0.8rem', fontWeight: 400, opacity: 0.8 }}>
              {byDay[day].length} group{byDay[day].length !== 1 ? 's' : ''}
            </span>
          </button>
          {!collapsed.has(day) && <div style={{ border: '1px solid var(--gray-200)', borderRadius: 'var(--radius)', overflow: 'hidden', overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: 'var(--gray-50)', borderBottom: '1px solid var(--gray-200)' }}>
                  {['Time', 'Group Name', 'Activity', 'Instructor', 'Start', 'End', 'Gender', 'Age', 'Cancellations', 'On Ritzoini'].map(h => (
                    <th key={h} style={th}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {byDay[day].map(g => (
                  <tr key={g.id} style={{ borderBottom: '1px solid var(--gray-100)' }}>
                    <td style={{ ...td, whiteSpace: 'nowrap', fontWeight: 600, color: 'var(--navy)' }}>
                      {fmtTime(g.start_time) || '—'}
                      {g.on_ritzoini && g.zoho_start_time && g.zoho_start_time !== g.start_time && (
                        <div title="Zoho's group start time is different from Ritzoini's"
                             style={{ fontSize: '0.7rem', fontWeight: 500, color: '#b45309' }}>Zoho: {fmtTime(g.zoho_start_time)}</div>
                      )}
                    </td>
                    <td style={{ ...td, fontWeight: 600 }}>
                      {g.ritzoini_group_id ? (
                        <Link to={`/groups/${g.ritzoini_group_id}`} style={{ color: 'var(--navy)', textDecoration: 'none' }}>{g.group_name}</Link>
                      ) : (
                        <a href={zohoSessionUrl(g.id)} target="_blank" rel="noreferrer" style={{ color: '#6941C6', textDecoration: 'none' }}
                           title="Not linked to a Ritzoini group — opens the Zoho record">{g.group_name} ↗</a>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                        {g.session_code && <span style={{ fontSize: '0.68rem', color: 'var(--gray-600)', fontWeight: 400 }}>{g.session_code}</span>}
                        {g.status && (
                          <span className={`badge badge-${statusKey(g.status) === 'completed' ? 'muted' : statusKey(g.status)}`} style={{ fontSize: '0.58rem', padding: '1px 7px' }}>
                            {g.status}
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={td}>{g.group_activity || '—'}</td>
                    <td style={td}>
                      {g.instructor_name || '—'}
                      {g.instructor_phone && <div style={{ fontSize: '0.72rem', color: 'var(--gray-500)' }}>{g.instructor_phone}</div>}
                      {g.phone_missing && g.zoho_instructor_id && (
                        <div style={{ marginTop: 3 }}>
                          <div style={{ fontSize: '0.7rem', color: '#b45309', marginBottom: 2 }}>⚠ no phone — link to an instructor:</div>
                          <select
                            defaultValue=""
                            onChange={e => e.target.value && linkInstructor(g.zoho_instructor_id, e.target.value)}
                            style={{ fontSize: '0.72rem', padding: '2px 4px', borderRadius: 5, border: '1px solid var(--gray-300)', maxWidth: 170 }}>
                            <option value="">— pick —</option>
                            {instructors.map(i => (
                              <option key={i.id} value={i.id}>
                                {i.first_name} {i.last_name}{i.phone ? ` · ${i.phone}` : ''}
                              </option>
                            ))}
                          </select>
                          <div style={{ fontSize: '0.66rem', color: 'var(--gray-600)', marginTop: 2 }}>
                            or <Link to="/instructors" style={{ color: 'var(--gray-500)' }}>add in Instructors</Link>
                          </div>
                        </div>
                      )}
                    </td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtDate(g.start_date)}</td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>{fmtDate(g.end_date)}</td>
                    <td style={td}>{g.group_type || '—'}</td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>
                      {g.age_range || '—'}
                      {g.client_count > 0 && <div style={{ fontSize: '0.68rem', color: 'var(--gray-600)' }}>{g.client_count} client{g.client_count !== 1 ? 's' : ''}</div>}
                    </td>
                    <td style={td}>
                      {g.cancelled_dates.length === 0
                        ? <span style={{ color: 'var(--gray-600)' }}>—</span>
                        : g.cancelled_dates.map(d => (
                            <span key={d} style={{ display: 'inline-block', background: '#fef2f2', color: '#b91c1c', borderRadius: 5, padding: '1px 6px', fontSize: '0.72rem', margin: '0 4px 4px 0', whiteSpace: 'nowrap' }}>
                              {fmtDate(d)}
                            </span>
                          ))}
                    </td>
                    <td style={{ ...td, textAlign: 'center', whiteSpace: 'nowrap' }}>
                      {g.on_ritzoini ? (
                        <span style={{ color: '#12855C', fontWeight: 700 }}>✓</span>
                      ) : (
                        <button onClick={() => startAdd(g)}
                          style={{ fontSize: '0.68rem', fontWeight: 600, color: '#6941C6', background: 'none', border: '1px solid #d6bbfb', borderRadius: 6, padding: '3px 8px', cursor: 'pointer' }}>
                          + Add
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </section>
      ))}

      {addPrefill && (
        <CreateGroupModal
          initial={addPrefill}
          onClose={() => setAddPrefill(null)}
          onCreated={onGroupCreated}
        />
      )}
    </div>
  );
}
