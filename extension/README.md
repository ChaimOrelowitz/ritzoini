# eCW Group Session Puller (Chrome / Edge extension)

Connects a logged-in eClinicalWorks (eCW) tab to Ritzoini. It does two jobs:

1. **Locks groups.** Asks Ritzoini which sessions are Ready to Lock, locks those
   group visits in eCW, then marks them Locked in Ritzoini.
2. **Sends eCW data.** Exports group encounters (signed / locked / billed) and sends
   them to Ritzoini → Payments 2.0 → eCW check.

It works inside the eCW tab you are signed in to. On a computer nobody sits at, it can
also keep that tab open and signed in: see **Auto sign-in**. That is off until you turn
it on.

## Install (load unpacked)

1. Get this repo onto the computer (clone it, or download the ZIP and unzip it).
2. `chrome://extensions` (in Edge, `edge://extensions`) → turn on **Developer mode**.
3. **Load unpacked** → pick this `extension` folder.
4. Click the extension's icon → open **Ritzoini connection** → paste the key (below)
   → **Test connection**. It should say "Connected ✓".
5. Open eCW in the same browser profile and log in, or set up **Auto sign-in**.

To update: pull the latest repo, then press the reload arrow on the extension's card
in `chrome://extensions`. If you load it from a *different* folder than before, Chrome
treats it as a new extension: paste the key again and remove the old copy, so two
copies don't run at once.

## Where the key goes

- **In the extension:** popup → **Ritzoini connection** → **Key**. It is stored in
  that Chrome profile's local extension storage and sent to Ritzoini as the
  `x-ecw-key` header.
- **On the server:** the same value is the `ECW_INGEST_KEY` environment variable of
  the Ritzoini backend on Render. Changing it there disconnects every installed copy
  until the new key is pasted in.

Never put the key in these files. This repo is public.

**App** in the same section is the backend address; leave it blank for
`https://ritzoini.onrender.com`. Another address also has to be added to
`host_permissions` in `manifest.json`.

## Auto sign-in (unattended computer)

### Setup

1. Popup → **eCW sign-in** → type the username and password → **Save login**. The
   password field then shows `••••• saved`; the password is never shown again.
2. Tick **Auto sign-in**.
3. Press **Try sign-in now** and check that the line below says "Signed in to eCW".
4. On the computer: keep Windows signed in and stop it from sleeping, have Edge start
   with Windows, and add `ecwcloud.com` to Edge → Settings → System and performance →
   **Never put these sites to sleep**.

Turn it on for one computer only. Leave it off on computers people use.

To change the password, type the new one and save. To remove the login, clear the
username, leave the password blank and save.

The login is stored in this browser profile's extension storage, **unencrypted**, so
anyone who can use that Windows account could read it. It is only ever typed into eCW's
login page at `nysphis2sr72r38w2lapp.ecwcloud.com`: never logged, never sent to Ritzoini.

### Office hours

With auto sign-in on, it signs in, locks and sends only during office hours, New York time:

| Day | Hours |
|---|---|
| Sunday to Thursday | 7:00 AM to 6:00 PM |
| Friday, and the day before Yom Tov | 7:00 AM to 4:00 PM |
| Shabbos and Yom Tov | Off |

Yom Tov means the 13 days a year outside Israel: Rosh Hashana (2), Yom Kippur, Sukkot (2),
Shemini Atzeret, Simchat Torah, Pesach (first 2 and last 2) and Shavuot (2). Chol hamoed,
Purim and Chanukah are normal workdays. Ritzoini works out the hours
(`backend/utils/workHours.js`, dates in `backend/utils/yomTov.js`, listed to 2036) and the
extension asks at every check. If Ritzoini can't be reached it uses the last answer, then
the weekly hours without Yom Tov.

Outside the hours the heartbeat still goes every 15 minutes, with status `off_hours`.
**Try sign-in now** works at any time. A copy without auto sign-in isn't limited.

### How it works

Every 15 minutes during office hours, and when the browser starts:

1. If no eCW tab is open, one is opened in the background. If one exists, it is reused.
2. eCW is asked whether the session is still good. A page can look signed in long after
   eCW ended the session.
3. If it isn't, eCW's "Leave site?" warning is switched off in that tab, the login page is
   loaded fresh in the same tab, and the username and password are filled in and submitted.
   Anything typed but not saved in that tab is lost.
4. Once signed in, the lock and send jobs run right away. (Sending still needs
   "automatically" ticked under **Ritzoini connection**.) While signed out they don't run.

Every minute, while signed in, it also looks at the eCW tab:

- **eCW's timeout popups.** eCW ends every session 8 hours after sign-in, counted from the
  next full hour ("Absolute Session Expiration"), and also after a long time with no
  activity. It shows a popup with a countdown first. The extension sees the popup (eCW's own
  `isAbsSessionExpiredPopupVisible` / `isSessionExpiredPopupVisible`), logs out
  (`logout.jsp`) and signs in fresh, which starts a new 8-hour session.
