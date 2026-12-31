// Small pieces every Peers page shares.
import './peers.css';

const utc = iso => { const [y, m, d] = iso.slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const show = (iso, o) => (iso ? utc(iso).toLocaleDateString('en-US', { timeZone: 'UTC', ...o }) : '—');
export const full  = iso => show(iso, { month: 'short', day: 'numeric', year: 'numeric' });
export const short = iso => show(iso, { month: 'short', day: 'numeric' });
export const day   = iso => show(iso, { weekday: 'short', month: 'short', day: 'numeric' });
const weekday = iso => show(iso, { weekday: 'short' });
export const addDays = (iso, n) => new Date(utc(iso).getTime() + n * 86400000).toISOString().slice(0, 10);
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
export const span  = (from, to) => Math.max(0, Math.round((utc(to) - utc(from)) / 86400000)) + 1;
export const isoOf = us => { const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(us || ''); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : ''; };
export const clock = m => `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, '0')} ${m >= 720 ? 'PM' : 'AM'}`;
export const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const list = v => (Array.isArray(v) ? v : []);

export const cohortOf = v => {
  if (typeof v === 'string' && v.startsWith('[')) { try { v = JSON.parse(v); } catch { /* keep as-is */ } }
  return (Array.isArray(v) ? v[0] : v) || null;
};

// "Due Wed, 2 days late". The date is added once the weekday alone would be unclear.
export function dueText(due, days, isLate) {
  const when = span(due, today()) > 6 ? day(due) : weekday(due);
  return `Due ${when}${!isLate ? '' : days ? `, ${plural(days, 'day')} late` : ', late'}`;
}
export function DueLabel({ s }) {
  if (!s.due) return <span className="b">{s.hours} hours</span>;   // a server not yet updated
  if (s.late) return <span className="red">{dueText(s.due, s.days_late, true)}</span>;
  if (s.due === today()) return <span className="amb">Due today</span>;
  return <span className="sub">{dueText(s.due, 0, false)}</span>;
}
export const isLate = s => ['not_started', 'open'].includes(s.state) && (s.late ?? s.bucket === '72');

const STATUS_TONE = { Active: '', 'At-Risk': 'a', Inactive: 'r' };
export const StatusTag = ({ status }) => <span className={`tag ${STATUS_TONE[status] ?? 'g'}`}>{status || '—'}</span>;

export const Chevron = ({ open }) => (
  <svg className={`ch${open ? ' open' : ''}`} width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 2l5 5-5 5" /></svg>
);
export const Empty = ({ children }) => <p className="empty">{children}</p>;

export function Section({ title, open, onToggle, actions, children }) {
  return (
    <section>
      <div className="sh">
        <h2>{onToggle ? <button type="button" aria-expanded={open} onClick={onToggle}><Chevron open={open} />{title}</button> : title}</h2>
        {actions && <div className="line">{actions}</div>}
      </div>
      {(!onToggle || open) && children}
    </section>
  );
}

// Rows are arrays of cells. On a phone each row becomes a small labelled card.
export function Table({ head, rows }) {
  return (
    <table className="stack">
      <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={r.key ?? i}>{(r.cells || r).map((c, j) => <td key={j} data-l={head[j]} className={j ? undefined : 'b'}>{c}</td>)}</tr>)}</tbody>
    </table>
  );
}

export function Modal({ title, subtitle, children, onClose, width = 420 }) {
  return (
    <div className="veil" onClick={e => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div className="box" role="dialog" aria-modal="true" aria-label={title} style={{ maxWidth: width }}>
        <div className="top">
          <div><h2>{title}</h2>{subtitle && <p className="sub">{subtitle}</p>}</div>
          <button className="x" aria-label="Close" autoFocus onClick={onClose}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// Whether a peer has texting, from Airtable. Blank there is said, not hidden.
export function Texting({ info, id }) {
  if (!info?.column || !(id in info.peers)) return null;
  const v = info.peers[id];
  return v === 'Yes' ? <span className="grn">Texts</span> : v === 'No' ? <span className="amb">No texting</span>
    : <span className="sub">{v ? `Texting: ${v}` : 'Texting not filled in'}</span>;
}
