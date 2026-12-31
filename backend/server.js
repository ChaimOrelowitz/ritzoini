const express = require('express');
const cors = require('cors');
require('dotenv').config();
const { getEmailEnabled, setEmailEnabled, loadEmailEnabled } = require('./utils/mailer');
const { getDeliveryMode, setDeliveryMode, loadDeliveryMode } = require('./utils/soapNoteDelivery');
const { zohoDiagnostic, zohoWriteTest, exchangeGrantCode, loadZohoRefreshToken, getOccurrenceRaw, syncZohoGroups, zohoLockBackfill, getRoster, getTherapistCounts } = require('./utils/zohoCrm');
const { alignGroupEndDates } = require('./utils/groupAlignment');
const { requireAuth } = require('./middleware/auth');
const supabase = require('./db/supabase');
const { reflectZohoCancellations } = require('./routes/sessions');
const { runZohoGroupSync, startZohoGroupSchedule, getLastSyncReport } = require('./utils/zohoGroupPipeline');
const { autoCreateZohoGroups, autoCreateEnabled } = require('./utils/zohoAutoGroups');

const app = express();
const PORT = process.env.PORT || 4000;

// Render terminates TLS in front of this process; without this req.ip is the
// proxy and req.protocol is always http, which would defeat both the private
// contact routes' rate limiting and their HTTPS check.
app.set('trust proxy', 1);

app.use(cors({
  origin: [
    process.env.FRONTEND_URL || 'http://localhost:3000',
    'http://localhost:3001',
    'https://ritzoini.vercel.app',
    'https://ritzoini.corsolutions.io',
  ],
  credentials: true,
}));

// Scoped ahead of the global parser so the raw bytes are available for Zoom's
// webhook signature verification (body-parser no-ops on the second json() call).
app.use('/api/zoom/webhook', express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
// Private, read-only CardDAV address books for iPhone Contacts. Mounted ahead
// of the JSON parser because PROPFIND/REPORT bodies are XML, and the router
// brings its own text parser plus Basic-auth, HTTPS and rate-limit guards.
const carddav = require('./routes/carddav');
app.use('/.well-known/carddav', carddav);
app.use('/carddav', carddav);
app.propfind('/', carddav.discovery);

// Signed relay for the DAV methods Render's edge refuses to forward. Mounted
// beside CardDAV because it serves the same handler; it is not a bypass — the
// handler still demands CardDAV credentials on top of a valid signature.
app.use('/internal/dav-bridge', require('./routes/davBridge'));

// MCP connector for ChatGPT (secret-link auth, operational data only). Its own
// larger body limit, since pay stub attachments arrive base64-encoded.
app.use('/mcp', express.json({ limit: '30mb' }), require('./routes/mcp'));

app.use(express.json({ limit: '5mb' }));

// Routes
app.use('/api/groups',      require('./routes/groups'));
app.use('/api/sessions',    require('./routes/sessions'));
app.use('/api/users',       require('./routes/users'));
app.use('/api/instructors', require('./routes/instructors'));
app.use('/api/pay-periods',  require('./routes/payPeriods'));
app.use('/api/payments',     require('./routes/payments'));
app.use('/api/payments2',    require('./routes/payments2'));  // Payments 2.0 (paydays-first)
app.use('/api/ecw-lock',     require('./routes/ecwLock'));    // eCW extension: lock Ready-to-Lock sessions
app.use('/api/bulk-import',  require('./routes/bulkImport'));
app.use('/api/billing',      require('./routes/billing'));
app.use('/api/cron',         require('./routes/cron'));
app.use('/api/email',        require('./routes/email'));
app.use('/api/oo/clients',       require('./routes/ooClients'));
app.use('/api/oo/appointments',  require('./routes/ooAppointments'));
app.use('/api/oo/insync-notes',  require('./routes/ooInsyncNotes'));
app.use('/api/oo/peer-digest',   require('./routes/ooPeerDigest'));
app.use('/api/settings',         require('./routes/settings'));
app.use('/api/zoom',             require('./routes/zoomWebhooks'));
app.use('/api/ps',               require('./routes/peerSupervision'));
app.use('/api/notes-bot/v1',     require('./routes/notesBot'));   // outside AI bot: pull / review / sign / reopen peer notes
app.use('/api/activity',         require('./routes/activity'));   // admin-only activity log
app.use('/api/ps/payroll',       require('./routes/psPayroll'));
app.use('/api/ps/overview',      require('./routes/psOverview'));   // Peers pages: clients, note lookup, Numbers
app.use('/api/dsc',              require('./routes/dscRecipients'));
app.use('/api/portal',           require('./routes/portalSessionEdit'));
app.use('/api/portal',           require('./routes/portalPoc'));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', app: 'Ritzoini API' });
});

app.get('/api/config/email', requireAuth, (req, res) => {
  res.json({ email_enabled: getEmailEnabled() });
});

