# Notes Bot API

Lets one outside app (an AI bot) work the peer-note Co-Sign queue: pull notes
from InSync, run the AI review, read the results, and sign or reopen.

**These calls carry patient information, and signing is a real signature**, made
in InSync under the supervisor's login. Keep the key secret and do not log note text.

## Connecting

- Base URL: `https://ritzoini.onrender.com/api/notes-bot/v1`
- OpenAPI description (import this into the bot builder): `GET /openapi.json`, no key needed
- Every other call needs the header `Authorization: Bearer <key>`. Never put the key in a URL.
- JSON in and out. HTTPS only. 120 requests a minute.

## The usual run

1. `POST /pull` with `{}`. It answers at once with a `job_id`.
2. `GET /jobs/{job_id}` every 10 seconds or so until `status` is `done` or `failed`.
3. `POST /review` with `{"count": 25}`, then follow its job the same way. Repeat
   while `still_waiting` is above 0.
4. `GET /notes?review=clean` and `GET /notes?review=flagged` for the lists.
5. `GET /notes/{id}` for a note's full text, its AI review and a suggested reopen reason.
6. `POST /sign` or `POST /reopen`. Send `"dry_run": true` first to see what would happen.

## Calls

| Call | Body or query | What it does |
|---|---|---|
| `GET /status` | | Counts waiting, flagged and clean; any running job; whether signing is on |
| `GET /notes` | `status` (pending, reopened, signed), `review` (waiting, flagged, clean), `limit` (max 100), `offset` | List, without note text |
| `GET /notes/{id}` | | Full note and AI review |
| `GET /late-sessions` | `peer` (part of a name, optional) | Sessions held with no note yet, from the InSync calendars |
| `POST /pull` | `from`, `to` (YYYY-MM-DD, optional) | Starts a pull job |
| `POST /review` | `count` or `note_ids` (max 50) | Starts an AI review job |
| `GET /jobs/{id}` | | Progress and result |
| `POST /sign` | `note_ids` (max 20), `override_reason`, `dry_run` | Signs in InSync |
| `POST /reopen` | `note_ids` (max 20), `reason`, `dry_run` | Sends notes back to the peer |

## Which sessions are behind on their note

`GET /late-sessions` reads the peers' InSync calendars for the last 30 days. The
first call can take a minute; the answer is then reused for 10 minutes.

- `late`: overdue. A note is due by the end of the 3rd business day after the
  session. `days_late` is in business days.
- `not_due_yet`: no note, but still on time.
- `other`: sent back to the peer, or a note exists at a different time that day.
- `not_checked`: peers whose calendar can't be read. **They may have late notes
  too.** When `complete` is false, say so and name them.

These sessions have no note to sign or reopen. This call only reads.

## Rules the API enforces

- A note can be signed only after its AI review. A flagged note also needs an
  `override_reason`, which is recorded.
- `id` belongs to one version of a note. If the peer revises it, the old `id`
  can no longer be signed; list again to get the new one.
- `reopen` without a `reason` uses that note's `suggested_reopen_reason`. If
  there isn't one, the call needs a reason. The peer sees this text.
- Reopening may also send an email, depending on the Co-Sign Settings switch.
- One pull or review runs at a time. A second one gets a 409.

## Reading the answers

Sign and reopen return 200 with one entry per note in `results`. **Check each
entry's `ok`**; some can succeed while others are refused, and `message` says why.

If an entry has a `warning`, InSync has already done it but Ritzoini could not
save that. Do not retry; pull again.

If a sign or reopen call times out, do not assume it failed. Check the note with
`GET /notes/{id}` first.

| Code | Meaning |
|---|---|
| 400 | Something in the request is wrong; `error` says what |
| 401 | Missing or wrong key |
| 403 | Signing and reopening are switched off (read-only), or the call was not HTTPS |
| 404 | No such note, job or endpoint. Jobs are forgotten when the server restarts |
| 409 | A pull or review is already running |
| 429 | Too many requests |
| 503 | The API is switched off |

## Running it (Ritzoini side)

Environment variables on the Render backend:

- `NOTES_BOT_API_KEY`: 32 or more characters, for example from `openssl rand -hex 32`.
  Unset means the API is off. Changing it cuts the bot off.
- `NOTES_BOT_READ_ONLY=on`: the bot can still pull, review and read, but not sign or reopen.

Everything the bot does, except reading and dry runs, is in the Activity Log as
`notes-bot@api`. Tests: `node --test test/notesBot.test.js`.
