# Ritzoini operator API (MCP connector)

One endpoint, one key. Works from an MCP client (ChatGPT, Claude) or from any program
that can send a JSON POST.

Operational data only: no SOAP notes, transcripts, peer notes or other clinical text
comes out. A note is reported as `has_note: true/false`. Peer notes have their own API
and key: see `NOTES_BOT_API.md`.

## Connecting

| | |
|---|---|
| URL | `https://ritzoini.onrender.com/mcp` |
| Key | Render env var `MCP_SECRET` (32+ characters) |
| Send the key as | `Authorization: Bearer <key>`, or in the link: `https://ritzoini.onrender.com/mcp/<key>` (for MCP clients that only take a URL) |
| Limits | 120 requests a minute; 30 MB per request, with files as base64 |

Anyone with the key can change sessions and file payments. Changing `MCP_SECRET` cuts off
every client at once.

## Request format

Every call is the same JSON-RPC POST; only `name` and `arguments` change.

```bash
curl -s https://ritzoini.onrender.com/mcp \
  -H "Authorization: Bearer $MCP_SECRET" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"lock_queue","arguments":{"days_back":60}}}'
```

- The result is in `result.structuredContent` (and as text in `result.content[0].text`).
- **A refused or failed tool call is still HTTP 200**: check `result.isError`; the reason
  is in `result.content[0].text`. A wrong key is HTTP 401.
- `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` returns every tool with its full schema.
- Dates are `YYYY-MM-DD`. Amounts are dollars.

## Read tools

| Tool | Arguments (all optional unless marked) | Returns |
|---|---|---|
| `ritzoini_overview` | none | Today's snapshot: owed, next payday, lock counts, eCW data age |
| `search_sessions` | `group`, `date_from`, `date_to`, `payment_status`, `ecw_status`, `limit` | Sessions with Ritzoini, eCW and payment state |
| `get_session` | `session_id` **required** | One session, live from the database |
| `check_session_lock` | `date` **required**, `group` | Lock verdict and timeline |
| `list_groups` | `include_inactive` | Groups |
| `lock_queue` | `days_back` (60) | The lock pipeline, including `cancelled_but_still_ready_to_lock`; `ecw_data.extension_login` |
| `zoho_sync_status` | `days_back` (90), or `session_id` | Notes not in Zoho and why; with `session_id`, that session's live Zoho state; `extension_login` |
| `payments_status` | `paydays` (8) | Paydays, stub/list on file, lines needing review |
| `payment_match_results` | `pay_date`, or `date_from` / `date_to`; `limit` (100) | `paid`, `unpaid`, `missing` |
| `peer_supervision` | none | Cohorts, supervision sessions, caseload |
| `oo_appointments` | `date_from`, `date_to` | One-on-one appointments, pipeline state only |

`payment_match_results`:
- `paid`: pay-list lines matched to a session
- `unpaid`: `owed` (locked over 7 days ago, on no payday), `waiting_on_lock`,
  `no_note_and_not_locked`. Left out when `pay_date` is given
- `missing`: `lines_without_a_session` (with candidate sessions), `lines_set_aside`,
  `paydays_missing_a_stub_or_list`

### `extension_login`

Whether the eCW extension is running and signed in to eCW. It is at
`ecw_data.extension_login` in `lock_queue`, and at the top level in `zoho_sync_status`.

| Field | Meaning |
|---|---|
| `heartbeat_at` | When the extension last reported; `null` if it never has |
| `minutes_ago` | Age of that report. One is due every 15 minutes |
| `heartbeat_late` | `true` after 40 minutes: the status is old, and the computer or browser may be off |
| `status` | `logged_in`, `signed_out`, `signing_in`, `otp_required`, `locked_out_paused`, `no_tab`, `off_hours` (outside office hours, `backend/utils/workHours.js`) |
| `last_error` | The last sign-in problem, or `null` |
| `last_login_attempt` | When it last tried to sign in |
| `extension_version`, `auto_sign_in` | The copy that reported, and whether it signs itself in |
| `note` | The same in plain words |

