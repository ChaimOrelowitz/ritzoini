// eCW lock — used by the eCW Group Session Puller extension.
//
// Ritzoini decides what's ready to lock (sessions.ready_to_lock). The extension,
// running in the user's logged-in eCW tab, asks for that list, locks each group
// visit in eCW, confirms eCW now shows it locked, then reports back here so the
// session is marked locked in Ritzoini.
//
// Authenticates with the same shared key the extension already uses for
// Payments 2.0 ingest (ECW_INGEST_KEY / x-ecw-key) — there's no user login in
// the extension. Marking it locked runs the exact code the Sessions page's
// Locked checkbox runs (patchSession in routes/sessions.js with {locked:true}),
// so it has the same outcome as a human click — including Ritzoini updating
// Zoho. The extension itself never talks to Zoho.

const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const supabase = require('../db/supabase');
const { patchSession } = require('./sessions');
const { saveHeartbeat } = require('../utils/ecwHeartbeat');
const { checkEcwLoginAlert } = require('../utils/ecwLoginAlert');
const { workHours } = require('../utils/workHours');

const EXTENSION_USER = { id: null, email: 'eCW extension', role: 'admin' };

router.use((req, res, next) => {
  const key = process.env.ECW_INGEST_KEY;
  if (!key) return res.status(503).json({ error: 'ECW_INGEST_KEY is not set on the server' });
  const given = String(req.headers['x-ecw-key'] || '');
  const ok = given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if (!ok) return res.status(401).json({ error: 'wrong extension key' });
  next();
});

// Every 15 min the extension says whether it is signed in to eCW (shown by the MCP connector).
router.post('/heartbeat', async (req, res) => {
  try {
    const { error } = await saveHeartbeat(req.body || {});
    if (error) return res.status(400).json({ error });
    res.json({ ok: true });
    checkEcwLoginAlert();                  // a problem that starts or ends shows up now, not at the next 5-minute run
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Office hours: the extension only signs in, locks and sends while working is true.
router.get('/hours', (req, res) => res.json(workHours()));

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
// Same as clicking the Locked checkbox: PATCH /api/sessions/:id { locked: true }.
router.post('/:id/locked', async (req, res) => {
  try {
    const { data: session } = await supabase.from('sessions')
      .select('id, locked').eq('id', req.params.id).maybeSingle();
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (session.locked) return res.json({ ok: true, already: true });
    await patchSession({ params: { id: session.id }, body: { locked: true }, user: EXTENSION_USER }, res);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
