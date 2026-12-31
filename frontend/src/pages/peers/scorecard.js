// The scorecard's arithmetic, on top of GET /ps/overview/numbers.
export const GOAL = 90;
const FIELDS = ['notes', 'on_time', 'late', 'unsigned', 'no_date', 'kicked_back', 'cosigned', 'cosigned_late'];

export const sum = list => list.filter(Boolean).reduce(
  (t, x) => { FIELDS.forEach(f => { t[f] += x[f]; }); return t; }, Object.fromEntries(FIELDS.map(f => [f, 0])));
// Notes with no readable signature day can't be called on time or late, so they stay out.
export const dated = t => t.on_time + t.late + t.unsigned;
export const pct = t => (dated(t) ? Math.round(t.on_time / dated(t) * 100) : null);
export const cosignPct = t => (t.cosigned ? Math.round((t.cosigned - t.cosigned_late) / t.cosigned * 100) : null);
export const show = p => (p === null ? '—' : `${p}%`);
export const last4 = (data, peer) => sum(data.weeks.slice(0, 4).map(w => (peer ? w.peers[peer] : w.total)));
