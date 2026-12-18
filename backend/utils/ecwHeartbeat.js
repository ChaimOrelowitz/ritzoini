// Is the eCW extension alive and signed in? It posts a heartbeat every 15 minutes
// (POST /api/ecw-lock/heartbeat); the MCP connector shows the latest one.
//
// Only the latest is kept, in app_settings, so there is no table to create. A copy of
// the extension with auto sign-in on (the unattended PC) has its own row: a copy on
// someone's own computer must not cover up that the PC went quiet.

const supabase = require('../db/supabase');

const KEYS = { auto: 'ecw_heartbeat_auto', other: 'ecw_heartbeat_other' };
const STATUSES = ['logged_in', 'signed_out', 'signing_in', 'otp_required', 'locked_out_paused', 'no_tab', 'off_hours'];
const LATE_MINUTES = 40;                 // two beats missed
const RETIRED_MS = 7 * 864e5;            // after a week of silence the PC no longer hides another copy
const MEANING = {
  logged_in: 'Signed in to eCW.',
  signed_out: 'Signed out of eCW.',
  signing_in: 'Signing in right now.',
  otp_required: 'eCW wants a one-time code. Someone has to sign in by hand on that computer.',
  locked_out_paused: 'Automatic sign-in stopped, to avoid locking the eCW account. Someone has to check the login in the extension and save it again or press Try sign-in now.',
  no_tab: 'No eCW tab is open.',
  off_hours: 'Outside office hours (utils/workHours.js), so the extension isn\'t signing in, locking or sending.',
};

const text = (v, max) => (v == null || v === '' ? null : String(v).slice(0, max));

// Only these fields are stored, whatever else is sent.
async function saveHeartbeat(body) {
  if (!STATUSES.includes(body.status)) return { error: `status must be one of ${STATUSES.join(', ')}` };
  const tried = body.last_login_attempt ? new Date(body.last_login_attempt) : null;
  if (tried && isNaN(tried)) return { error: 'last_login_attempt must be a date' };
  const beat = {
    at: new Date().toISOString(), status: body.status, last_login_attempt: tried && tried.toISOString(),
    last_error: text(body.last_error, 200), extension_version: text(body.extension_version, 20), auto_sign_in: body.auto_sign_in === true,
  };
  const { error } = await supabase.from('app_settings')
    .upsert({ key: beat.auto_sign_in ? KEYS.auto : KEYS.other, value: JSON.stringify(beat) }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  return {};
}

// The unattended PC's latest report (auto sign-in on), or null. For the email alert.
async function latestAutoBeat() {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', KEYS.auto).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? JSON.parse(data.value) : null;
}

// For the MCP tools. Never throws: a problem here must not hide the tool's own answer.
async function extensionLogin() {
  const none = note => ({ heartbeat_at: null, status: null, last_error: null, note });
  try {
    const { data, error } = await supabase.from('app_settings').select('key, value').in('key', Object.values(KEYS));
    if (error) throw new Error(error.message);
    const read = key => { const row = (data || []).find(r => r.key === key); return row ? JSON.parse(row.value) : null; };
    const age = b => Date.now() - Date.parse(b.at);
    const auto = read(KEYS.auto), other = read(KEYS.other);
    const beat = auto && (!other || age(auto) < RETIRED_MS) ? auto : other;
    if (!beat) return none('No heartbeat yet. It needs extension version 1.8.0 or later.');
    const minutes = Math.round(age(beat) / 6e4), late = minutes > LATE_MINUTES;
    return {
      heartbeat_at: beat.at, minutes_ago: minutes, heartbeat_late: late, status: beat.status, last_error: beat.last_error,
      last_login_attempt: beat.last_login_attempt, extension_version: beat.extension_version, auto_sign_in: beat.auto_sign_in,
      note: late ? `No heartbeat for ${minutes} minutes (one is due every 15), so this status is old. The computer may be off or asleep, or its browser closed.` : MEANING[beat.status],
    };
  } catch (err) { return none(`Could not read the heartbeat: ${err.message}`); }
}

module.exports = { saveHeartbeat, extensionLogin, latestAutoBeat, LATE_MINUTES };