`otp_required` and `locked_out_paused` need a person at that computer. Check
`heartbeat_late` before trusting `status`. Before the first report only `heartbeat_at`,
`status`, `last_error` and `note` are present.

## Write tools

Every call is logged, including refused ones: who (`mcp@api`), what was asked, before and
after, and any error. Entries are in the `activity_log` table and on the Activity page
(choose **mcp@api** or **Everyone**). File contents are not logged.

### `update_session`

```json
{ "session_id": "<id>", "status": "completed", "ready_to_lock": true, "locked": false, "reason": "why" }
```

Only `session_id` and at least one change are needed. `status` is `scheduled`,
`completed`, `cancelled` or `skipped`.

Cancelled session still marked Ready to Lock (find it with `lock_queue`):
- it really was cancelled → `{ "session_id": "<id>", "ready_to_lock": false }`
- it did happen → `{ "session_id": "<id>", "status": "completed" }`

Side effects:
- `completed` sends the note to Zoho. An AI-notes group gets a note written if it has
  none; an existing note is never replaced.
- `cancelled` / `skipped` clear Ready to Lock, and are refused on a locked or paid session.
- `ready_to_lock: true` makes the eCW extension lock the visit in eCW on its next run.
- `locked` also sets the lock in Zoho. It does **not** lock anything in eCW.
- Notes are never moved and no replacement session is added. The Group page's Cancel
  does that.

### `repost_zoho_note`

```json
{ "session_id": "<id>", "reason": "why" }
```

Posts the session's existing note to Zoho now, at any age (the scheduled sync stops at 14
days), replacing the note text in Zoho. Refused if the Zoho record is locked or doesn't
exist, the session has no note, or it was cancelled.

### `upload_pay_stub`

The PDF, or its figures:

```json
{ "pdf_base64": "<base64>", "filename": "stub.pdf" }
```
```json
{ "pay_date": "2026-04-30", "gross": 1650.00, "period_start": "2026-04-05", "period_end": "2026-04-18", "hours": 30 }
```

Only `pay_date` and `gross` are required in the second form. The same stub twice changes
nothing; a different gross for a payday that has a stub is refused.

### `upload_paid_sessions`

Exactly one of these, plus `pay_date` if known:

```json
{ "file_base64": "<base64>", "filename": "list.xlsx", "pay_date": "2026-04-30" }
```
```json
{ "text": "Sensory Gym 5:45 PM 4/16/2026\nProblem-Solving Skills Group 4/17/2026" }
```
```json
{ "rows": [ { "group": "Sensory Gym", "time": "5:45 PM", "date": "2026-04-16" } ] }
```

- Files: `.xlsx`, `.xls`, `.csv`, `.pdf`, `.eml`, `.txt`.
- `text` needs each line to end in its date. For any other table layout, send `rows`.
- Outcome `list` = filed; `lines`, `auto_matched` and `needs_review` say how it went.
- Outcome `needs_date` = **not filed**; call again with `pay_date` (`suggested_pay_date`
  is a guess to confirm).
- Sessions already on a payday are skipped, so re-sending is harmless.
- Amounts come from Ritzoini's pay rates, not from the list.

### `import_pay_email`

A whole payroll email, stub and/or list, as received:

```json
{ "subject": "Payroll 4/30/2026", "sent_date": "2026-04-28", "from": "office@example.com",
  "body": "<text>", "attachments": [ { "filename": "list.xlsx", "content_base64": "<base64>" } ], "pay_date": "2026-04-30" }
```

## Not available here

Choosing the session for a line in `lines_without_a_session`, setting a line aside, and
deleting a payday are done on the Payments 2.0 page.

Code: `routes/mcp.js` (endpoint, read tools, logging), `utils/mcpOperator.js` (the rest),
`test/mcpOperator.test.js`.
