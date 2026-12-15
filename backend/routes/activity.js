// Admin-only activity log (utils/activityLog.js, table activity_log).
//
// GET /api/activity — newest first.
//   ?user=<email>   only that person's actions ('' or absent = everyone)
//   &auto=1         with ?user, also include automatic entries (Zoho sync,
//                   backfilled pulls) — they have no user, and they're half of
//                   the locking story, so the page asks for them by default
//   &area=cosign|locking
//   &before=<ISO>   paging: entries strictly older than this
//   &limit=<n>      default 100, max 500
// GET /api/activity/users — the people who can appear in the log, for the filter.

const express = require('express');
const supabase = require('../db/supabase');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireAdmin);

router.get('/', async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    let q = supabase.from('activity_log').select('*').order('at', { ascending: false }).limit(limit);
    const user = String(req.query.user || '').trim();
    if (user) {
      // The email goes inside a PostgREST filter string — refuse anything that
      // could break out of it rather than trying to escape it.
      if (!/^[^\s,()"]+@[^\s,()"]+$/.test(user)) return res.status(400).json({ error: 'Bad user filter' });
      q = req.query.auto === '1' ? q.or(`user_email.eq.${user},user_email.is.null`) : q.eq('user_email', user);
    }
    if (['cosign', 'locking'].includes(req.query.area)) q = q.eq('area', req.query.area);
    if (req.query.before) q = q.lt('at', req.query.before);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/users', async (req, res) => {
  try {
    const { data, error } = await supabase.from('profiles')
      .select('email, role').in('role', ['admin', 'supervisor']).order('email');
    if (error) throw error;
    // The notes bot (routes/notesBot.js) and the MCP connector (routes/mcp.js)
    // have no profile but do appear in the log.
    res.json([...(data || []).map(p => p.email).filter(Boolean), 'notes-bot@api', 'mcp@api']);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
