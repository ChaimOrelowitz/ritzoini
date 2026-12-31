# Ritzoini

Group-therapy supervision/billing platform (Express + React + Supabase). Two
distinct domains live in the same codebase — see below.

## Stack
- **Backend**: `backend/` — Express, Supabase (Postgres) via service-role key,
  `node server.js` (`npm run dev` for nodemon). No test suite.
- **Frontend**: `frontend/` — CRA React, `npm start` / `npm run build`. Calls
  the backend through `src/utils/api.js`'s `authFetch` (attaches Supabase
  JWT, throws on non-OK). No raw `fetch` calls elsewhere.
- **DB**: Supabase. `backend/db/schema.sql` is **stale** — only defines
  `profiles`/`groups`/`sessions`/`zoom_call_transcripts`. The OO tables
  (`oo_clients`, `oo_appointments`, etc.) exist in production but were never
  added to this file. Don't trust schema.sql as the source of truth — query
  Supabase directly when you need current columns.
- **Deploy**: backend is a Render Web Service (`ritzoini.onrender.com`),
  auto-deploys on push to `main`. Frontend is a Render Static Site that
  serves the already-built `frontend/build/` directly — there's no build
  step on Render's side, so `frontend/build/` is committed to git and must
  be rebuilt (`CI=true npm run build`) and committed alongside any frontend
  source change. See `README.md` for the full setup walkthrough.

## Domain 1: Core (group supervision & billing)
Recurring weekly therapy **groups** (supervisor + instructor + day-of-week)
spawn weekly **sessions**, which auto-complete based on an ECW end-time, get a
SOAP note from the supervisor, then move through
`SCHEDULED → COMPLETED → READY TO LOCK → LOCKED` for payroll. Admins reconcile
locked sessions against **pay periods** for **payments**. `bulkImport.js` /
`billing.js` use Claude to turn free-text or Excel billing sheets into
structured group/schedule data. "Peer Supervision" (`/ps`) is routed but
unbuilt (`ComingSoonPage` stub).

