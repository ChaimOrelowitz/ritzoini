// Emails ECW_ALERT_EMAIL when the eCW extension on the unattended PC needs a person:
// it went quiet, eCW wants a one-time code, auto sign-in stopped, or it has stayed signed
// out. Off unless ECW_ALERT_EMAIL is set (comma-separated for several addresses).
//
// Only during office hours (utils/workHours.js): outside them nothing is sent, not even
// "back to normal", and a problem that carries over into the morning counts from 7 AM.
//
// One email when a problem starts, a reminder every 24 hours while it lasts, and one when
// it is fixed. Signed out is only reported after 45 minutes: after an eCW timeout the
// extension signs back in at its next 15-minute check, and that is normal.
//
// Runs every 5 minutes and after each heartbeat. What was sent is kept in app_settings
// ("ecw_login_alert"), so a restart or deploy doesn't send it again.
//
// Only operational facts go in the email: status, times, and the extension's own error
// text, which never contains the eCW login (the extension removes it). No patient data.

const { Resend } = require('resend');
const supabase = require('../db/supabase');
const { latestAutoBeat, LATE_MINUTES } = require('./ecwHeartbeat');
const { workHours } = require('./workHours');

const STATE_KEY = 'ecw_login_alert';
const MIN = 60e3;
const SIGNED_OUT_GRACE_MIN = 45;
const REMIND_MS = 24 * 60 * MIN;

const PROBLEMS = {
  quiet: {
    subject: 'eCW extension has gone quiet',
    what: 'The eCW extension has not reported for over 40 minutes.',
    todo: 'Check that the computer is on and awake, that Edge is open, and that it has internet. Locking and sending to Ritzoini are stopped until it reports again.',
  },
  otp_required: {
    subject: 'eCW wants a one-time code',
    what: 'eCW asked for a one-time code while the extension was signing in, so it stopped.',
    todo: 'Sign in to eCW by hand in the eCW tab on that computer. The extension notices and carries on.',
  },
  locked_out_paused: {
    subject: 'eCW auto sign-in has stopped',
    what: 'Automatic sign-in stopped to avoid locking the eCW account: it failed twice, or eCW showed a captcha, said the login is blocked, or showed a page it doesn\'t know.',
    todo: 'Check the eCW password (has it expired or changed?). Then, in the extension popup on that computer, save the login again or press Try sign-in now.',
  },
  signed_out: {
    subject: 'eCW has been signed out for 45 minutes',
    what: 'The extension is running but has not been signed in to eCW for at least 45 minutes.',
    todo: 'Open the extension popup on that computer and read the line under eCW sign-in. Press Try sign-in now once; if it fails, check the password.',
  },
};

const recipients = () => String(process.env.ECW_ALERT_EMAIL || '').split(',').map(s => s.trim()).filter(Boolean);

const eastern = iso => iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET' : '—';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// What is wrong now, or null. signed_out also covers no_tab and a stuck signing_in.
function problemOf(beat, now) {
  if (!beat) return null;                                    // never set up: nothing to watch
  if (now - Date.parse(beat.at) > LATE_MINUTES * MIN) return 'quiet';
  if (beat.status === 'otp_required' || beat.status === 'locked_out_paused') return beat.status;
  if (beat.status === 'logged_in') return null;
  return 'signed_out';
}

async function readState() {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', STATE_KEY).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? JSON.parse(data.value) : {};
}

async function writeState(state) {
  const { error } = await supabase.from('app_settings').upsert({ key: STATE_KEY, value: JSON.stringify(state) }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
}

async function send(to, subject, rows, todo) {
  const html = rows.map(([h, v]) => `<p style="margin:0 0 10px"><strong>${escapeHtml(h)}:</strong> ${escapeHtml(v)}</p>`).join('')
    + (todo ? `<p style="margin:16px 0 0"><strong>What to do:</strong> ${escapeHtml(todo)}</p>` : '');
  const text = rows.map(([h, v]) => `${h}: ${v}`).join('\n') + (todo ? `\n\nWhat to do: ${todo}` : '');
  const resend = new Resend(process.env.RESEND_API_KEY);
  const r = await resend.emails.send({ from: process.env.FROM_EMAIL || 'noreply@ritzoini.com', to, subject: `[Ritzoini] ${subject}`, html, text });
  if (r.error) throw new Error(r.error.message || JSON.stringify(r.error));
}

function beatRows(beat) {
  return [
    ['Last report', eastern(beat.at)],
    ['Status then', beat.status],
    ['Last sign-in attempt', eastern(beat.last_login_attempt)],
    ['Last error', beat.last_error || 'none'],
    ['Extension version', beat.extension_version || '—'],
  ];
}

let running = false;
async function checkEcwLoginAlert() {
  const to = recipients();
  if (!to.length || running) return;
  running = true;
  try {
    const now = Date.now();
    const hours = workHours(new Date(now));
    if (!hours.working) return;
    const opened = Date.parse(hours.window_start);
    const beat = await latestAutoBeat();
    const problem = problemOf(beat, now);
    let state = await readState();

    if (!problem) {
      if (state.sent_at) {
        await send(to, 'eCW extension is back to normal', [
          ['Problem was', PROBLEMS[state.problem]?.subject || state.problem],
          ['Started', eastern(state.since)],
          ...beatRows(beat),
        ]);
        console.log(`[ecw-alert] resolved: ${state.problem}`);
      }
      if (state.problem) await writeState({});
      return;
    }

    if (state.problem !== problem) {
      // A problem emailed earlier that turned into another one is covered by the next email.
      state = { problem, since: new Date(problem === 'quiet' ? Date.parse(beat.at) : now).toISOString(), sent_at: null, last_sent_at: null };
      await writeState(state);
    }
    if (Date.parse(state.since) < opened) {                    // left over from before today's hours
      state = { ...state, since: new Date(opened).toISOString() };
      await writeState(state);
    }

    const info = PROBLEMS[problem];
    const due = !state.sent_at
      ? problem !== 'signed_out' || now - Date.parse(state.since) >= SIGNED_OUT_GRACE_MIN * MIN
      : now - Date.parse(state.last_sent_at) >= REMIND_MS;
    if (!due) return;

    const reminder = !!state.sent_at;
    await send(to, (reminder ? 'Still not fixed: ' : '') + info.subject,
      [['What happened', info.what], ['Since', eastern(state.since)], ...beatRows(beat)], info.todo);
    const at = new Date(now).toISOString();
    await writeState({ ...state, sent_at: state.sent_at || at, last_sent_at: at });
    console.log(`[ecw-alert] ${reminder ? 'reminder' : 'sent'}: ${problem}`);
  } catch (err) {
    console.error('[ecw-alert] check failed:', err.message);    // tried again on the next run
  } finally { running = false; }
}

function startEcwLoginAlerts() {
  if (!recipients().length) { console.log('[ecw-alert] off (ECW_ALERT_EMAIL not set)'); return; }
  setInterval(checkEcwLoginAlert, 5 * MIN).unref();
  setTimeout(checkEcwLoginAlert, MIN).unref();
  console.log('[ecw-alert] checking every 5 min');
}

module.exports = { checkEcwLoginAlert, startEcwLoginAlerts, problemOf };