- **Logged out.** If the tab has dropped to the login page, it signs in straight away.

### Lockout rule

- After a failed attempt, 30 minutes before the next one; after a good one, 5 minutes.
- After 2 failures in a row it stops. It also stops at once if eCW shows a captcha, says
  the login is blocked, or shows an unfamiliar page after the password.
- It starts again when you save the login or press **Try sign-in now**. The button
  doesn't wait for the 30 minutes, so don't press it repeatedly with a wrong password.
- eCW's login page not loading at all isn't counted as an attempt. `last_error` then says
  which page the tab was on (address without its `?` part, and title).
- If the page doesn't answer (a dialog box such as "Leave site?" is open, or the page is
  frozen), that check is skipped and `last_error` says so. If it still doesn't answer at the
  next check, the tab is closed and it signs in from a new tab. Nothing is counted as a failure.

### One-time code

If eCW asks for a code, it stops and doesn't retry. Sign in by hand in that tab; it
notices and carries on. A red **SIGN** badge means a person is needed, for this or for a
stop under the lockout rule.

### Heartbeat

On every 15-minute check, and when a sign-in starts or ends, it sends
`POST /api/ecw-lock/heartbeat` with the `x-ecw-key` header:

```json
{ "status": "logged_in", "last_login_attempt": "2026-12-15T10:00:00.000Z", "last_error": null,
  "extension_version": "1.8.2", "auto_sign_in": true }
```

`status` is `logged_in`, `signed_out`, `signing_in`, `otp_required`, `locked_out_paused`,
`no_tab` or `off_hours`. Ritzoini keeps only the latest, and shows it in the MCP connector as
`extension_login` (see `backend/docs/MCP_API.md`).

It is sent whether or not auto sign-in is on. A computer with it on takes priority there,
so a copy on someone's own computer doesn't hide that the unattended one went quiet.

### Email alerts

If `ECW_ALERT_EMAIL` is set on the server (comma-separated for several addresses),
Ritzoini emails it when the computer with auto sign-in on needs a person:

- no heartbeat for over 40 minutes (computer off or asleep, browser closed, no internet);
- eCW wants a one-time code, or auto sign-in stopped under the lockout rule (right away);
- still signed out after 45 minutes. The usual sign-out after eCW's 8-hour timeout is
  fixed within a minute or two, so that doesn't send anything.

Only during office hours (see above): nothing is sent at night, on Shabbos or Yom Tov, and
a problem that carries over into the morning counts from 7 AM.

One email when it starts, a reminder every 24 hours while it lasts, and one when it's
fixed. It is checked every 5 minutes and on each heartbeat (`backend/utils/ecwLoginAlert.js`).

## What runs, and when

| When | What |
|---|---|
| eCW finishes loading, and every 15 min while the browser is open | Locks every Ready to Lock session that matches exactly |
| Same times | Re-reads the last 3 weeks and updates the badge (encounters not yet signed + billed) |
| About once an hour (if "automatically" is ticked) | Sends those 3 weeks to Ritzoini |
| **Pull** button | Exports the chosen date range, one month at a time, to Ritzoini and/or a CSV in Downloads |

### Locking

1. `GET /api/ecw-lock/ready` returns the sessions Ritzoini has marked Ready to Lock and
   not locked: `{ sessions: [{ id, date, time, group }] }`.
2. Each is matched to eCW's schedule on the **same date, exact same group name and
   same start time**, and only if exactly one visit matches. Anything else is left
   alone and shows ✗ with the reason under **Show Ready to Lock**, where you can pick
   the eCW visit yourself, tick it and press **Lock selected**.
3. The group visit is locked in eCW, and the schedule is read again to confirm it.
4. Only then, `POST /api/ecw-lock/:id/locked` marks it Locked in Ritzoini. That is the
   same as ticking Locked on the Sessions page, so Ritzoini also updates Zoho.

Ritzoini alone decides what is ready. The list is every flagged session, **including one
that was cancelled but never had its flag cleared**, so clear the flag in Ritzoini on a
session that shouldn't be locked.

### Exports

`POST /api/payments2/ecw/ingest` with
`{ csv, filename, missing_days }`. One row per client encounter: ids, dates, times,
group, visit status, CPT, claim number, signed / locked / billed times. It includes
eCW's patient id but no patient names or dates of birth. Sending the same rows twice is
harmless. `missing_days` lists days eCW wouldn't load, so Ritzoini doesn't read them as
deleted.

All four endpoints need the `x-ecw-key` header: `401` means a wrong key, `503` means
`ECW_INGEST_KEY` isn't set on the server.

## Files

| File | What it does |
|---|---|
| `manifest.json` | Name, version, permissions |
| `background.js` | Timers, settings, sending to Ritzoini |
| `signin.js` | Auto sign-in and the heartbeat |
| `lock.js` | Matching and locking |
| `payroll.js` | The encounter export |
| `pull.js` | Finds the eCW tab; older pull helpers |
| `popup.html`, `popup.js` | The popup and settings |
