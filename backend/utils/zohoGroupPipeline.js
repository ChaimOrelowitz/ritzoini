// The full "sync Zoho groups" sequence, in one place. The admin button
// (/api/config/zoho-sync-groups), the external-scheduler endpoint
// (/api/cron/zoho-sync-groups) and the hourly in-process timer all run this.
//
// Order matters:
//   1. pull Zoho groups into the cache + link Ritzoini groups by name
//   2. auto-create Ritzoini groups for new Zoho groups (utils/zohoAutoGroups)
//   3. reflect Zoho cancellations onto sessions — after step 2, so a group
//      created this run gets its cancelled dates straight away
//   4. extend groups Zoho says run longer than Ritzoini has sessions for
//   5. session times from Zoho (upcoming) and eCW (past) — utils/zohoSchedule;
//      a preview unless app_settings.zoho_schedule_sync is 'apply'
// Steps 2–4 are best-effort: a failure is reported, the rest still runs.

const { syncZohoGroups, listOccurrenceTimes } = require('./zohoCrm');
const { syncSessionTimes } = require('./zohoSchedule');
const { todayET } = require('./caseloadSync');
const { logActivity } = require('./activityLog');
const { autoCreateZohoGroups, autoCreateEnabled } = require('./zohoAutoGroups');
const { alignGroupEndDates } = require('./groupAlignment');

const supabase = require('../db/supabase');

const HOUR = 60 * 60 * 1000;
const LAST_SYNC_KEY = 'zoho_last_sync';   // app_config — the Roster page's sync report
let running = false;

// Boil a run's result down to what the Roster page's sync report shows, and
// save it (app_config.zoho_last_sync) so the page can show the latest run —
// the hourly one included, not just the button. Never throws.
async function saveSyncReport({ source, by, result, error }) {
  const r = result || {};
  const stepErrors = [];
  if (r.instructors?.error)   stepErrors.push(`Instructor linking: ${r.instructors.error}`);
  if (r.autoCreate?.error)    stepErrors.push(`Auto-add: ${r.autoCreate.error}`);
  for (const e of r.autoCreate?.errors || []) stepErrors.push(`Auto-add ${e.name}: ${e.error}`);
  if (r.cancellations?.error) stepErrors.push(`Cancellations: ${r.cancellations.error}`);
  if (r.alignment?.error)     stepErrors.push(`End dates: ${r.alignment.error}`);
  for (const e of r.alignment?.errors || []) stepErrors.push(`End dates ${e.group}: ${e.error}`);
  if (r.schedule?.error)      stepErrors.push(`Session times: ${r.schedule.error}`);
  for (const e of r.schedule?.errors || []) stepErrors.push(`Session times ${e}`);
  const report = {
    at: new Date().toISOString(), source, by: by || null,
    ok: !error, error: error || null,
    fetched: r.fetched ?? null,
    linked: r.aligned ?? 0,
    autoAdded: (r.autoCreate?.created || []).map(c => ({ name: c.name, start_date: c.start_date, sessions: c.sessions })),
    cancelled: r.cancellations?.cancelled ?? 0,
    skippedLocked: r.cancellations?.skippedLocked ?? 0,
    extended: (r.alignment?.extended || []).map(x => ({ group: x.group, old_end: x.old_end, new_end: x.new_end, added: x.added?.length || 0 })),
    instructorsLinked: r.instructors?.linked ?? 0,
    instructorsCreated: r.instructors?.created ?? 0,
    schedule: r.schedule && !r.schedule.error ? (({ errors, ...rest }) => rest)(r.schedule) : null,
    stepErrors,
  };
  try {
    await supabase.from('app_config').upsert({ key: LAST_SYNC_KEY, value: JSON.stringify(report) }, { onConflict: 'key' });
  } catch (e) { console.error('[zoho] saving sync report failed:', e.message); }
  return report;
}

async function getLastSyncReport() {
  const { data } = await supabase.from('app_config').select('value').eq('key', LAST_SYNC_KEY).maybeSingle();
  try { return data?.value ? JSON.parse(data.value) : null; } catch { return null; }
}

// source: 'manual' (Sync button) | 'hourly' (timer) | 'scheduler' (cron endpoint)
async function runZohoGroupSync({ source = 'manual', by = null } = {}) {
  let result;
  try { result = await runSteps(); }
  catch (e) { await saveSyncReport({ source, by, error: e.message }); throw e; }
  result.report = await saveSyncReport({ source, by, result });
  return result;
}

async function runSteps() {
  // Required late: routes/sessions pulls in the whole sessions router.
  const { reflectZohoCancellations } = require('../routes/sessions');
  const result = await syncZohoGroups();

  if (autoCreateEnabled()) {
    try { result.autoCreate = await autoCreateZohoGroups({ apply: true }); }
    catch (e) { console.error('[zoho] auto-create failed:', e.message); result.autoCreate = { error: e.message }; }
  }
  try { result.cancellations = await reflectZohoCancellations(); }
  catch (e) { console.error('[zoho] reflect-cancellations failed:', e.message); result.cancellations = { error: e.message }; }
  try { result.alignment = await alignGroupEndDates({ apply: true }); }
  catch (e) { console.error('[zoho] end-date alignment failed:', e.message); result.alignment = { error: e.message }; }
  try { result.schedule = await syncSessionTimes({ occurrences: await listOccurrenceTimes(), today: todayET(), logActivity }); }
  catch (e) { console.error('[zoho] session times failed:', e.message); result.schedule = { error: e.message }; }
  return result;
}

async function scheduledRun() {
  if (running) return;                      // a slow run must not stack up
  running = true;
  try {
    const r = await runZohoGroupSync({ source: 'hourly' });
    console.log(`[zoho hourly] fetched ${r.fetched}, linked ${r.aligned}, auto-created ${r.autoCreate?.created?.length || 0}`);
  } catch (e) {
    console.error('[zoho hourly] sync failed:', e.message);
  } finally {
    running = false;
  }
}

// Hourly, inside the web service — same pattern as utils/crmKeepAlive.js.
// ZOHO_SYNC_HOURLY=off disables it (e.g. locally). The timer doesn't run while
// the service is asleep; /api/cron/zoho-sync-groups remains for an external
// scheduler if that ever matters.
function startZohoGroupSchedule() {
  if (String(process.env.ZOHO_SYNC_HOURLY || '').toLowerCase() === 'off') return;
  setInterval(scheduledRun, HOUR).unref();
  console.log('[zoho hourly] group sync scheduled every 60 min');
}

module.exports = { runZohoGroupSync, startZohoGroupSchedule, getLastSyncReport };
