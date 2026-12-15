# eCW Group Session Puller (Chrome extension)

Connects a logged-in eClinicalWorks (eCW) tab to Ritzoini. It does two jobs:

1. **Locks groups.** Asks Ritzoini which sessions are Ready to Lock, locks those
   group visits in eCW, then marks them Locked in Ritzoini.
2. **Sends eCW data.** Exports group encounters (signed / locked / billed) and sends
   them to Ritzoini → Payments 2.0 → eCW check.

It has no eCW login of its own: it works inside the eCW tab you are signed in to.

## Install (load unpacked)

1. Get this repo onto the computer (clone it, or download the ZIP and unzip it).
2. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
3. **Load unpacked** → pick this `extension` folder.
4. Click the extension's icon → open **Ritzoini connection** → paste the key (below)
   → **Test connection**. It should say "Connected ✓".
5. Open eCW in the same Chrome profile and log in.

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

## What runs, and when

| When | What |
|---|---|
| eCW finishes loading, and every 15 min while Chrome is open | Locks every Ready to Lock session that matches exactly |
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

All three endpoints need the `x-ecw-key` header: `401` means a wrong key, `503` means
`ECW_INGEST_KEY` isn't set on the server.

## Files

| File | What it does |
|---|---|
| `manifest.json` | Name, version, permissions |
| `background.js` | Timers, settings, sending to Ritzoini |
| `lock.js` | Matching and locking |
| `payroll.js` | The encounter export |
| `pull.js` | Finds the eCW tab; older pull helpers |
| `popup.html`, `popup.js` | The popup and settings |
