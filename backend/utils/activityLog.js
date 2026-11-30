// Activity log — a chronological record of who did what, for the admin-only
// Activity page (routes/activity.js, frontend ActivityPage). Two areas:
//   cosign  — pulling notes, AI review batches, signing, reopening
//   locking — Zoho flags synced in as Ready to Lock / Locked, and Lock clicks
//
// Table: activity_log (db/activity_log.sql — applied by hand). Logging must
// never break the action being logged, so logActivity swallows every error; if
// the table hasn't been created yet it warns once and carries on.

const supabase = require('../db/supabase');

let warned = false;

async function logActivity({ user = null, area, action, summary, details = {}, at = null }) {
  try {
    const row = {
      user_id: user?.id || null,
      user_email: user?.email || null,
      area, action, summary, details,
    };
    if (at) row.at = at;
    const { error } = await supabase.from('activity_log').insert(row);
    if (error) throw error;
  } catch (err) {
    if (!warned) { console.warn('[activity] not logged:', err.message); warned = true; }
  }
}

// Patient / peer / visit date for a set of Co-Sign encounter ids — what the
// log shows per note. Latest version of each eid wins.
async function psNoteRefs(eids) {
  const ids = [...new Set((eids || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  try {
    const { data } = await supabase.from('ps_notes')
      .select('eid, version, patient_name, peer_name, visit_date')
      .in('eid', ids).order('version', { ascending: false });
    const byEid = new Map();
    for (const r of data || []) if (!byEid.has(r.eid)) byEid.set(r.eid, r);
    return ids.map(eid => {
      const r = byEid.get(eid);
      return { eid, patient: r?.patient_name || null, peer: r?.peer_name || null, visit_date: r?.visit_date || null };
    });
  } catch { return ids.map(eid => ({ eid })); }
}

// Group name + date for a session — what the log shows per lock.
async function sessionRef(sessionId) {
  try {
    const { data } = await supabase.from('sessions')
      .select('id, session_date, scheduled_date, session_number, group:groups(group_name, internal_name)')
      .eq('id', sessionId).maybeSingle();
    if (!data) return { session_id: sessionId };
    return {
      session_id: data.id,
      group: data.group?.group_name || data.group?.internal_name || null,
      session_date: data.session_date || data.scheduled_date || null,
      session_number: data.session_number ?? null,
    };
  } catch { return { session_id: sessionId }; }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

module.exports = { logActivity, psNoteRefs, sessionRef, plural };
