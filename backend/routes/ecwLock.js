// eCW lock — used by the eCW Group Session Puller extension.
//
// Ritzoini decides what's ready to lock (sessions.ready_to_lock). The extension,
// running in the user's logged-in eCW tab, asks for that list, locks each group
// visit in eCW, confirms eCW now shows it locked, then reports back here so the
// session is marked locked in Ritzoini.
//
// Authenticates with the same shared key the extension already uses for
// Payments 2.0 ingest (ECW_INGEST_KEY / x-ecw-key) — there's no user login in
// the extension. Writes only sessions.locked / locked_at, same as the Lock
// button (POST /api/sessions/:id/lock).

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const supabase = require('../db/supabase');
const { logLockChange, checkGroupAutoComplete } = require('./sessions');

const EXTENSION_USER = { id: null, email: 'eCW extension' };

router.use((req, res, next) => {
  const key = process.env.ECW_INGEST_KEY;
  if (!key) return res.status(503).json({ error: 'ECW_INGEST_KEY is not set on the server' });
  const given = String(req.headers['x-ecw-key'] || '');
  const ok = given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if (!ok) return res.status(401).json({ error: 'wrong extension key' });
  next();
});

// Sessions marked Ready to Lock and not yet locked.
router.get('/ready', async (req, res) => {
  try {
    const { data, error } = await supabase.from('sessions')
      .select('id, session_date, ecw_time, group:groups(group_name)')
      .eq('ready_to_lock', true)
      .or('locked.is.null,locked.eq.false')
      .order('session_date', { ascending: true });
    if (error) throw error;
    res.json({
      sessions: (data || []).map(s => ({
        id: s.id,
        date: String(s.session_date || '').slice(0, 10),
        time: String(s.ecw_time || '').slice(0, 5),
        group: s.group?.group_name || '',
      })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The extension confirmed this session's group visit is locked in eCW.
router.post('/:id/locked', async (req, res) => {
  try {
    const { data: session } = await supabase.from('sessions')
      .select('id, group_id, ready_to_lock, locked').eq('id', req.params.id).maybeSingle();
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (session.locked) return res.json({ ok: true, already: true });
    if (!session.ready_to_lock) return res.status(409).json({ error: 'Session is no longer marked Ready to Lock' });

    const { error } = await supabase.from('sessions')
      .update({ locked: true, locked_at: new Date().toISOString() })
      .eq('id', session.id);
    if (error) throw error;
    const ecwGroupId = req.body?.ecw_group_id ? String(req.body.ecw_group_id) : null;
    await logLockChange(EXTENSION_USER, session.id, 'lock', { source: 'ecw_extension', ecw_group_id: ecwGroupId });
    if (session.group_id) await checkGroupAutoComplete(session.group_id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