app.post('/api/config/email', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  const { enabled } = req.body;
  await setEmailEnabled(enabled);
  res.json({ email_enabled: getEmailEnabled() });
});

// SOAP note delivery mode: 'zoho' | 'email' | 'both'
app.get('/api/config/soap-note-delivery', requireAuth, (req, res) => {
  res.json({ mode: getDeliveryMode() });
});

app.post('/api/config/soap-note-delivery', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    await setDeliveryMode(req.body.mode);
    res.json({ mode: getDeliveryMode() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Read-only Zoho connectivity/scope/match check (admin). ?session_id=… also
// tests whether that session's occurrence resolves. Writes nothing.
app.get('/api/config/zoho-test', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await zohoDiagnostic(req.query.session_id || null));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Safe write probe (admin): rewrites one occurrence's note to its own value to
// prove write scope. Changes no data.
app.post('/api/config/zoho-write-test', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await zohoWriteTest());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Exchange a Self Client grant code for a refresh token (admin). Returns the
// refresh_token to paste into ZOHO_REFRESH_TOKEN. Does not persist anything.
app.post('/api/config/zoho-exchange', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await exchangeGrantCode(req.body.code));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Read-only: dump one occurrence's full raw Zoho record (admin). For diagnosing
// field values/formats (Session_Name, Session_Date, parent Session lookup, …).
app.get('/api/config/zoho-inspect', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await getOccurrenceRaw(req.query.occurrence_id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Link a Zoho instructor to a Ritzoini instructor (Roster reconciliation).
app.post('/api/config/zoho-instructor-link', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  const { zoho_instructor_id, ritzoini_instructor_id } = req.body;
  if (!zoho_instructor_id) return res.status(400).json({ error: 'zoho_instructor_id required' });
  try {
    const { error } = await supabase.from('zoho_instructors')
      .update({ ritzoini_instructor_id: ritzoini_instructor_id || null }).eq('id', zoho_instructor_id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Roster: the configured therapist's Zoho groups (from the cache) for the Roster page.
app.get('/api/config/zoho-roster', requireAuth, async (req, res) => {
  try {
    res.json(await getRoster());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Group counts per Zoho therapist (Roster page chart). Admin-only, like the page.
app.get('/api/config/zoho-therapist-counts', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await getTherapistCounts());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Everything the Zoho alignment page needs: all Ritzoini groups + cached Zoho groups.
app.get('/api/config/zoho-alignment', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    const [g, z] = await Promise.all([
      supabase.from('groups').select('id, group_name, internal_name, status, zoho_session_id').order('group_name'),
      supabase.from('zoho_groups').select('id, session_name, session_code, group_activity, class_day').order('session_name'),
    ]);
    if (g.error) throw g.error;
    if (z.error) throw z.error;
    res.json({ groups: g.data || [], zohoGroups: z.data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-time lock reconciliation for sessions with a Zoho note (dry-run unless
// { apply: true }). Ritzoini-writes only.
app.post('/api/config/zoho-lock-backfill', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await zohoLockBackfill({ apply: req.body.apply === true }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List the cached Zoho groups (for the manual link picker dropdown).
app.get('/api/config/zoho-groups', requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('zoho_groups')
      .select('id, session_name, session_code, group_activity, class_day, status')
      .order('session_name');
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pull Zoho groups + auto-align to Ritzoini groups by name (admin button).
// Same sequence the hourly timer runs — see utils/zohoGroupPipeline.js.
app.post('/api/config/zoho-sync-groups', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await runZohoGroupSync({ source: 'manual', by: req.user.email }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The latest Zoho group sync's report (button or hourly) — Roster page panel.
app.get('/api/config/zoho-last-sync', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json(await getLastSyncReport());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dry run of the auto-create step: which new Zoho groups WOULD be added, and
// why the others are skipped. Read-only.
app.get('/api/config/zoho-autocreate-preview', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  try {
    res.json({ enabled: autoCreateEnabled(), ...(await autoCreateZohoGroups({ apply: false })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, async () => {
  await loadEmailEnabled();
  await loadDeliveryMode();
  await loadZohoRefreshToken();
  // Keeps the CRM session the Chrome extension sent from going idle, and pulls
  // the CRM review queue on a timer (CRM_AUTO=off disables both).
  require('./utils/crmKeepAlive').startCrmKeepAlive();
  // Hourly Zoho group sync, including auto-creating new groups.
  startZohoGroupSchedule();
  // Hourly peer caseload sync from Airtable.
  require('./utils/caseloadSync').startCaseloadSchedule();
  // Emails ECW_ALERT_EMAIL when the eCW extension's unattended PC needs a person.
  require('./utils/ecwLoginAlert').startEcwLoginAlerts();
  console.log(`Ritzoini API running on port ${PORT} (email_enabled: ${getEmailEnabled()}, soap_note_delivery: ${getDeliveryMode()})`);
});