**Zoho sync** (`utils/zohoGroupPipeline.js`, hourly + the Roster's Sync button):
pulls groups, auto-adds new ones, reflects cancellations, extends end dates, then
sets session times (`utils/zohoSchedule.js`): upcoming sessions follow their own
Zoho date's time (the Zoho group time is only the fallback), past unlocked ones
follow the single eCW visit held that day; locked/paid and hand-changed sessions
are never touched, and name/instructor/day/shortening differences are only listed.
That step is a **preview** (report only) unless `app_settings.zoho_schedule_sync`
is `apply`. The Roster shows the linked Ritzoini group's time, with Zoho's beside it
when they differ.

Key files: `routes/{groups,sessions,instructors,payPeriods,payments,bulkImport,billing}.js`,
pages `DashboardPage`, `GroupDetailPage`, `CalendarPage`, `SessionsPage`,
`PaymentsPage`, `InstructorsPage`.

## Domain 2: OO (one-on-one individual therapy)
Separate client/appointment pipeline with an EHR integration and AI note
generation:
- `oo_clients` / `oo_appointments` — individual clients and their scheduled
  sessions (`routes/ooClients.js`, `routes/ooAppointments.js`).
- **InSync EHR push** (`utils/insync.js`, cookie-jar HTTP client reverse-
  engineered from browser traffic — see the `.har` files at repo root). Four
  manual buttons per appointment, in order: **Push to InSync** → **Process
  with AI** (Claude turns `raw_notes` into structured fields via
  `utils/noteGenerator.js`) → **Push Note to InSync** → **End Encounter**.
  None of these auto-run — a human clicks each one.
- **Zoom Phone transcript auto-ingestion** (`routes/zoomWebhooks.js`,
  `utils/zoomTranscripts.js`): every Zoom Phone call's auto-transcript is
  logged via webhook (`phone.recording_transcript_completed`), matched to a
  client by phone number (`oo_clients.phone/mobile/mother_phone/father_phone`),
  and **auto-attached** into that client's nearest-by-date blank
  appointment's `raw_notes` — this is the only automatic step in the
  pipeline; it just replaces manually typing the note before "Process with
  AI". Ambiguous matches land as `unmatched` with `candidate_client_ids`;
  fixable via the Transcripts page's **Retry match** button or manual client
  dropdown (`POST /transcripts/:id/{retry-match,assign-client}`). Reassigning
  a transcript to a different client first detaches it from any previously-
  matched appointment (clears that appointment's `raw_notes`), so a wrong
  auto-match followed by a manual fix doesn't leave the transcript text
  stuck on the wrong client's chart.
  Requires *two* separate Zoom apps: a General App (Event Subscriptions →
  webhook, secret in `ZOOM_WEBHOOK_SECRET_TOKEN`) and a Server-to-Server
  OAuth app (`ZOOM_S2S_ACCOUNT_ID/CLIENT_ID/CLIENT_SECRET`, scope
  `phone:read:recording_transcript:admin`) — phone transcripts need a real
  bearer token, unlike meeting recordings which carry a `download_token` in
  the webhook payload. Zoom returns transcripts as a JSON timeline, not plain
  text — `toPlainTranscript()` converts it to "Speaker: text" lines before
  it's used as `raw_notes`.

Key files: `routes/{ooClients,ooAppointments,zoomWebhooks}.js`,
`utils/{insync,noteGenerator,zoomTranscripts}.js`, pages `OOClientsPage`,
`OOClientDetailPage`, `OOCallsPage`, `OOTranscriptsPage`.

## Domain 3: Portal POC (peer note transcription)
`/portalPOC` — takes finished peer-support notes exported from an external CRM
(`portal.linksnetwork.com`) and transcribes them into InSync as billable
encounters, **logging in as each peer** to create, close and sign. Transcription
only: clinical text is copied verbatim, never generated. Two InSync logins by
design — the admin login resolves names→IDs (read-only), each peer's own login
executes, because only that session sees the peer's calendar and can sign as
them. A mandatory human review screen sits between the two.

Key files: `routes/portalPoc.js`, `utils/{portalCrypto,portalMatch,portalPayload,portalExecute,insyncPortal}.js`,
`db/portal_poc.sql`, `scripts/extract-insync-captures.js`, page `PortalPOCPage`.
**Full doc: `backend/docs/PORTAL_POC.md`** — read it before touching this domain.

Three things that bite:
- The write chain replays HAR-derived payload templates stored in
  `portal_capture_templates` (scrubbed by the extractor script — the raw `.har`
  files carry live cookies and PHI and are never committed). They were captured
  against encounter type 1273, so **all billing is blanked at extraction and
  resolved live per type/patient** — CPT map, modifiers, units, POS and program
  enrolment (`resolveBilling` in `utils/insyncPortal.js`). Never hardcode or
  replay a CPT/POS value; `assertBilling` refuses payloads that do.
- Offsite is **switched off end to end** — the portal's `isOffsite` is ignored,
  Offsite types are filtered from the review dropdown, and `executeNote` refuses
  them. The portal has no offsite-justification field, so such an encounter could
  only be signed with `ControlId_27` blank. The two-form machinery (`note` /
  `note_offsite`, different InSync TemplateIds) is intact for when it returns.
- Before writing, the run opens the **peer's own** InSync calendar
  (`utils/insyncPortal.js` `peerCalendar`) and classifies the match three ways:
  no encounter → reuse the appointment; encounter clearly closed → mark the row
  `duplicate` and write nothing; encounter present but not clearly closed → hold
  for review. `LoadCalendarView` filters on ScheduleSetupID, not provider id, so
  the schedule is resolved from the response's `Item6` directory and verified
  against `Item1` — an unconfirmable calendar BLOCKS rather than booking, because
  a wrong "nothing here" creates a duplicate encounter. Dry runs sign in
  read-only just to do this check.
- `profiles.portal_only` fences an account to this one screen (same pattern as
  `ps_payroll_only`), enforced in `middleware/auth.js` and `Layout.js`.

## Sections and colors
`components/layout/sections.js` lists the app's sections (Ritzoini navy, Links teal (the Peers pages), Second company
plum and dormant). The **address** decides the section; only the shared `/calendar` keeps the one you
came from. `Layout.js` puts `data-section` on the page and `index.css` turns it into `--section`,
`--section-hover` and `--section-tint`. Use those for section color; don't change `--navy`, `--gold`
or `--cream`. The overhaul's plan and status are in `AI_TASKS.md`.

## Conventions
- **Auth**: `middleware/auth.js` — `requireAuth` verifies the Supabase JWT and
  merges the `profiles` row onto `req.user`; `requireAdmin` checks
  `role==='admin'`. Cron endpoints use a shared-secret header
  (`x-cron-secret`) instead, since an external scheduler hits them.
- **Errors**: routes uniformly `try/catch` → `res.status(500).json({ error:
  err.message })`; frontend catches with `alert(ex.message)`.
- **Env vars**: backend uses bare names (`SUPABASE_URL`, `ZOOM_*`,
  `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `CRON_SECRET`, `PORTAL_CRED_KEY`...);
  frontend requires CRA's `REACT_APP_` prefix.
- **Migrations**: `backend/db/*.sql` are applied BY HAND in the Supabase SQL
  editor — there is no migration runner and no direct Postgres connection from
  this repo, so a new table does not exist until someone pastes the file in.
- **Email**: real send via Resend (`utils/mailer.js`), gated by a DB-backed
  `email_enabled` toggle (per-user `profiles.email_enabled`, or global via
  `app_settings`) — not the old simulated/SMTP path `services/email.js`
  describes (that file is dead code, nothing requires it).

## Peers pages
`pages/peers/` + `PSCoSignPage.js` (the Notes page; its windows are reused elsewhere). `/ps` Peers, or the
payroll report for `ps_payroll_only`; `/ps/peer/:id`; `/ps/client/:pid`; `/ps/cosign` Notes; `/ps/numbers`;
`/ps/payroll`; `/ps/settings`. Look: `peers.css`, everything scoped to `.pz`. Client data comes from
`routes/psOverview.js` (co-sign access only, never writes a note); the arithmetic is in `utils/psOverview.js`.
Rules: a note is due by the end of the 3rd business day after the session (`utils/businessDays.js`), my co-sign
by the 3rd after the peer signed; weeks run Monday–Sunday; the goal is 90% over 4 weeks; kick-backs are counted
separately. The signing day is read from the note's own "Electronically Signed … on" line; without one the note
stays out of the percentages and is shown as such. "Peers told me it's stuck" lives in `activity_log`
(`area = 'stuck'`). Numbers is answer first: four figures, then who needs attention; tables stay folded. Texting is read live from Airtable's Peers table by
column name (`fetchTexting`), never stored and never part of the caseload sync. Note authors match a peer only by identical name or confirmed calendar.

## Late peer notes
Numbers → **Late right now** (`utils/peerNoteTimeliness.js`, `GET /api/ps/late-notes`):
sessions on the caseload's InSync calendars with no note 24/48/72 hours after they end,
last 30 days, counting business days only (Mon–Fri minus federal holidays,
`utils/publicHolidays.js`; the Jewish calendar does not apply here). Live and read-only with the PS Settings InSync
login; no table, 10-minute memory cache. Only the calendar's **day** view carries encounter
ids. Some peers write notes outside the appointment, so empty sessions are also matched to
`ps_notes`. A calendar you can't see looks identical to an empty one, so every caseload peer
must be tied to a visible calendar or is shown as not checked; only an identical name links by
itself, the rest are confirmed by a person (`app_settings.ps_calendar_links`).

## MCP connector (operator API)
`routes/mcp.js`, mounted at `/mcp/<MCP_SECRET>` (or a Bearer header) — a stateless
MCP (Streamable HTTP, plain JSON) server so ChatGPT or any API client can read
Ritzoini and do what the operator does: session status / lock flags, Zoho note
reposts, pay stubs and paid-session lists (`utils/mcpOperator.js`). **Operational
data only, by the owner's decision: never expose SOAP notes, OO raw_notes/AI
fields, transcripts or peer notes through it.** Every write tool call, failed ones
included, is logged to `activity_log` as `mcp@api`; give a new write tool a `write`
block so it is too. eCW state is only as fresh as the eCW extension's last pull;
tools report that age. **Full doc: `backend/docs/MCP_API.md`.**

## eCW extension
`extension/` — "eCW Group Session Puller", loaded unpacked in Chrome. Locks Ready to
Lock sessions in eCW (`routes/ecwLock.js`) and sends encounter exports to Payments 2.0
(`/api/payments2/ecw/ingest`). The key (`ECW_INGEST_KEY`) is typed into its popup,
never into the files: this repo is public. `signin.js` can keep eCW signed in on an
unattended PC; its eCW login stays in that browser's storage and must never be logged or
sent anywhere. Its heartbeat (`utils/ecwHeartbeat.js`) shows in the MCP connector as
`extension_login`, and `utils/ecwLoginAlert.js` emails `ECW_ALERT_EMAIL` when the
unattended PC goes quiet or needs a person. With auto sign-in on it only works during office
hours (`utils/workHours.js`: Sun–Thu 7–6, Fri and erev Yom Tov 7–4, off Shabbos and Yom Tov;
dates in `utils/yomTov.js`, listed to 2036), and the alert follows the same hours. See
`extension/README.md`.

## Notes bot API
`routes/notesBot.js`, mounted at `/api/notes-bot/v1` — REST + OpenAPI so one
outside AI bot can pull peer notes, run the AI review, sign and reopen, and read which
sessions have no note yet (`GET /late-sessions`, the late-notes report). **It
carries PHI and signs as the supervisor**; it is deliberately separate from the
MCP connector above. Off unless `NOTES_BOT_API_KEY` is set;
`NOTES_BOT_READ_ONLY=on` blocks sign/reopen. Bot decisions are stored as
`ai_flags.bot_action`, never `human_review`, so the AI reviewer doesn't learn
from another AI. The review batch itself lives in `utils/psBatch.js`, shared
with the Co-Sign page. **Full doc: `backend/docs/NOTES_BOT_API.md`.**

## Gotchas
- Node doesn't hot-reload — a background `node server.js` keeps running old
  code after an edit. Kill and restart before re-testing.
- `frontend/build/` is committed — regenerate it (`CI=true npm run build`)
  whenever frontend source changes, and commit both together.
- Two `Layout.js` files exist: `components/layout/Layout.js` is the one
  actually imported by `App.js`. `components/shared/Layout.js` is unused
  dead code — don't edit it expecting it to take effect.
- Testing a `requireAuth`-protected route locally without a real password:
  mint a session token via the Supabase admin API without sending any email —
  ```js
  const { data } = await supabase.auth.admin.generateLink({ type: 'magiclink', email });
  const { data: v } = await supabase.auth.verifyOtp({ token_hash: data.properties.hashed_token, type: 'magiclink' });
  // v.session.access_token is a real, usable JWT
  ```
