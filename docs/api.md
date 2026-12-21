# HTTP API reference

The dashboard talks to a small local API. AI agents and your own scripts can use the same
API. This page lists every route in `server/src/routes/`, plus the health check and the
live event stream defined in `server/src/index.ts`.

All examples use the fictional demo workspace from `scripts/seed-demo.mjs` (Northwind Labs,
Alex Morgan and colleagues). Responses are shortened with `…` where they are long.

## Basics

- **Address.** The server listens on `http://127.0.0.1:3001` only. Set `PORT` to change the
  port. `gtd start` and `npm run dev` both start it.
- **Local requests only.** Every request must use the host `127.0.0.1:<port>` or
  `localhost:<port>`. A request with another `Host`, a foreign `Origin` or
  `Sec-Fetch-Site: cross-site` gets `403 Forbidden`. This protects against DNS rebinding
  and browser form posts from other sites. The one cross-site request let through is a
  page load of the dashboard (`GET` or `HEAD`, `Sec-Fetch-Mode: navigate`,
  `Sec-Fetch-Dest: document`, outside `/api`), so a link to it from another site opens it;
  every `/api` path stays refused.
- **No authentication.** Anything that can reach the loopback port can use the API, so do
  not expose it through a proxy or tunnel.
- **JSON in, JSON out.** Send `Content-Type: application/json`. Bodies can be up to 10 MB.
  File uploads use `multipart/form-data` with a single field called `file` (50 MB maximum).
- **Partial updates.** `PUT` and `PATCH` routes merge the fields you send into the existing
  record. Fields you leave out keep their value.
- **Workspace.** Routes work on the workspace the server is currently pointed at (see
  [Workspace](#workspace)). Only the setup routes work before one is selected.
- **Paths in responses.** Many records include a `path` with the file's absolute location
  on disk. The examples below use `/Users/alex/gtd-demo` as the workspace folder.

### Errors

Errors come back as JSON with an HTTP status code:

```json
{ "error": "Error", "message": "Task not found: TASK-2099-9999" }
```

| Status | When |
|---|---|
| `400` | Invalid input (a bad id, a missing field, a path that leaves the workspace) |
| `403` | The request is not a trusted local request |
| `404` | The record or route does not exist |
| `409` | A conflict, for example a record that already exists |
| `413` | An upload over the 50 MB limit |
| `500` | An unexpected server error. The message is generic; details are in the server log |

A few routes return a simpler `{ "error": "…" }` body. They are noted below.

### Contents

- [Health and live events](#health-and-live-events)
- [Tasks](#tasks)
- [Stakeholders](#stakeholders)
- [Org charts](#org-charts)
- [Context notes](#context-notes)
- [Context updates](#context-updates)
- [Output templates](#output-templates)
- [Agents and skills](#agents-and-skills)
- [Profile](#profile)
- [Situation, insights and agent activity](#situation-insights-and-agent-activity)
- [Search and mentions](#search-and-mentions)
- [Kaizen](#kaizen)
- [Routines](#routines)
- [Workspace](#workspace)
- [First-run setup](#first-run-setup)

---

## Health and live events

| Method | Path | What it does |
|---|---|---|
| `GET` | `/health` | Checks that the server is up |
| `GET` | `/api/events` | Server-sent events: one `file_change` event each time a workspace file changes, and a `run-finished` event when a run started from this dashboard ends (`update_id`, `command`, `status`: `succeeded`, `failed` or `cancelled`, and `workspace`), after its record is saved, and a `run-change` event (no data) when a run in the workspace shown now is queued, starts, ends or leaves the queue |

```text
GET /health
→ 200 {"status":"ok","timestamp":"2026-10-28T09:00:00.000Z"}

GET /api/events
→ 200 text/event-stream
  event: connected
  data: {"timestamp":"2026-10-28T09:00:00.000Z"}

  event: file_change
  data: {"type":"change","path":"tasks/active/TASK-2026-0001/task.md","timestamp":"2026-10-28T09:01:00.000Z"}
```

The stream sends a comment line every 30 seconds to keep the connection open.

---

## Tasks

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/tasks` | List active tasks. Optional filters: `status`, `priority`, `tags` (comma-separated), `stakeholder_ref`, `search` |
| `POST` | `/api/tasks` | Create a task. Returns `201` with the new task and its generated id |
| `GET` | `/api/tasks/:id` | Get one task's frontmatter. An active task also has `file_revision`, a hash of `task.md` as read (never written into the file) |
| `PUT` | `/api/tasks/:id` | Send a nonempty object of task fields. Include the last `updated_at` string as `expected_updated_at` to refuse a stale save (`409`), and the `file_revision` read with it as `expected_revision` to refuse a save over a file changed without a newer `updated_at` (an assistant's edit). The answer carries the `file_revision` of what was written. An empty edit or a non-string version returns `400`. Replacing the stakeholder list updates its references, including when removing the last person. Edits preserve the task's identity, creation time, `routine_ref` and `routine_occurrence`. |
| `DELETE` | `/api/tasks/:id` | Delete the task folder and everything in it. Returns `204` |
| `POST` | `/api/tasks/:id/archive` | Move the task to `tasks/archive/` and set its status to `archived` |
| `GET` | `/api/tasks/:id/content` | Get the Markdown body of `task.md` |
| `PUT` | `/api/tasks/:id/content` | Replace the Markdown body. Body: `{ "content": "…" }` |
| `POST` | `/api/tasks/:id/execution-package` | Build and save an execution package for an agent. Returns `201` |
| `GET` | `/api/tasks/:id/execution-package/preview` | Preview the files and size of the package without saving it. It never pins a meeting |
| `GET` | `/api/tasks/:id/output-check` | A basic, read-only check of an active task's finished work, for any run (dashboard, terminal, editor or another assistant). Returns `status`, `deliverables` (the ids checked, cancelled rows left out; an unusual id is shown as its position, `#2`), `latest_log` (`{ at }`, the newest non-empty run log in `executions/` dated by its file name, `at: null` when undated; `null` when there is none) and `findings`, fixed codes only: `no_rows`, `not_complete`, `no_file_path`, `link_unverified` (the file is not in this task's `deliverables/` folder, or the path is absolute, has `..` or goes through a link), `file_missing`, `file_empty`, `wrong_format`, `pdf_damaged` (starts like a PDF but does not end with `startxref`, an offset and `%%EOF`), `format_unverified`, `office_encrypted`, `unreadable`, `open_change_requests` / `unknown_change_requests` (`count`), `no_run_log`, `log_before_feedback` (the latest dated log is older than the newest change request, or undated). Format checks are basic: the extension, `%PDF-` and a complete trailer (`startxref`, the offset and `%%EOF` ending its last 2 KB) for PDF, the ZIP signature and the content folder for Word, PowerPoint and Excel, non-empty text for Markdown, HTML and text. Never changes a file; never returns file contents or paths. `status` is `unknown` for a status the app does not write; `updated_at` (ISO or null) and `inputs` (a short fingerprint of each checked row's id, status, file link and format) let the page tell a result for other inputs. Only regular files are opened (never through a link, never a pipe). `404` for an archived or unknown task |
| `GET` | `/api/tasks/:id/meeting-sources` | The meetings the Objective mentions (`[@title](/meetings/<id>)`), as pinned when the task was saved, checked against what is there now: `selection` (when, the meetings with their files and SHA-256, record and review state, and `problems` for mentions that could not be pinned), `unpinned` (mentioned since), `sources` (each pinned file `ok`, `changed` or `missing`), `record_changed`. Saving a task pins newly mentioned meetings; a pin is never refreshed by itself |
| `GET` | `/api/tasks/:id/meeting-action` | For a task made from a meeting action item: what the meeting record says about that item now, compared with the version the task was made from (`meeting_action_source`; the original record for a task made before tasks recorded it, `legacy: true`). `state`: `none` (not from a meeting), `current`, `changed` (with `changes`: `description`, `owner` or `due_date`, `before` and `after`), `conflict` or `broken` (the record's versions do not hold; nothing compared), `unknown` (what the task saved about its version cannot be read, or is no longer one of the record's versions), `ambiguous` (an older task, and the original has two items alike) or `gone`. Also `meeting` and `current` (the version compared with). Computed each time; the task is never changed by it |
| `POST` | `/api/tasks/:id/meeting-sources/refresh` | Pin the mentioned meetings again as they are now, as a new selection. Earlier selections stay in `sources/meetings.json`. Returns the check |
| `GET` | `/api/tasks/team-reviews` | The decks of active tasks that have a current team review, for the board: `[{ task, deliverable, status }]`. Reads only the review records |
| `GET` | `/api/tasks/:id/deliverables/:delId/team-review` | Whether a deliverable's deck can be opened for team review, and its current review: `{ unavailable?, review }`. `unavailable` says why not, in plain words (not a finished `.pptx` in the task's folder, or the task is archived). `review` is `null` or `{ round, folder, status, converted_at, artifact_url?, slides, not_converted, source_changed, ready_for_feedback }`; `status` is `converted` (prepared, not opened in Claude yet), `open` or `closed`; `source_changed` (advisory) means the deck changed since it was converted; `ready_for_feedback` means the review is open with its artifact, link and baseline version recorded. Read only |
| `POST` | `/api/tasks/:id/deliverables/:delId/team-review` | Convert the deliverable's deck for a Claude Slides artifact (#578) into `tasks/active/<id>/brainstorm/<subject>_<yymmdd>/` (the record `brainstorm.md`, `source/deck.pptx`, `conv/`). Returns `{ review, already }`. An open review, or one prepared from the same deck and not opened yet, is returned as it is (`already: true` when open); otherwise every conversion gets a new folder, claimed exclusively. Nothing that exists is replaced or removed, and the task and the deck are never changed. `409` when the deck cannot be opened (with the reason) or is being prepared already, `422` when the deck cannot be converted |
| `GET` | `/api/tasks/:id/files` | List the files attached to the task |
| `GET` | `/api/tasks/:id/progress` | What the task's folder shows of its work, for each deliverable's progress: `deliverable_files` (the files directly in `deliverables/`, newest first, each `{ name, modified }`), `execution_logs` (how many files `executions/` holds) and `last_activity_at` (when `task.md` or a file in `deliverables/`, `executions/` or `notes/` last changed). Only regular files, never through a link; dot files are left out. Read only |
| `GET` | `/api/tasks/:id/folder` | The task's folder, for **Open folder**: `{ folder }`, relative to the workspace with `/` (`tasks/active/<id>`, or `tasks/archive/<id>` once archived). Read only. `404` when neither holds the task, `400` for an invalid id or a folder that is a link |
| `POST` | `/api/tasks/:id/files` | Upload a file to the task (multipart, field `file`). Returns `201` |
| `DELETE` | `/api/tasks/:id/files/:filename` | Delete one attached file. Returns `204` |
| `GET` | `/api/tasks/:id/run` | The task's background run and whether one can start now. Changes nothing. Returns `run` (the current or last run from `.situation-board/task-runs/`, or `null`: `task_id`, `run_id`, `status` (`starting`, `running`, `ending`, `succeeded`, `incomplete`, `failed`, `cancelled`), `started_at`, `ended_at`, `heartbeat_at`, `pid`, and when it ended without success `reason` and `findings`, fixed codes only; while it goes in this dashboard also `steps`, `saved` (each deliverable whose file was seen saved: `deliverable_id`, `observed_at`), `step_count` and `last_step_at`), `eligible` (`{ ok: true, kind: "first" | "rework" }`, or `{ ok: false, code, format? }`: a fixed code the page words, `owned` while a run goes), `draftOnly` (a first run with a PDF deliverable can only be prepared as a draft), `draft` (a reviewed draft waits in this server process) and `recovery` (an interrupted publication to acknowledge; absent when there is none). Never a path, a prompt or the tool's output |
| `POST` | `/api/tasks/:id/run` | Use `draft: true` with the seen task timestamp, revision, account and kind to prepare an in-memory draft. The default still runs the task directly. |
| `POST` | `/api/tasks/:id/run/cancel` | Stop the task's background run, with everything it started. Body: `{ "run_id": "…" }`, the run the page showed: a late Stop never ends a newer run (`409` `not_going` otherwise, `400` without a valid id). Waits up to 8 seconds for the run to end, then returns it as `GET` does |
| `GET` | `/api/tasks/:id/draft` | Review the draft in this server process. Returns null or the files, log, proposed edits and one-shot confirmation fields. Do not cache or log the response. |
| `POST` | `/api/tasks/:id/draft` | Send action publish or discard with the reviewed run, token and candidateSha256. A stale attempt fails. To acknowledge an interrupted save use action acknowledge with attempt and inventory from the run's recovery field. This preserves the files. |
| `GET` | `/api/tasks/:id/owner` | Whether an assistant was asked to work on the task from the dashboard (**Run in …** on the task page): `{ state: "free" }`, `{ state: "owned", owner: { task_id, owner_id, kind, tool, started_at } }`, or `{ state: "unreadable", file }` when the record in `.situation-board/task-owners/` cannot be read. Read only |
| `POST` | `/api/tasks/:id/owner/release` | Resume editing. Body: `{ "owner_id": "…" }`, the run the user saw. Removes the record only when it is that run (`409` when the task was started again meanwhile); an unreadable record is never removed here. Nothing else releases it: the app cannot see when a terminal session ends |
| `GET` | `/api/task-queue` | The waiting line of background task runs: `{ where, paused, paused_reason, items: [{ queue_id, task_id, state, reason, position, queued_at }] }`. `where` is `here` (this dashboard keeps it), `elsewhere` (another dashboard window), `closed` (its dashboard closed or restarted: those tasks were not started and never start by themselves) or `none`. Ids, states, positions and codes only. Read only |
| `POST` | `/api/task-queue` | Add a task to the line. Body: `{ task_id, seen, seen_revision, account }`, the task version and Claude account the page showed; the start uses exactly these. Checked like a start (`409` with the same codes; `already_queued`, `already_running`, `queue_full`, `line_elsewhere`). When a run ends, however it ends, the next waiting task starts; a task that changed since, is no longer eligible or someone else works on is not started (`state: not_started` with a `reason`); a run that ended for the account or the plan pauses the line. The line lives in the dashboard process; `.situation-board/task-queue.json` only shows it |
| `POST` | `/api/task-queue/resume` | Start the line again after it paused |
| `POST` | `/api/task-queue/pause` | Pause the line: nothing new starts (a start being checked is not launched); a run going goes on |
| `POST` | `/api/task-queue/remove` | Take one task out of the line. Body: `{ "queue_id": "…" }` |

While a task has an owner record (or one that cannot be read), the dashboard does not change it: saves, Request changes,
waiting, the Markdown body, archive, delete, attached files and execution packages answer `409` with
`details.code: "task_owned"` and the reason in plain words, and System cleanup skips the task.

Task statuses are `backlog`, `ready`, `in_progress`, `blocked`, `review`, `in_review`,
`approved`, `done` and `archived`. Priorities are `critical`, `high`, `medium` and `low`.
The optional `board_column` is the board column a task was dropped in, when several columns
share a status (see `/api/workspace/board`); `null` removes it. Any other value than a column id
is refused with `400`.

```text
GET /api/tasks?status=in_progress
→ 200 [{"id":"TASK-2026-0001","title":"Board update: Q3 operations review","status":"in_progress",
        "priority":"critical","due_date":"2026-10-30","stakeholder_refs":["STK-0001","STK-0005"],
        "deliverables":[{"id":"D1","format":"pptx","template_ref":"OUT-executive-deck",
        "status":"in_progress","file_path":"tasks/active/TASK-2026-0001/deliverables/q3-board-update.pptx"}, …], …}]

POST /api/tasks
{"title":"Draft the Q4 hiring plan","priority":"medium","due_date":"2026-11-14",
 "stakeholders":[{"ref":"STK-0002","role":"approver"}],
 "deliverables":[{"format":"md","template_ref":"OUT-plain-text"}]}
→ 201 {"id":"TASK-2026-0152","title":"Draft the Q4 hiring plan","status":"backlog","priority":"medium",
       "due_date":"2026-11-14","stakeholder_refs":["STK-0002"],
       "path":"/Users/alex/gtd-demo/tasks/active/TASK-2026-0152/task.md", …}

GET /api/tasks/TASK-2026-0001
→ 200 {"id":"TASK-2026-0001","title":"Board update: Q3 operations review","status":"in_progress", …}

PUT /api/tasks/TASK-2026-0152
{"status":"in_progress"}
→ 200 {"id":"TASK-2026-0152","status":"in_progress","updated_at":"2026-10-28T09:05:00.000Z", …}

DELETE /api/tasks/TASK-2026-0152
→ 204 (no body)

POST /api/tasks/TASK-2026-0007/archive
→ 200 {"message":"Task TASK-2026-0007 archived"}

GET /api/tasks/TASK-2026-0001/content
→ 200 {"content":"Ten-slide deck on Q3 delivery, cost and the FY27 plan."}

PUT /api/tasks/TASK-2026-0001/content
{"content":"Ten-slide deck on Q3 delivery, cost and the FY27 plan.\n\nOpen with the answer."}
→ 200 {"message":"Content updated"}

POST /api/tasks/TASK-2026-0001/execution-package
{"includeStakeholders":true,"includeContext":true,"includeProfile":true,"includeTemplate":true}
→ 201 {"id":"28ec2f40-…","task_id":"TASK-2026-0001","files":[…],"skills":[…],"permissions":{…},
       "command":"claude …","total_size_bytes":5120,"saved_path":"/Users/alex/gtd-demo/…"}

GET /api/tasks/TASK-2026-0001/execution-package/preview
→ 200 {"estimatedTokens":1002,"files":[{"path":"/Users/alex/gtd-demo/tasks/active/TASK-2026-0001/task.md",
        "type":"task","size":1023,"hash":"64ed1f…"}],"command":"claude …"}

GET /api/tasks/TASK-2026-0001/files
→ 200 [{"name":"notes.txt","size":3,"modified":"2026-10-28T09:10:00.000Z","type":"txt"}]

POST /api/tasks/TASK-2026-0001/files   (multipart: file=@notes.txt)
→ 201 {"name":"notes.txt","size":3,"modified":"2026-10-28T09:10:00.000Z","type":"txt"}

DELETE /api/tasks/TASK-2026-0001/files/notes.txt
→ 204 (no body)
```

The execution package options all default to `true`. You can also pass
`selectedContextIds` and `selectedStakeholderRefs` to limit what goes in.

---

## Stakeholders

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/stakeholders` | List stakeholders. Optional `type=people` or `type=groups` |
| `POST` | `/api/stakeholders` | Create a stakeholder. Returns `201` |
| `GET` | `/api/stakeholders/:id` | Get one stakeholder |
| `PUT` | `/api/stakeholders/:id` | Update a stakeholder's fields |
| `DELETE` | `/api/stakeholders/:id` | Delete a stakeholder and remove them from every org chart. Returns `204` |

```text
GET /api/stakeholders?type=people
→ 200 [{"id":"STK-0004","name":"Daniel Okafor","role":"Head of Logistics","organization":"Northwind Labs",
        "influence":"executor","what_matters":"Clear priorities and realistic deadlines.", …}, …]

POST /api/stakeholders
{"name":"Jordan Lee","role":"Finance Business Partner","organization":"Northwind Labs","influence":"influencer"}
→ 201 {"id":"STK-0007","name":"Jordan Lee","role":"Finance Business Partner", …}

GET /api/stakeholders/STK-0004
→ 200 {"id":"STK-0004","name":"Daniel Okafor","role":"Head of Logistics", …}

PUT /api/stakeholders/STK-0004
{"what_matters":"Clear priorities, realistic deadlines and early warning on volume."}
→ 200 {"id":"STK-0004","what_matters":"Clear priorities, realistic deadlines and early warning on volume.", …}

DELETE /api/stakeholders/STK-0007
→ 204 (no body)
```

---

## Org charts

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/org-charts` | List every chart. With `?stakeholder=STK-0001`, return that person's position in each chart instead |
| `POST` | `/api/org-charts` | Create a chart. Returns `201` |
| `GET` | `/api/org-charts/:id` | Get one chart |
| `PUT` | `/api/org-charts/:id` | Update a chart's name, description, members or units |
| `DELETE` | `/api/org-charts/:id` | Delete a chart (the stakeholders stay). Returns `204` |

```text
GET /api/org-charts
→ 200 [{"id":"ORG-0001","name":"Northwind Labs leadership","organization":"Northwind Labs",
        "members":[{"ref":"STK-0001"},{"ref":"STK-0002","reports_to":"STK-0001"}, …], …}]

POST /api/org-charts
{"name":"Logistics team","organization":"Northwind Labs","members":[{"ref":"STK-0004"}]}
→ 201 {"id":"ORG-0002","name":"Logistics team","members":[{"ref":"STK-0004"}], …}

GET /api/org-charts/ORG-0001
→ 200 {"id":"ORG-0001","name":"Northwind Labs leadership", …}

PUT /api/org-charts/ORG-0002
{"description":"Daniel's direct reports"}
→ 200 {"id":"ORG-0002","description":"Daniel's direct reports", …}

DELETE /api/org-charts/ORG-0002
→ 204 (no body)
```

---

## Context notes

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/context` | List context notes. Optional `category` |
| `POST` | `/api/context` | Create a note. Returns `201` |
| `GET` | `/api/context/:id` | Get one note with its body |
| `PUT` | `/api/context/:id` | Update a note. Changing `category` moves its folder |
| `DELETE` | `/api/context/:id` | Delete a note and its folder. Returns `204` |
| `GET` | `/api/context/:id/files` | List the note's attachments |
| `GET` | `/api/context/:id/folder` | The note's folder, for **Open folder**: `{ folder }`, relative to the workspace with `/` (`context/<category>/<slug>`; it moves with the category). Read only: nothing is migrated or moved. `404` for no such note, or one that is still an old single file (`<category>/<slug>.md`) with no folder of its own, `400` for a folder that is a link |
| `POST` | `/api/context/:id/files` | Upload an attachment (multipart, field `file`). Returns `201` |
| `GET` | `/api/context/:id/archive` | Download the note's folder (note and attachments) as a ZIP |
| `GET` | `/api/context/:id/files/<path>` | Open an attachment in the browser. Add `?download=1` to save it. The path may include subfolders |
| `DELETE` | `/api/context/:id/files/:filename` | Delete one attachment. Returns `204` |

The built-in categories are `company`, `organization`, `strategy`, `programs`, `decisions`,
`risks`, `glossary` and `situation`. A workspace can add its own (below); a note's `category` is
the id of either kind, matched without case. Any other value is refused with `400`.

### Context categories

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/context/categories` | Every category: the built-in ones first (`builtin: true`), then the workspace's own in the order they were added |
| `POST` | `/api/context/categories` | Add a category: `{label, description?}`. The id (its folder) comes from the label. Returns `201` |
| `PUT` | `/api/context/categories/:category` | Rename it or change its description. The id, the folder and its notes stay |
| `DELETE` | `/api/context/categories/:category` | Remove it. Only while it holds no note (`409` otherwise). Its folder goes when empty. Returns `204` |

The workspace's own categories are kept in `context/categories.md` (frontmatter `categories`,
each with `id`, `label` and an optional `description`). A label is 1 to 40 characters and unique
without case among all categories; a description is up to 300 characters. Built-in categories
cannot be changed or removed (`400`), and a workspace has up to 30 of its own (`409`). An entry
written by hand that is not valid, or repeats an earlier entry's id, is skipped. Every other id
is listed, up to the 30: entries with a label no earlier entry has come first, and the others fill
any room left. A label taken by a built-in category or an entry listed before is shown as the id,
or as `label (id)` when the id is taken as a name too. Notes in a
folder that is not a category are not listed, as before; adding a category with that folder's id
shows them.

A change rewrites `context/categories.md` only from a complete read and keeps what the dashboard
does not use: other frontmatter fields, entries it skips, an entry's own extra fields and the text
below the frontmatter, byte for byte. When the file exists but cannot be read that way (not
valid or not closed frontmatter, `categories` not a list, not UTF-8, over 1 MB, a link or folder,
or unreadable), or the change would make it larger than 1 MB, add, rename and remove answer `409`
with `details.code` `category_registry_unreadable` and change nothing; listing still shows what it
can read. A change that would hide another listed category (at the 30-category limit, a rename can
let an entry skipped for a repeated label take its place) answers `409` with `details.code`
`category_would_hide`. Removing a category whose folder cannot be scanned answers
`409` with `details.code` `category_scan_failed` and keeps the category. A note saved or moved into
a category removed meanwhile is refused with `400` (`details.code` `category_gone`), never written
where it would be hidden.

```text
POST /api/context/categories
{"label":"Vendors","description":"Suppliers, their contracts and service levels."}
→ 201 {"id":"vendors","label":"Vendors","description":"Suppliers, their contracts and service levels.","builtin":false}

PUT /api/context/categories/vendors
{"label":"Suppliers"}
→ 200 {"id":"vendors","label":"Suppliers","description":"Suppliers, their contracts and service levels.","builtin":false}

DELETE /api/context/categories/vendors
→ 409 {"error":"Error","message":"This category still holds 2 notes. Move them to another category or delete them first."}
```

```text
GET /api/context?category=risks
→ 200 [{"id":"CTX-single-freight-carrier-dependency","category":"risks",
        "title":"Single freight carrier dependency", "body":"…", …}]

POST /api/context
{"category":"glossary","title":"OTIF","body":"On time, in full. Share of orders delivered complete by the promised date."}
→ 201 {"id":"CTX-otif","category":"glossary","title":"OTIF","slug":"otif", …}

GET /api/context/CTX-operations-org-chart
→ 200 {"id":"CTX-operations-org-chart","category":"organization","title":"Operations org chart",
       "body":"Logistics, Customer Success and Procurement report to the COO.", …}

PUT /api/context/CTX-otif
{"body":"On time, in full. Target for FY27 is 96%."}
→ 200 {"id":"CTX-otif","body":"On time, in full. Target for FY27 is 96%.", …}

DELETE /api/context/CTX-otif
→ 204 (no body)

GET /api/context/CTX-operations-org-chart/files
→ 200 [{"name":"org-chart.pdf","size":48211,"modified":"2026-10-28T09:00:00.000Z","type":"pdf"}]

POST /api/context/CTX-operations-org-chart/files   (multipart: file=@org-chart.pdf)
→ 201 {"name":"org-chart.pdf","size":48211,"modified":"2026-10-28T09:00:00.000Z","type":"pdf"}

GET /api/context/CTX-operations-org-chart/archive
→ 200 application/zip (operations-org-chart.zip)

GET /api/context/CTX-operations-org-chart/files/org-chart.pdf?download=1
→ 200 application/pdf (as an attachment)

DELETE /api/context/CTX-operations-org-chart/files/org-chart.pdf
→ 204 (no body)
```

---

## Context updates

A context update collects new material (a transcript, notes, slides), gets proposals from
an agent and applies them to the context notes after review. The agent commands make some
state changes by editing `update.md`; the routes below are the ones the dashboard makes.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/context-updates` | List context updates. A `ready` update that is not the user's move has `waits_on_agent: true`: its analysis is queued or running in this dashboard (a run another dashboard, or this one before a restart, recorded counts while its process is alive), or the meeting digest will start it by itself on its next check (on, Analyze automatically on, its last attempt waiting for another run, and the update never had a run). A run queued in another dashboard is not seen. Other updates have no such field |
| `POST` | `/api/context-updates` | Create an update. Body: `title`, `source_date`, `notes`, `text` (all optional). Returns `201` |
| `GET` | `/api/context-updates/:id` | Get one update with its proposals, and the current and proposed content. `held_meetings` lists the meetings it holds, in its own order, as the Meetings page links them: `id`, `title`, `meeting_date`, `files`, `record_index` (the place of its record in `meeting_records`, or `null` when no record is certain) `linkable` (its id is final; a record-only meeting's is not until the update is done), `recorded` (it came from a recording) and, on a done update, `has_folder` (it got a folder of its own); empty for an update about something else. The review uses it to open at one meeting (`/context/updates/<id>?meeting=<meeting id>`), only at a `linkable` one. `materials_folder` is its `materials/` folder, relative to the workspace, while it holds files (for **Open folder**), and `null` once they are deleted or when there are none. A `meeting-correction` also has `correction_review`: `base` (the version it corrects, as confirmed, or `null` when that is gone or changed), `stale` (another correction finished first; it can only be closed), `blocked` (why approving would be refused now, checked against the versions themselves: stale, a changed source or meeting, slots that no longer match, a field with a change marked not sure that changed anyway, or such a change that does not quote a value exactly, a pin that is not one of the meeting's files (an analysis started from the dashboard is refused for that too), a changed speaker without its transcript pinned at the start; empty once done), `changes` and `doubts_dropped` (what the version corrected was not sure of and the corrected record no longer is) (each field the record changes, decided on its values; `before` and `after` as lines to read). With `?workspace=<path>` (a link from a page opened from a run-finished notice; also on `/materials/…`), it is read only when that workspace is the one open: `409` otherwise. Any request may say the same in an `X-GTD-Workspace` header (the path, URI-encoded): refused with `409` before anything is read or changed when another workspace is open |
| `PATCH` | `/api/context-updates/:id` | Edit `title`, `source_date` or `notes` |
| `DELETE` | `/api/context-updates/:id` | Delete an update. Returns `204` |
| `POST` | `/api/context-updates/:id/materials` | Upload material (multipart, field `file`). Returns `201`. For a WebVTT transcript or a Word document (`.docx`) the response names the readable copy written next to it (`transcript`, `transcript_complete`), or says why none was made (`transcript_problem`); the copy is also recorded in the update's `transcripts`. `409` when the same file is already in the update |
| `GET` | `/api/context-updates/:id/materials/<name>` | Open material in the browser. Add `?download=1` to save it |
| `DELETE` | `/api/context-updates/:id/materials/:name` | Delete one piece of material. A readable transcript copy recorded for it goes too, unless it was changed. Returns `204` |
| `GET` | `/api/meeting-queue` | Meetings waiting for the digest, oldest first, and queue folders that cannot be read |
| `POST` | `/api/meeting-queue` | Start a meeting for the queue. Body: `title`, `meeting_date` (YYYY-MM-DD), `participants` (up to 50 `{ name, ref? }`, `ref` a stakeholder id: who is expected, listed in the digest as expected, not proven). Returns `201` with a `draft` |
| `POST` | `/api/meeting-queue/:id/files` | Add one file to a draft meeting (multipart, field `file`; at most 10 files per meeting). Streamed to disk. A recording (WAV everywhere; M4A, MP3, AAC, FLAC, AIFF or CAF on macOS) up to 4 GB (4 GB of recordings per meeting) and marked `recording: { status: 'pending' }`: the meeting waits for its transcript before a digest takes it; a WAV must be PCM or 32-bit float. Anything else up to 50 MB (100 MB per meeting). `415` for a recording this computer cannot transcribe, `413` over the limit, `507` without enough free disk space, `409` for the same file twice. Returns `201` |
| `POST` | `/api/meeting-queue/:id/recording` | Start recording into a draft meeting. Body: `token`, a random writer token from the page. Returns `201` with `generation`, `offset`, `language` (fixed now, whatever Settings say later) and `language_changes`; the same token gets the same session back. One recording is open at a time on a workspace: another one must be finished or discarded first (`409`) |
| `PUT` | `/api/meeting-queue/:id/recording?offset=N` | Add a block of 16 kHz mono 16-bit audio, up to 1 MB. Body: `application/octet-stream`; header `X-Recording-Token`. `offset` is the bytes of audio before this block. Stored and synced to disk before the reply, which gives the new `offset`. A block sent again is compared and stored once; `409` with `details.offset` for a gap or different audio, `507` when the disk is nearly full (what was saved stays) |
| `POST` | `/api/meeting-queue/:id/recording/finish` | Seal the recording and add it to the meeting. Body: `token` and `offset` (must be what the server holds), or `recover: true` with its `generation` for an interrupted recording, which seals what is stored and refuses any page still sending. `generation` also makes a repeat after a lost reply safe, and `queue: true` queues the meeting in the same step. To discard, remove the meeting |
| `PUT` | `/api/meeting-queue/:id/recording/language` | The language being spoken from now on, for the recording's transcripts. Body: `token` (the writer token), `language` (`auto` or a language code). It applies from the audio saved so far, which `at` in the reply says, in seconds; a speech part ends there. Returns `{ language, language_changes, at }`. `409` for another page or once the recording is sealed |
| `GET` | `/api/meeting-queue/:id/recording/transcript?from=N` | The live transcript of the recording being made, from segment `N` (at most 500 per call): `generation`, `status` (`loading`, `live`, `finishing`, `stopped` with a `reason`, `done`, or `unavailable` when this dashboard has none for it), `next` (where to read on) and `segments` (`i`, `start`, `end`, `text`). A server-sent `live-transcript` event says there is more (`meeting`, `generation`, `next`, `status`), without the text |
| `GET` | `/api/meeting-queue/:id/transcripts/:file` | A recording's transcript or live draft, to read. `404` for any other file |
| `POST` | `/api/meeting-queue/:id/queue` | The draft is complete, or a meeting on hold is queued again: the next digest can take it. `409` without a file, or with a recording in progress |
| `DELETE` | `/api/meeting-queue/:id` | Remove a meeting and its files from the queue. `409` while a digest is being made from it. Ends its transcription if one runs. Returns `204` |
| `POST` | `/api/meeting-queue/:id/recordings/:file/stop` | Stop a recording's transcription (running or waiting): nothing of it is kept, and the recording becomes `stopped`. `409` when it is not being transcribed. Returns the meeting |
| `POST` | `/api/meeting-queue/:id/recordings/:file/retry` | Put a `stopped`, `failed` or `partial` recording back in line; a partial transcript is removed. `409` otherwise. Returns the meeting |
| `PUT` | `/api/meeting-queue/:id/priority` | The meeting's place in line for transcription. Body: `first` (`true`: **Transcribe next**, before the other waiting meetings, the latest choice first; `false`: **Move back**, safe to repeat), `now` (with `first: true`: **Transcribe now**) and, required with `now`, `generation`: the job the page showed, a queued recording's `generation` or the `generation` in `transcription` (a Transcribe again running in this dashboard). Now stops the running transcription with nothing published and puts its recording back to `pending`, in line right after this meeting, which then starts; the stopped one starts again from the beginning. Stored as `transcribe_first_at` on the meeting, cleared once none of its recordings waits or runs. `409` when no recording of the meeting waits or a digest holds it; with `now`, also when `generation` is missing or is not the job running now (nothing is stopped), and when the meeting could not start now (its model is not downloaded, or its last result could not be saved): it is then put first but the running job goes on. A repeat once the meeting runs changes nothing. Returns the meeting |
| `PUT` | `/api/meeting-queue/:id/recordings/:file/lines` | Move one line of a recording's transcript to another speaker. Body: `transcript_sha256` (the transcript the page showed), `part` (`index`: the line's place among the transcript's `[start → end]` lines from 0, `start`: its start time as written, `text_hash`: FNV-1a 32-bit hex of its words with spaces collapsed) and `to` (a label the transcript has, counting earlier moves, or `"new"` for one above the highest). `moves_revision`: the fingerprint of the moves the page saw (FNV-1a 32-bit hex of each stored move `index|start|text_hash|from|to`, by index, joined by newlines; `811c9dc5` for none); a request made on other moves gets `409`, so a stale Restore or a retried New speaker never changes what another window did. Moving a line on drops the name of a label only a move made once no line counts for it. Moving a line to its own label takes the move back. Stored as `recording.speaker_moves` for that transcript only; the transcript file never changes, and the digest lists the moves as `lines_moved_by_user`. `400` for an invalid request or label, `409` when the transcript or the line changed or a digest holds the meeting. Returns the meeting |
| `PUT` | `/api/meeting-queue/:id/recordings/:file/speakers` | Name the speakers of a recording's transcript. Body: `transcript_sha256` (the transcript the page showed) and `names`, e.g. `{ "Speaker 2": { "name": "Kim Park", "ref": "STK-0002" } }`, `null` to take a name back. Only labels the transcript has; the names hold for that transcript only, and the digest lists them as `speakers_named_by_user`. `409` when the transcript changed or a digest holds the meeting |
| `POST` | `/api/voiceprints/suggestions/use` | "Sounds like": name a speaker as the suggested stakeholder. Body: `source` (`{ kind: 'queue', meeting, file, transcript_sha256 }`, `{ kind: 'folder', meeting, version, transcript_sha256 }`, or with `recording` (as queued) a reviewed meeting's original transcript: `{ kind: 'folder', meeting, version: 'v1', recording, transcript_sha256 }`; a `{ kind: 'review', update, meeting, recording, transcript_sha256 }` source has no suggestions and returns `409`), `label`, `ref` and `model_sha256` as the suggestion gave them. Goes through the source's own confirm path; `409` when the transcript, the suggestion or the speaker model changed. Returns `204` |
| `POST` | `/api/voiceprints/suggestions/dismiss` | "Not them": hide one suggestion. Body: `source`, `label`, and for a reviewed meeting's original transcript (`source.recording`) also `ref` and `model_sha256` as the page showed them: only that suggestion, still open, is hidden (`409` otherwise). Nothing about the voice is kept. Returns `204`. Use is also refused (`409`) once the person's voice is forgotten, they are no longer a stakeholder, or Recognize known voices is off |
| `POST` | `/api/meeting-queue/:id/recordings/:file/accept` | Use a `partial` transcript as it is, so a digest can take the meeting. `409` otherwise. Returns the meeting |
| `POST` | `/api/meeting-queue/:id/recordings/:file/use-live` | Use the live transcript (the recording's `draft`) instead of waiting for the chosen model to transcribe it again. Body: `draft_sha256`, the draft the page showed. The draft and the recording are checked against their hashes; it becomes the transcript (`accepted_live: true`), and a partial transcript made meanwhile is removed. `409` while the accurate one is being made (stop it first, with `generation` in the body of `stop`), or when the draft changed |
| `GET` | `/api/meetings/history` | Every meeting a context update holds (digests and updates imported by hand), newest first: its id (`MQ-…`, `CU-…-M-nn`, or `CU-…` before analysis), `linkable`, `review_state` (`waiting`, `provisional`, `final`), `record_state` (`linked`, `ambiguous`, `none`), its update, record and whether it is kept or deleted, `update_keeps_files` (its update keeps all its original files, so System cleanup leaves it alone), `has_text` (a transcript or notes of it is on disk now, before any cleanup its update still has to finish when next opened) and `has_files` (any file of it is, a recording alone included) |
| `GET` | `/api/meetings/search?q=` | Meetings whose own transcripts and notes hold every word of `q` (2 to 200 characters; any case, full-width and half-width alike): queued meetings and meetings an update holds, not those in the trash, never audio or other files. Returns `{ results, searched }`; each result has the meeting `id`, `places` (how many turns or lines hold a word) and up to three `snippets` (`file`, `time` of a transcript turn, `speaker`, `text`). `400` for a query out of range |
| `GET` | `/api/meetings/:id` | One meeting held by an update: the summary above, its `record`, and its `sources` (each with `kind`, `state` `present`, `unavailable` or `missing`, `sha256`, `readable`, and `playable` when its audio is here). `upgrade`, for a meeting kept before meeting folders: `{ state: 'pending' }` while the dashboard gives it its own folder in the background (opening the meeting never copies anything itself), then `{ state: 'done', problem, skipped }`, where `skipped` lists each Files row left in the update with the `kind` of the file itself (`transcript`, `notes` or `recording`) and a `reason` (`changed`, `unverified`, `shared`, `unsafe`, `no_room` (copied once there is room) or `stopped` (that copy kept failing)) and `problem` is `blocked` (a folder of it is there already and was left alone; the meeting is read from its update), `failed` or null; null for every other meeting. `409` for a record-only meeting whose update is not done yet |
| `GET` | `/api/meetings/:id/folder` | Where the meeting's files are on this computer now, for **Open folder**. Read only. Returns `stage` (`queued` in the meeting queue, `update` in an update not done yet, `reviewed` in `meetings/<id>/`, `kept` in a done update's materials from before meeting folders), `path` (the folder, relative to the workspace, with `/`), `shared` (`path` is an update's `materials/`, which holds more than this meeting), `first_file` (the meeting's first file there when `shared`, else `null`), `has_audio`, `has_text` and `recorded` (it came from a recording, so `has_audio: false` after review means the recording was not kept). `400` for an invalid id, `404` with the reason for a meeting in the trash, deleted, or with no files left on disk, `409` when its folder is a link or lies outside the workspace |
| `GET` | `/api/meetings/:id/text/:file` | A transcript or notes of the meeting (queued or held), as plain text. A kept recording is read as its transcript. `404` for a file not of this meeting, `410` when deleted or no longer kept, `415` for anything that is not text. The `X-Source-SHA256` header is the hash of the file the text was read from: naming speakers or moving a line sends it back as `transcript_sha256`, so a page never changes a transcript other than the one it shows |
| `GET` | `/api/meetings/:id/audio/:file` | A recording of the meeting (queued or held), to play. Range requests work, so a player can seek. `415` for a file that is not audio, `404` for one not of this meeting, `409` while it is being recorded, `410` when deleted or no longer kept (only its transcript stays after review, unless Keep recordings is on) |
| `GET` | `/api/meetings/:id/files/:file` | A file of a meeting an update holds, as it is (an original transcript, notes, a photo), wherever it is kept now: its folder under `meetings/`, or its update's materials. `?download=1` saves it. `404` for a file not of this meeting, `410` when deleted or no longer kept |
| `POST` | `/api/meetings/:id/transcriptions` | Transcribe a kept recording of a reviewed meeting again. Body: `file` (the recording) and `model` (a downloaded one); language and speakers follow Settings > Transcription. Runs after the queue; the result becomes a new version in `versions`, never the current one by itself. `400` for an unknown model, `404` for a meeting without its own folder or a file that is not one of its recordings, `409` while another waits or runs, or for a model not downloaded or not verified here. With `only: "speakers"` instead of `model` (**Find speakers again**, #481): only speaker detection runs on the recording, and its labels go on the lines of the current version's transcript of it, whose words stay as they are; the new version has `only_speakers: true` and starts with no names. Offered where `sources[].speakers_again` is true (the recording is kept and the transcript shown was made from it on this computer); `sources[].speakers_again_blocked` says why it cannot run yet (`speaker_model`: not downloaded; `too_long`: longer than speaker detection takes). `404`/`410` for a recording or meeting it does not have, then `409` without the speaker model, for a transcript made elsewhere, from another recording or without timed parts, or for a recording that is too long. The request stores the transcription model chosen in Settings, so an older dashboard on the same workspace transcribes again in full instead; the new version is made from the version shown when it was asked, also if another one became current meanwhile. Optional `version`: the version the page shows; `409` when another one is current now. A run that finds no clear voice fails and adds nothing. `transcription` in the detail has `only_speakers` and, for a failed Find speakers again, `reason` (`no_clear_voice`, `speaker_model`, `too_long`, `changed`, `not_this_recording`, `failed`) with a plain `error`; engine diagnostics are never saved. Returns `202` and the meeting |
| `DELETE` | `/api/meetings/:id/transcriptions` | Stop a Transcribe again (or Find speakers again) that waits or runs, or dismiss one that failed. Nothing of it is kept. Optional query `request` (the meeting's `transcription.request`): only that very request; one replaced meanwhile (for example dismissed and asked for again in another window) is left alone with `409` and `details.code: "stale_request"`. An empty or repeated `request` is `400`. Returns `204` |
| `DELETE` | `/api/meetings/:id/voice-recordings` | **Remove now**: removes at once every recording the meeting's folder keeps for a while to remember voices (`audio[]` entries with `until`), and any copy of them left in its update's materials. Its names, text and remembered voices stay. Only a plain file with the recorded bytes is removed; one replaced by hand stays. `409` when the meeting keeps no such recording, `410` when deleted. Returns the meeting |
| `PUT` | `/api/meetings/:id/versions/:version/lines` | Move one line of a Transcribe again version's transcript, or with `recording` (and `version` `v1`) of one recording's original transcript, to another speaker. Body as for a queued recording's lines, plus `recording` for an original. Kept as `moves` next to that transcript's names (`versions[].speakers.moves` and `originals[].moves` in the meeting's detail, whose `labels` then include a new speaker and count clean speech without the moved lines). `400`, `404`, `409` and `410` as for naming. Returns the meeting |
| `PUT` | `/api/meetings/:id/versions/:version/speakers` | Name the speakers of a Transcribe again version (`versions[].speakers` in the meeting's detail: labels, names, open suggestions). Body: `transcript_sha256` (that version's transcript) and `names`, as for a queued recording. The names hold for that version only; the record keeps its own. `409` when the transcript changed or the version's speakers were not told apart. With `recording` (a recording as queued, from `originals[].recording` in the meeting's detail) and `version` `v1`, it names the speakers of that recording's original transcript in the reviewed version instead (#520): `originals[]` lists each with `labels` (with `seconds` of clean speech and `can_remember`), `names`, `audio_kept`, `timings` (where each speaker speaks alone was kept; without it, Remember voice needs Transcribe again) and `shown`. Only labels the transcript has can be named; the confirmed record, its hash, the transcript files and search stay as they were. `400` for an invalid recording name or label, `404` for a recording the meeting does not have, `410` for a deleted meeting, `409` for a version that is not the reviewed one or a transcript that changed. Returns the meeting |
| `PUT` | `/api/meetings/:id/review-speakers` | Name the speakers of one recording of a queued meeting while its update waits for review (`originals[]` entries with `review: { update }`, `folder_expected`, `editable` and `blocked` in the meeting's detail, read from the update's materials). Body: `update` (required, as the detail gave it; `400` without), `recording` (as queued), `transcript_sha256` and `names` as above. Saved in the update's private speakers file; the meeting's folder takes them when the review is done. The record and `update.md` are not changed. `409` when the update is done, the transcript changed (checked against its bytes), the meeting is held by another update or the digest is still moving its meetings in; `410` for a deleted meeting. Returns the meeting |
| `PUT` | `/api/meetings/:id/version` | Body: `{ "version": "v2" }`. Makes that version of the meeting's text the one shown, searched and pinned from now on. The record stays as it was confirmed, and tasks keep what they pinned. Returns the meeting |
| `PUT` | `/api/meetings/:id/keep` | Body: `{ "keep": true }`. System cleanup's Meetings rule skips a kept meeting |
| `DELETE` | `/api/meetings/:id` | Move the meeting's text to the trash; its confirmed record stays in its update. `409` for a meeting still in the queue. Returns `204` |
| `POST` | `/api/meetings/:id/restore` | Put a deleted meeting's text back from the trash. Returns `204` |
| `DELETE` | `/api/meetings/:id/trash` | Delete a meeting's text from the trash for good. Returns `204` |
| `GET` | `/api/voiceprints` | Recognize known voices: `setting`, `enabled` (on, with the speaker model), the consent wording (`consent_text`, `{person}` for the name, and `consent_version`), the voices remembered for this workspace (`prints`: `ref`, `name`, `stakeholder`, `damaged`, `stale_model`, `old_consent`, `ready`, `seconds`, `samples`, `meetings`, `consent`; never the samples) and `moved`, voices of a moved workspace |
| `GET` | `/api/voiceprints/to-learn` | Voices to learn: `enabled` and `items`, one per person (at most 20, newest meeting first) whose voice can be learned from a recording none of their samples came from: no remembered voice yet, or one too short to suggest their name. Each item: `ref`, `name`, `meeting`, `title`, `meeting_date`, `source` and `label` exactly as `POST /api/voiceprints` takes them, `seconds` of clean speech, `audio_file` (to play), `transcript_file` (a queued recording's transcript, else `null`), `others` (other meetings that qualify), `adding` (adds to a remembered voice, no consent asked again), `seconds_needed` (for an addition) and `again` (the voice was remembered with an earlier speaker model and is not used: this recording remembers it again with the current one, keeping the consent given). `remember_again` lists, as `ref` and `name`, the voices of an earlier speaker model that no listed recording can teach again; they are remembered again from the next meeting where the person is named. The dashboard also remembers such voices again by itself from kept recordings where the person was named. Only writable sources whose recording and transcript are still there. Empty while the setting is off. Read only; never reads a recording |
| `POST` | `/api/voiceprints` | Remember the voice of a speaker named with a stakeholder. Body: `source` (see `suggestions/use`), `label`, and `consent: true` plus `consent_ref` (the stakeholder id or `me` shown in the consent dialog) the first time for that person. The person comes from the confirmed name and must still match `consent_ref`; stale or unbound consent returns `409`. `409` when the setting is off, the speaker is not named with a stakeholder, has too little speech of their own, or anything changed meanwhile. Returns `201` and the voice as listed |
| `GET` | `/api/voiceprints/:ref` | One person's voice, for their page: `voice` (as listed, or `null`), `samples` (newest first: `key`, `meeting`, `title` and `meeting_date` or `null` for a meeting no longer here, `kind`, `version`, `label`, `seconds`, `at`; never the voice data), the consent wording and version, and `enabled` |
| `DELETE` | `/api/voiceprints/:ref/samples/:key` | Remove one sample of a person's voice. The last one forgets the voice, consent and all. Returns `{ left }`. `404` for a sample the voice does not have |
| `DELETE` | `/api/voiceprints/:ref` | Forget one person's voice. Returns `204` |
| `POST` | `/api/voiceprints/forget-all` | Forget every voice remembered for this workspace. Returns `{ forgotten }` |
| `POST` | `/api/voiceprints/moved/:key/relink` | Use a moved workspace's voices here: only when its folder is gone and this workspace remembers none. A damaged print returns `409` without copying or deleting any prints. Moves and moved-voice deletion are serialized. Returns `204` |
| `DELETE` | `/api/voiceprints/moved/:key` | Forget a moved workspace's voices. Returns `204` |
| `GET` | `/api/transcription` | The offline transcription models on offer (pluses, minuses, size, memory), which are downloaded, download progress, the optional `speakers` model (with `outdated`: an earlier version of it is on this computer and the current one is not downloaded yet, so speakers are not told apart until it is), the settings (`model`, `language`), the models folder, and a hint when this computer has little memory for the chosen model |
| `PUT` | `/api/transcription/settings` | Body: `model` (a catalog id), `language` (`auto`, or a language of the chosen model, for example `ko`; moving to a model without it goes back to `auto`) and/or `keep_recordings` (keep a recording after its complete transcript went into a digest; default `false`) and/or `live_model` (a catalog model for a live transcript while recording, or `null` for none, the default) and/or `speakers` (tell speakers apart once the speaker model is downloaded; default `true`) and/or `recognize_voices` (suggest names from voices remembered with consent; default `false`, see `/api/voiceprints`) and/or `keep_recordings_for_voices` (with `recognize_voices` on, keep each recording that would leave with the queue for that many days, so voices can still be remembered after review: an integer from `0`, no, to `60`; `null`, the default, until the user is asked; see [voiceprints.md](voiceprints.md)). Turning either off sets the read-only `voice_recordings_revoked_at`: every recording kept for voices so far becomes unusable at once and its file is removed; a value sent is ignored. A live transcript is the recording's transcript at Stop only when it covered all of it and `live_model` is the chosen `model`; otherwise the recording is transcribed after the meeting. The response's `live_model_source` says who chose the live model: `unset` (a new install), `user` (any `live_model` sent, `null` included, and settings saved before this field) or `automatic`; read-only, a value sent is ignored. Saves are serialized across dashboards (`settings.lock` in the models folder) |
| `POST` | `/api/transcription/models/:id/download` | Start downloading a model, with the voice-activity model when missing; while another model downloads in this dashboard it waits its turn (`download.status` `queued`). Returns `202`; progress arrives as `transcription` events on `/api/events` and in `GET /api/transcription`. `409` while another dashboard downloads |
| `POST` | `/api/transcription/models/:id/cancel` | Stop the download, or take the model out of the queue; what was downloaded is kept and the next download continues from there |
| `GET` | `/api/transcription/engine` | Whether the transcription engine loads on this computer, and its version (no model needed): `{ available, version, error }` |
| `POST` | `/api/transcription/models/:id/check` | Load a downloaded model in the transcription worker: `{ ok, load_ms, message }`. `409` when it is not downloaded |
| `POST` | `/api/transcription/models/:id/speed-test` | Measures how fast a downloaded model transcribes on this computer: about a minute of sample speech (two short recordings from the SenseVoice model's repository, downloaded once from a pinned address and checked by SHA-256). Returns `realtime_x` (seconds of speech per second of work, without loading the model), `load_ms`, `measured_at`. Kept per model in the models folder; `GET /api/transcription` shows it as each model's `speed`, only on the computer that measured it. `409` before the model is downloaded or while a transcription runs |
| `POST` | `/api/transcription/dictation` | Dictation into a text field: the body is a WAV clip (`Content-Type: audio/wav`, 16 kHz 16-bit mono from the dashboard, at most 5 minutes), transcribed offline with `?model=` (a downloaded catalog model; without it, the model chosen in Settings; a GPU model not verified here runs as its CPU counterpart) in the language set in Settings. Returns `{ text, model, seconds }`; the clip is temporarily written to a private file and removed when the request finishes (a process crash can leave that temporary file behind). `400` for a body that is not WAV or an unknown model, `413` for a longer clip, `409` for a model not downloaded or while another transcription runs or an update restart has started |
| `DELETE` | `/api/transcription/models/:id` | Remove a model's files. `409` while it downloads |
| `PUT` | `/api/context-updates/:id/keep-materials` | Keep the material after the update is done, or release it. Body: `{ "keep": true }` |
| `PUT` | `/api/context-updates/:id/decisions` | Save review decisions on proposals: `accepted`, `rejected` or `null`, with an optional `reviewer_note` |
| `POST` | `/api/meetings/:id/corrections` | Start a correction of a meeting's reviewed record: a context update with `kind: meeting-correction` (`origin: meetings`), its `correction` (the meeting, its original record, the version it corrects and one `slot` per action item; written by the dashboard only) and two materials, `correction-target.md` (the record to correct) and `meeting-sources.md` (the meeting's files with their SHA-256). Returns `201` with the update. `409` unless the meeting's current record is final and confirmed, its versions hold (no conflict or broken chain) and no correction of it is open. The analysis writes one record with `amends`, the slots and `corrections` (`field`, `before`, `after`, `reason`, `sure`) and no proposals; approving it under a lock makes it the meeting's current version, or `409` with the first of `blocked`; approving again once it is done only finishes it. Deleting an update takes the same lock. A correction is never applied |
| `POST` | `/api/context-updates/:id/meeting-records/:recordId/suggestions/:index` | A correction in review: use a suggestion (a change marked not sure, by its place in `corrections`), or take it back. Body: `{ "use": true \| false, "revision": "<the record's revision>" }`. The one value it names is replaced in the record (a person's stakeholder link goes with the old name; taking it back puts the version corrected's value back, with its link), and the change says `taken: true`. The record is then confirmed again. Refused (`409`) when the record changed since it was loaded, a run is going, another choice for the same value is used, the value does not stand exactly once, or a date is not a date. `correction_review.suggestions` says for each whether it is used or why it cannot be. Approving checks each field with a suggestion is the version corrected plus exactly the suggestions used |
| `POST` | `/api/context-updates/:id/meeting-records/:recordId/transcript-suggestions/:index` | A correction in review: use a transcript suggestion (a word change marked not sure, by its place in `transcript_changes`), or take it back. Body: `{ "use": true \| false, "revision": "<the record's revision>" }`. Only the change says `taken: true`; the meeting's text changes when the correction is approved. The record is then confirmed again. Refused (`409`) when the record changed since it was loaded, a run is going, the correction is being finished, or the change does not stand on the pinned text together with the changes that count (its old text not exactly once in its turn, or touching the same text as another). `correction_review.transcript` shows each change on its turn and why it cannot be used |
| `PUT` | `/api/context-updates/:id/meeting-records` | From `in_review`: confirm or reject meeting records, apart from the proposals. Body: `{ "records": { "M-01": { "confirmation": "confirmed", "revision": "<the record's revision>" } } }`, each `confirmed`, `rejected` or `null`. Returns `409` when the record changed since it was loaded, and `400` for a record with `problems` (it can only be rejected) or a duplicate id. A record's `unsure` lists what the analysis is not sure of (`field`, `value`, `reason`, `suggestion`); it is part of what a confirmation covers when present |
| `POST` | `/api/context-updates/:id/meeting-records/:recordId/tasks` | From `done`: create a task from an action item of a confirmed record and link the item to it, in one step. Body: `{ "item": 0, "revision": "<the record's revision>", "task": { ...the fields of POST /api/tasks } }` (`item` counts the items the record shows, from 0). Returns `201` with `{ task, update, created: true }`, or `200` with the task the item already has. A new task records `meeting_action` (the original item it stands for) and `meeting_action_source` (the version of the record it was made from and the original item's place); both are the server's, kept as they were by every task update. A new task also pins the meetings its Objective mentions, as `POST /api/tasks` does (`meeting_sources_error` when that failed); the task an item already has is left as it is. `409` when the record is not confirmed or changed since it was loaded |
| `GET` | `/api/context-updates/:id/run` | The current or last run started from the dashboard (`command`: `analyze` or `apply`), or `null`. `status` is `queued` while an analysis waits in line (with `position`, 1 for next); a queued analysis taken out of the line, or one that could not start when its turn came (the update changed or is gone, or another workspace is open), is `cancelled` with `not_started: true` and the reason in `message`. Waiting runs are kept in memory only and are gone after a restart. While a run this dashboard started is going, also `steps` (the last 50, each `{ kind, path, folder?, outside?, name? }`: `kind` is `read`, `search`, `list`, `write`, `edit`, `command`, `skill` or `other`; `path` workspace-relative, only for a file or folder that exists in the workspace once symlinks are followed, otherwise `null`; `folder` the existing folder a new file goes in; `outside` for a path outside the workspace, which is never given) and `step_count`. Steps never hold contents, search terms or commands, and are not saved. A run that ended `failed` or `cancelled` also has `reason` (`{ code, proposals? }`, `code` one of `stopped`, `stopped_half`, `shutdown`, `timeout`, `api_key`, `not_trusted`, `outcomes_missing` (with `proposals`: the accepted changes not recorded as applied), `error_at_end`, `sign_in`, `max_turns`, `plan_limit`, `did_not_finish`; absent on older records) and `said`: Claude Code's own error text, quoted as it was, when there was one |
| `GET` | `/api/context-updates/:id/run-notice?workspace=…&started_at=…` | What the notice of a finished run says: `{ notice: { outcome, title, proposals } }` (`outcome`: `review`, `applied`, `analyze-failed` or `apply-failed`; `title` cleaned for a system notice; `proposals` `null` when the update could not be read), or `{ notice: null }` unless the workspace open now is the one given and that very run (same start) ended. Read in one request, so the workspace, the run and the update belong together |
| `POST` | `/api/context-updates/:id/run` | Body `{ "command": "analyze" }` from `ready`, or `{ "command": "apply" }` from `approved`: run `/gtd-context-analyze <id>` or `/gtd-context-apply <id>` with the installed AI tool, without a window. An apply runs with an approval step that allows writes only to the accepted files and the update's own folder. Returns `202` with the run. While another run is going, an analysis is queued instead (`202`, `status: "queued"`, `position`) and starts by itself when the runs before it end; asking again keeps its place. An apply is refused then (`409`). `409` also when the update is not in the right status, nothing accepted writes a file, or the tool is not installed or signed in; `400` for another command |
| `POST` | `/api/context-updates/:id/run/cancel` | Stop the run of this update, with everything it started, or take a queued analysis out of the line (it never started; nothing else changes). While a run is going the update cannot be edited, reopened, closed, approved or deleted (`409`) |
| `GET` | `/api/runner` | The AI tool that runs commands for the dashboard, checked for the current workspace: `installed`, `logged_in`, `trusted` (whether Claude Code trusts the workspace folder; `null` when it could not be verified), `account` (`{ email, organization, plan }` of the Claude account runs use, as `claude auth status` reports it; `null` when not signed in) and `problems` (`not_installed`, `not_logged_in`, `not_subscription`, `auth_unknown`, `workspace_auth`, `not_trusted`, `account_folder`), each with a plain message; when not installed, `install_url` (the maker's install page); `workspace`, the workspace the check was made for (a fix the page offers is bound to it). Checked with the Claude Code account chosen in Settings (`PUT /api/assistant-accounts/claude-code/choice`), else the dashboard's own environment. Also `config_folder` (the folder checked, `null` for the default), `account_fingerprint` (a hash of who is signed in and the folder, what a hands-off confirmation keeps) and `launch_key` (which account this check approved; a run is started only while it is still that account) |
| `GET` | `/api/runner/terminal-command?assistant=claude-code` | The command that starts the assistant (`claude-code`, the default; `codex`; `copilot`) in the open workspace's folder with the account the dashboard uses, to copy and run by hand (#522): `{ assistant, command }`. It is written from the same plan as the window `open-terminal` opens: the program by its full path, the account folder variable set (or unset for the default), the variables the dashboard does not pass on cleared, and it stops when the folder cannot be entered. macOS and Linux: `printf '%s' '<base64>' \| base64 --decode \| /bin/sh`, the `/bin/sh` script as base64, so it works the same pasted into sh, bash, zsh or fish and leaves the user's own shell as it was (the script starts the assistant with one compound line, `if true 2>/dev/null </dev/tty; then exec '<program>' </dev/tty; else exec '<program>'; fi`, so the assistant, never a hidden shell, reads what the user types); the window's file runs this very line after its shebang, a comment and two setup commands (its start mark, and deleting itself). Windows: `powershell -NoProfile -EncodedCommand <base64>`, the window's PowerShell script in a PowerShell of its own, so the session it is pasted into keeps its folder, settings and sign-in (`$ErrorActionPreference = 'Stop'; Set-Location -LiteralPath …`). An empty account folder variable is the default and is cleared; an empty sign-in variable counts as not set. Each path is one single-quoted literal; no variable's value is ever included. `400` for another assistant; `409` as below. Send `X-GTD-Workspace` to bind it to the workspace the problem was found in |
| `POST` | `/api/runner/open-terminal` | Opens the system's terminal in the open workspace's folder with the assistant started under the dashboard's account (#522), so the user answers the tool's own questions there, such as "trust this folder"; the app never answers them or writes the tool's settings. Body `{ "assistant"? }` as above; nothing in the request names a folder, a path or a program: the folder is the server's open workspace, the program the one the dashboard itself starts. With `X-GTD-Workspace` (the page sends the workspace the problem was found in), a click after another workspace was opened is refused (`409`, `other_workspace`). The terminal gets the account folder variable the dashboard uses and loses the variables the dashboard does not pass on (sign-in overrides, billing settings, and for Copilot the provider settings the chat strips, shared with the chat: `copilotStripped`); values are never written anywhere. When the dashboard's own sign-in comes from such a variable in its environment (for example `CLAUDE_CODE_OAUTH_TOKEN` with the default account), a terminal could not use it: both routes refuse (`409`) with a plain sentence: choose an account in Settings (for Copilot, which offers no choice: start the dashboard without that setting, or open Copilot yourself). An empty value counts as not set. macOS: a script in a private temporary folder (mode `700`) opened with `/usr/bin/open -a Terminal`, no Automation permission needed; it removes itself when it starts, and its folder goes after 10 minutes. Windows: `%SystemRoot%\System32\cmd.exe /c start "" %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoExit -NoProfile -EncodedCommand <base64>`, started in `System32` (never the workspace; `%SystemRoot%` must be a plain absolute path, else `C:\Windows`). Linux: the first of `x-terminal-emulator`, `gnome-terminal`, `konsole`, `xfce4-terminal`, `xterm` whose window shows the script started (it leaves a mark in its private folder within 5 seconds); one that ends with an error or shows nothing is passed over. Returns `{ opened: true, assistant, command }`, or `{ opened: false, assistant, reason: "no_terminal" \| "failed", command }` when nothing opened (the page then shows `command` with Copy). `400` for another assistant, `409` when it is not installed, the chosen account cannot be used, the sign-in comes from the dashboard's environment or the workspace folder is gone, `429` within 3 seconds of the last window opened |
| `GET` | `/api/assistant-accounts` | Settings → Assistant accounts (#505): which sign-in each assistant uses when the dashboard starts it (the chat, and the background runner). `assistants`: one entry per assistant (`claude-code`, `codex`, `copilot`) with `label`, `installed`, `choosable` (whether another account can be chosen), `methods` (sign-in methods the app can start, the default first: `claudeai`, `sso`, `console` for Claude Code; `browser` for Codex; none for Copilot), `sso` (`option`: a method of its own; `on_page`: chosen on the sign-in page; `null`), `can_sign_out`, `chosen` (the chosen folder, `null` for the default) and `accounts`. Each account has `folder` (`null` for the default: the dashboard's own environment), `path_label`, `name` (what the user called it, the default included; `null` when unnamed: the page then names it "Default" or after its folder, `~/.claude-team` → "Team"), `kind` (`default`, `found`: a folder named like `~/.claude-*` or `~/.codex-*` in the home folder that holds that assistant's config, links never followed; `added`), `chosen`, `problem` (why it cannot be used now, else `null`), `signed_in`, `plan_ok` (`false` for an API key or another provider), `account` (`{ email, organization, plan }`), `last_account` (only when the tool's status says explicitly that no one is signed in: `{ email, organization }` of who last used it when the tool kept that, else `null`; a normal `claude auth logout` clears it, an expired sign-in usually leaves it; Claude Code only, read from `oauthAccount.emailAddress` and `organizationName` in that folder's `.claude.json` (`~/.claude.json` for the default), a regular file of at most 4 MB opened without following links or blocking, in a folder with no link anywhere on its path; nothing else in it is returned, and the credentials file and keychain are never read. Codex keeps no such field after `codex logout`), `last_method` and `terminal_command`. The page shows setups signed in to the same account (same email, organization, plan and kind of sign-in) as one row; this is display only, every setup stays its own entry and choice. Claude Code is checked with `claude auth status --json` and Codex with its own `account/read`, each with that folder as `CLAUDE_CONFIG_DIR` / `CODEX_HOME`; no model is called, and checks of one folder are shared for 5 seconds. Copilot shows the chat's own check of the default account only. `sign_in`: the sign-in going now or the last one, as below |
| `PUT` | `/api/assistant-accounts/:assistant/choice` | Choose the account the assistant uses from its next start: `{ "folder": "<path>" }`, or `null` for the default. Saved per computer in `~/.gtd/config.json` (`assistant_accounts`), never in a workspace; `null` removes it, and the assistant then inherits the environment exactly as before. The folder must be one of the listed ones and a real directory (not a link, no link on its path, not the home folder or the assistant's default folder), inside the home folder unless it was added; otherwise `400` (`404` for an unknown assistant; `400` for Copilot, which offers no choice). Claude Code: every runner process, its sign-in and trust checks, and the chat. Codex: the chat's checks and sessions. A run or chat going keeps the account it started with. When the chosen folder can no longer be used, `GET /api/runner` reports `account_folder`, the chat reports the same message, and nothing starts (nothing falls back to another account). Returns the list |
| `PUT` | `/api/assistant-accounts/:assistant/name` | Name a listed setup: `{ "folder": "<path>", "name": "Personal" }` (`folder` `null` for the default; `name` up to 40 characters, no control characters; empty or `null` takes the name away). Saved with the choice in `~/.gtd/config.json` (`assistant_accounts.<id>.names`, by folder; `""` for the default). Only the name changes: the chosen folder, checks, launch keys and the hands-off confirmation are left as they are. `400` for an invalid name, a folder not in the list, or Copilot. Returns the list |
| `POST` | `/api/assistant-accounts/:assistant/accounts` | "Use another account": make an empty folder for a new sign-in under the home folder (mode `700`), named after the optional `name` (up to 40 characters; `~/.claude-work` for "Work", `-2`, `-3` … when taken, `account` without a name), and add it to the list. The user never gives a path. Returns `201` with `folder` and `view` (the list) |
| `POST` | `/api/assistant-accounts/:assistant/folders` | Add an existing config folder by its full path (`{ "path" }`), also outside the home folder; checked as above. Nothing in it is read or changed. Returns `201` with the list |
| `DELETE` | `/api/assistant-accounts/:assistant/folders?path=…` | Take an added account off the list; its folder stays. `409` while it is the chosen one, `404` when it was not added |
| `POST` | `/api/assistant-accounts/:assistant/sign-in` | Start the tool's own sign-in for a listed `folder` (`null`: the default) with `method` (default: the assistant's first): Claude Code `claude auth login --claudeai`, `--sso` or `--console`; Codex `codex login`, with that folder as `CLAUDE_CONFIG_DIR` / `CODEX_HOME`. Neither needs a terminal: the tool opens the browser and waits for it to come back on this computer; its input is closed. One at a time (`409`); ended after 10 minutes. On success the method is remembered for that account (only its name). Returns `202` with `sign_in`: `assistant`, `folder`, `method`, `status` (`running`, `succeeded`, `failed`, `cancelled`), `url` (the sign-in link the tool printed, only an https page of the tool's maker; else `null`), `message` (a fixed plain sentence; what the tool printed is never returned or kept), `started_at`, `ended_at`. Only one sign-in or sign-out goes at a time on this computer: it is reserved before anything else is done and held until the tool's process exits, and a lock file in the app's config folder (`~/.gtd/assistant-sign-in-<assistant>.lock`, recovered under `<lock>.recover` only when its process is gone; a recovery lock is likewise removed only when its own process is gone, never by age) keeps a second dashboard out (`409`). For a named folder, variables that sign in on their own (Claude: `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`; Codex: `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`) are removed from every process started for it: checks, sign-in, sign-out, runs and chats; the default keeps the dashboard's environment. The link shown is only the tool's own authorization page (Claude: `https://claude.ai/oauth/authorize`, `https://claude.com/cai/oauth/authorize`, `https://console.anthropic.com/oauth/authorize`; Codex: `https://auth.openai.com/oauth/authorize`). The app never sees, types or stores credentials. `400` for Copilot |
| `GET` | `/api/assistant-accounts/sign-in` | The sign-in going now or the last one (`{ "sign_in": … }`, `null` when none since the dashboard started) |
| `DELETE` | `/api/assistant-accounts/sign-in` | Cancel the sign-in going now |
| `POST` | `/api/assistant-accounts/:assistant/sign-out` | The tool's own sign-out (`claude auth logout`, `codex logout`) for a listed `folder` (`null`: the default). Needs `"confirm": true` (`400` otherwise); `409` while a sign-in or sign-out is going, or while a run or chat of this dashboard uses that account (even after another one was chosen); `502` when signing out did not work; `400` for Copilot. Returns the list |
| `POST` | `/api/context-updates/:id/follow-up` | From a finished correction that is still the meeting's current version and changed something: an ordinary update (`kind: correction-follow-up`, `follows`: the correction) whose material `corrections.md` lists what changed, as the dashboard compares the two versions, with the analysis's reasons as unverified notes. The analysis looks for notes in the context that still use the old values and proposes fixes as usual; it writes no meeting records. Approve and apply as usual; with nothing found, close it. Approving, and an analysis or apply the dashboard starts, are refused while the correction is no longer the meeting's current version or gone (the apply instructions check the same before writing) (`follow_up_problem` in the detail says why). One open per meeting (`409` names it). Returns `201` |
| `POST` | `/api/context-updates/:id/approve` | From `in_review`: approve the accepted proposals so an agent can apply them. Needs at least one accepted proposal or one confirmed meeting record. Records not confirmed are rejected. With no file to write (only removals or meeting records), the update is `done` at once. Returns `409` when a record changed after it was confirmed. A correction whose record has `transcript_changes` that count (sure, or suggestions used) also writes a new version of the meeting's text from the version it pinned: first `finishing` is kept on the update, then the version is written with a receipt, then the update is `done` with `transcript_version: { from, to, changes }`. Stopped in between, approving again finishes exactly that; until then every other change to the correction is refused (`409`), apart from closing, reopening or deleting it while it has written no version |
| `POST` | `/api/context-updates/:id/back-to-review` | From `approved`: back to `in_review`, before the apply has started |
| `POST` | `/api/context-updates/:id/reopen` | From `analyzing`, `in_review` or `approved`: back to `ready` to add material. The proposals and meeting records, also confirmed ones, are discarded |
| `POST` | `/api/context-updates/:id/close` | From `in_review` or `approved`: finish without changing any context note. Confirmed meeting records stay; `409` when one changed after it was confirmed |

A state change from the wrong status returns `409`, for example
`Cannot close while the update is "ready"`.

```text
GET /api/context-updates
→ 200 [{"id":"CU-2026-0001","title":"Weekly logistics sync","status":"in_review","source_date":"2026-10-27",
        "materials":[{"name":"pasted-text.md","size":263,"type":"md"}],"keep_materials":false,
        "proposals":[{"id":"P-01","action":"update", …}], …}]

POST /api/context-updates
{"title":"Logistics sync","source_date":"2026-10-28","text":"Carrier B contract signed."}
→ 201 {"id":"CU-2026-0002","title":"Logistics sync","status":"ready","source_date":"2026-10-28",
       "materials":[{"name":"pasted-text.md","size":26,"type":"md"}],"proposals":[], …}

GET /api/context-updates/CU-2026-0001
→ 200 {"id":"CU-2026-0001","status":"in_review","proposals":[{"id":"P-01","action":"update", …}], …}

PATCH /api/context-updates/CU-2026-0002
{"notes":"Sofia ran the meeting."}
→ 200 {"id":"CU-2026-0002","notes":"Sofia ran the meeting.", …}

DELETE /api/context-updates/CU-2026-0002
→ 204 (no body)

POST /api/context-updates/CU-2026-0002/materials   (multipart: file=@sync-notes.md)
→ 201 {"name":"sync-notes.md","size":812,"type":"md"}

GET /api/context-updates/CU-2026-0002/materials/sync-notes.md
→ 200 text/markdown

DELETE /api/context-updates/CU-2026-0002/materials/sync-notes.md
→ 204 (no body)

PUT /api/context-updates/CU-2026-0001/keep-materials
{"keep":true}
→ 200 {"id":"CU-2026-0001","keep_materials":true, …}

PUT /api/context-updates/CU-2026-0001/decisions
{"decisions":{"P-01":{"decision":"accepted","reviewer_note":"Correct, the contract is signed."}}}
→ 200 {"id":"CU-2026-0001","proposals":[{"id":"P-01","decision":"accepted", …}], …}

PUT /api/context-updates/CU-2026-0001/meeting-records
{"records":{"M-01":{"confirmation":"confirmed","revision":"3f9c1a7b2e4d6f80"}}}
→ 200 {"id":"CU-2026-0001","meeting_records":[{"id":"M-01","confirmation":"confirmed", …}], …}

POST /api/context-updates/CU-2026-0001/approve
→ 200 {"id":"CU-2026-0001","status":"approved", …}

POST /api/context-updates/CU-2026-0001/back-to-review
→ 200 {"id":"CU-2026-0001","status":"in_review", …}

POST /api/context-updates/CU-2026-0001/reopen
→ 200 {"id":"CU-2026-0001","status":"ready","proposals":[], …}

POST /api/context-updates/CU-2026-0001/close
→ 200 {"id":"CU-2026-0001","status":"done", …}
```

---

## Output templates

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/outputs/templates` | List output templates |
| `POST` | `/api/outputs/templates` | Create a template. Returns `201` |
| `GET` | `/api/outputs/templates/:id` | Get one template |
| `PUT` | `/api/outputs/templates/:id` | Update a template's fields |
| `DELETE` | `/api/outputs/templates/:id` | Delete a template. Returns `204` |
| `GET` | `/api/outputs/templates/:id/files` | List the template's files (examples, masters) |
| `GET` | `/api/outputs/templates/:id/folder` | The template's folder, for **Open folder**: `{ folder }`, relative to the workspace with `/` (`outputs/templates/<slug>`). Read only. `404` for no such template, `400` for a folder that is a link |
| `POST` | `/api/outputs/templates/:id/files` | Upload a file (multipart, field `file`). Returns `201` |
| `GET` | `/api/outputs/templates/:id/archive` | Download the template folder as a ZIP |
| `GET` | `/api/outputs/templates/:id/files/<path>` | Open a template file. Add `?download=1` to save it. The path may include subfolders |
| `DELETE` | `/api/outputs/templates/:id/files/:filename` | Delete one file. Returns `204` |

```text
GET /api/outputs/templates
→ 200 [{"id":"OUT-executive-deck","name":"Executive deck","format":"pptx",
        "description":"A slide deck for an executive or board audience",
        "required_sections":["Title","Executive summary","Situation","Options","Recommendation","Next steps"], …}, …]

POST /api/outputs/templates
{"name":"Weekly ops summary","format":"md","required_sections":["Headline","Numbers","Risks","Asks"]}
→ 201 {"id":"OUT-weekly-ops-summary","name":"Weekly ops summary","format":"md", …}

GET /api/outputs/templates/OUT-executive-deck
→ 200 {"id":"OUT-executive-deck","name":"Executive deck","style_guide":"- One idea per slide. …", …}

PUT /api/outputs/templates/OUT-weekly-ops-summary
{"description":"Friday summary for the CEO"}
→ 200 {"id":"OUT-weekly-ops-summary","description":"Friday summary for the CEO", …}

DELETE /api/outputs/templates/OUT-weekly-ops-summary
→ 204 (no body)

GET /api/outputs/templates/OUT-executive-deck/files
→ 200 [{"name":"master.pptx","size":182044,"modified":"2026-10-28T09:00:00.000Z","type":"pptx"}]

POST /api/outputs/templates/OUT-executive-deck/files   (multipart: file=@master.pptx)
→ 201 {"name":"master.pptx","size":182044,"modified":"2026-10-28T09:00:00.000Z","type":"pptx"}

GET /api/outputs/templates/OUT-executive-deck/archive
→ 200 application/zip (executive-deck.zip)

GET /api/outputs/templates/OUT-executive-deck/files/master.pptx?download=1
→ 200 application/vnd.openxmlformats-officedocument.presentationml.presentation

DELETE /api/outputs/templates/OUT-executive-deck/files/master.pptx
→ 204 (no body)
```

---

## Agents and skills

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/agents` | List the agents defined in the workspace and globally |
| `GET` | `/api/agents/:name` | Get one agent |
| `GET` | `/api/skills` | List installed skills |
| `GET` | `/api/skills/marketplace` | List skills available to install. Returns `502` if the marketplace cannot be reached |
| `POST` | `/api/skills/install` | Install a skill from the marketplace. Body: `{ "slug": "…" }` |
| `GET` | `/api/skills/:name` | Get one skill |
| `DELETE` | `/api/skills/:name` | Delete an installed skill |

The marketplace, install and delete routes return `{ "error": "…" }` on failure.

```text
GET /api/agents
→ 200 [{"name":"context-researcher","description":"Updates and enriches context notes …",
        "scope":"workspace","tools":["Read","Write","WebSearch"],"validation_state":"valid", …}, …]

GET /api/agents/context-researcher
→ 200 {"name":"context-researcher","scope":"workspace","raw_content":"---\nname: context-researcher\n…", …}

GET /api/skills
→ 200 [{"name":"decision-brief","scope":"workspace","version":"1.0",
        "description":"Framework for writing one-page executive decision briefs. …","file_count":1, …}, …]

GET /api/skills/marketplace
→ 200 [{"slug":"meeting-notes","name":"meeting-notes","description":"…"}, …]

POST /api/skills/install
{"slug":"meeting-notes"}
→ 200 {"ok":true}

GET /api/skills/decision-brief
→ 200 {"name":"decision-brief","version":"1.0","raw_content":"---\nname: decision-brief\n…", …}

DELETE /api/skills/meeting-notes
→ 200 {"ok":true}
```

---

## Profile

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/profile` | Get the executive profile |
| `PUT` | `/api/profile` | Update profile fields |

```text
GET /api/profile
→ 200 {"name":"Alex Morgan","role":"Chief Operating Officer","organization":"Northwind Labs",
       "communication_style":"Direct. Lead with the ask, then the numbers. One page whenever possible.", …}

PUT /api/profile
{"principles":"Customers first. Bad news early. Small experiments before big bets."}
→ 200 {"name":"Alex Morgan","principles":"Customers first. Bad news early. Small experiments before big bets.", …}
```

---

## Situation, insights and agent activity

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/situation` | The Situation screen: counts, what needs attention, current focus, upcoming work, recent activity |
| `GET` | `/api/insights` | Insights for a window: `days=7`, `30` (default), `90` or `all` |
| `GET` | `/api/insights/calendar` | Activity per day for the same windows. Returns `400` for any other `days` value |
| `GET` | `/api/insights/calendar/day/:date` | Details for one day (`YYYY-MM-DD`). Returns `400` for an invalid date |
| `GET` | `/api/agent-activity` | Pile sizes and work in progress, used by the Agent Floor |

The insights routes return `{ "error": "…" }` on failure.

```text
GET /api/situation
→ 200 {"overdue_count":0,"due_soon_count":4,"blocked_count":1,"in_progress_count":1,
       "attention_queue":[{"id":"TASK-2026-0004","title":"Churn deep dive: enterprise accounts",
       "reason":"blocked","due_date":"2026-11-03","priority":"high", …}],
       "current_focus":[…],"upcoming_commitments":[…],"recent_activity":[…],"workflow_snapshot":{…}}

GET /api/insights?days=30
→ 200 {"window_days":30,"summary":{"completed":6,"open":8,"overdue":0,"median_turnaround_hours":30,
       "first_pass_rate":1, …},"attention":[…],"by_stakeholder":[…],"by_output":[…],"weekly":[…], …}

GET /api/insights/calendar?days=7
→ 200 {"from":"2026-10-22","to":"2026-10-28","today":"2026-10-28","window_days":7,
       "days":[{"date":"2026-10-22","created":1,"completed":0,"activity":1,
       "top_tasks":[{"id":"TASK-2026-0002","title":"Decision brief: second freight carrier"}], …}, …]}

GET /api/insights/calendar/day/2026-10-22
→ 200 {"date":"2026-10-22","totals":{"created":1,"completed":0,"runs":0,"due":0,"overdue":0,"activity":1},
       "tasks":[{"id":"TASK-2026-0002","title":"Decision brief: second freight carrier","events":["created"], …}],
       "stakeholders":[{"ref":"STK-0004","name":"Daniel Okafor","count":1}, …], …}

GET /api/agent-activity
→ 200 {"counts":{"backlog":4,"active":2,"review":1,"done":7},
       "tasks":[{"id":"TASK-2026-0001","pile":"active","status":"in_progress", …}, …], …}
```

---

## Search and mentions

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/search` | Full-text search. `q` is required; `types` limits the result types (comma-separated, for example `task,context`) |
| `GET` | `/api/mentions` | Suggestions for the `@` picker in a task's objective. `q` and `limit` (1 to 50, default 8). Type `meeting` lists meetings in the queue and meetings an update holds whose id is final, linked as `/meetings/<id>` |
| `GET` | `/api/mentions/resolve` | Where one mentioned item opens, and whether it still exists. `href` is the link (or id) to check, as a mention writes it: its URL syntax is decoded once into the literal path. Answers exactly as one reference of the batch below: `exists`, `route`, `label`, `type`. A meeting whose review is still open counts as missing until its update is done, and so does a file of a task that is gone (even while the task exists) |
| `POST` | `/api/mentions/resolve` | Where references open in the app, many at once (`{ "refs": [...] }`, at most 50). A reference is a workspace path (`/tasks/<active|archive>/<TASK-id>/…`, `/context/…`, `/stakeholders/…`, `/outputs/…`, `/meetings/<id>`, `/context-updates/<CU-id>` or its `update.md`, `/routines/<RT-id>.md`, with or without the leading slash) or a bare id (`TASK-…`, `STK-…`, `GRP-…`, `ORG-…`, `CTX-…`, `CU-…`, `MQ-…`, `RT-…`). References are literal workspace paths, never decoded (a folder may be named `phase%2Done`). Answers `targets`, one per reference: `exists`, `route` (an in-app address: a task's page, or its Files tab for an attachment; a stakeholder or group page; `/context?note=<id>` for a note; an update's or meeting's page; `/outputs`; `/routines`), `label` and `type` when known (an item that is missing answers only `exists: false, route: null`). Read-only: nothing is created or changed, and only exact entries are read (a path with `..`, outside those folders, or with a link anywhere in it, even one that stays in the workspace, is `exists: false`). A meeting's files and an update's materials are never looked up |

```text
GET /api/search?q=carrier
→ 200 {"query":"carrier","count":2,"results":[
        {"id":"CTX-single-freight-carrier-dependency","type":"context","title":"Single freight carrier dependency", …},
        {"id":"TASK-2026-0002","type":"task","title":"Decision brief: second freight carrier","status":"in_review", …}]}

GET /api/mentions?q=pri&limit=2
→ 200 [{"type":"stakeholder","id":"STK-0001","label":"Priya Natarajan",
        "detail":"Chief Executive Officer · Northwind Labs","href":"/stakeholders/people/stk-0001.md"},
       {"type":"task","id":"TASK-2026-0004","label":"Churn deep dive: enterprise accounts",
        "detail":"blocked","href":"/tasks/active/TASK-2026-0004/task.md"}]

GET /api/mentions/resolve?href=/stakeholders/people/stk-0001.md
→ 200 {"exists":true,"route":"/stakeholders/STK-0001","label":"Priya Natarajan","type":"stakeholder"}

POST /api/mentions/resolve  {"refs":["TASK-2026-0004","context/risks/single-carrier/note.md"]}
→ 200 {"targets":{
        "TASK-2026-0004":{"exists":true,"route":"/board/task/TASK-2026-0004","label":"Churn deep dive: enterprise accounts","type":"task"},
        "context/risks/single-carrier/note.md":{"exists":true,"route":"/context?note=CTX-single-freight-carrier-dependency","label":"Single freight carrier dependency","type":"context"}}}
```

---

## Kaizen

A note an agent writes in `kaizen/` with `status: proposed` (after a task needed rework) is opened by the
dashboard as a context update with `origin: kaizen` and `kind: kaizen`, right away or at the next start. The update
carries the root cause in its `kaizen` field (`note`, `task_ref`, `symptom`, `root_cause`, `area`) and is reviewed
and applied like any other update; its proposals may also change `CLAUDE.md`, `AGENTS.md`,
`.github/copilot-instructions.md` and `outputs/templates/<slug>/output.md`. The note is marked `status: moved` with
`context_update` and `moved_at`. There is no separate Kaizen endpoint: use the context update endpoints. Notes
applied or rejected before this change stay in `kaizen/` as history; Insights counts them, and System cleanup can
remove them by age.

---

## Routines

Routines create tasks on a schedule. The built-in System cleanup job lives under the same
prefix.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/routines` | List routines with their next run |
| `GET` | `/api/routines/history` | Recent runs. `limit` from 1 to 300 (default 50) |
| `POST` | `/api/routines/preview` | Describe a schedule and list its next runs. Nothing is saved |
| `POST` | `/api/routines/run-due` | Create the tasks that are due now (what the timer does) |
| `GET` | `/api/routines/system-cleanup` | The System cleanup job: settings, schedule and last run |
| `PUT` | `/api/routines/system-cleanup` | Update System cleanup settings. `memory_review.accepted_tasks` (default `false`): the memory review also gathers the tasks accepted since it was turned on into `materials/accepted-tasks.md`, with copies of their task, deliverables and latest execution log (30 tasks, 5 MB per file and 25 MB per review at most; the rest is listed with its SHA-256). Confidential and restricted tasks are only counted. What was gathered is recorded in `.situation-board/routines/system-cleanup-accepted.json`, and the task cleanup rules skip a task until it is gathered |
| `POST` | `/api/routines/system-cleanup/preview` | What a cleanup run would do now. Optional `settings` to try. Nothing changes |
| `POST` | `/api/routines/system-cleanup/run` | Run System cleanup now. Returns `201` |
| `GET` | `/api/routines/meeting-digest` | The Meeting digest job: settings, schedule, last run, the open digest, `analyze_open_digest` (whether automatic analysis, on now or switched on now, starts the open digest's analysis at the next check: `yes` when it is ready, has had no run and was not refused while automatic analysis was on; `maybe` while a digest an interrupted run left is still to be finished, which the next check does first; `no` otherwise; while the job is paused, once it is resumed), `workspace` (the workspace the view was read from) and the meeting queue, with each recording's `recording` state (`pending`, `running`, `done`, `partial`, `failed` or `stopped`) and `transcription`: the job this dashboard runs (`meeting`, `file`, `done` and `total` seconds of audio, `started_at`, `phase`: `converting`, `speakers`, `loading` or `transcribing`, only the last with `done` and `total`, `phase_started_at`, and `phase_part`, 0 to 1, while finding who speaks reports how far it got), else the one another dashboard on this workspace runs, read from its `.situation-board/routines/transcription-progress.json` and marked `elsewhere: true` (only while that dashboard holds the transcription lock and is alive, and the recording is `running` with the same generation), or `null`, with `installed_models` and `model_speeds` (seconds of speech per second of work, for the models tested on this computer) |
| `PUT` | `/api/routines/meeting-digest` | Update Meeting digest settings: `enabled`, `schedule`, `max_meetings` (1 to 20), `max_characters` (readable text per digest, 50,000 to 4,000,000; default 400,000), `auto_analyze` (start the analysis of each new digest with the dashboard runner; default `false`), `after_each_meeting` (also make a digest within a minute of a meeting being queued, when no digest waits for review; default `false`). Send both flags in one request to switch them together: the values are checked before anything is written, so a bad value changes neither, and a failed write leaves the settings as they were (and puts back the schedule's checkpoint). Settings, or a schedule state that is needed and cannot be read, refuse the save (`400`) before anything is written; settings are never replaced by defaults. Switching `auto_analyze` on (or `after_each_meeting` on while `auto_analyze` is on) checks the background runner first and is refused with `409` (`runner_not_ready`) when it is not ready; with optional `account` (the email, else the organization, from `GET /api/runner` that the user confirmed), also with `409` (`runner_account_changed`) when another account is signed in now. Turning on keeps a fingerprint of the confirmed account in the settings (`confirmed_account`; who and which folder, hashed): analyses then start by themselves only with that account. After a switch or a new sign-in they do not start: the digest's `state.analysis.status` is `account_changed`, and sending `account` again while automatic analysis is on confirms the account signed in now (checked like turning on) and lets the held-back digest start. Settings saved before this have no `confirmed_account`: nothing starts by itself (`account_changed`) until the user confirms the account once. Turning off never checks. Optional `workspace` (the path from `GET`; send it also as the `X-GTD-Workspace` header): refused with `409` (`other_workspace`) when another workspace is open. Missing fields keep their value, so send only the ones that changed |
| `POST` | `/api/routines/meeting-digest/run` | Make a digest from the queue now (no body, or none of the fields below). Returns `201`. With `meeting` (a queued meeting id), `workspace` (the path from `GET`, also sent as the `X-GTD-Workspace` header) and `expect_analysis` (`manual`, `auto` or `auto_paused`: what the confirmation said the analysis does, from `auto_analyze` and `enabled`), a digest of that meeting alone, checked again under the queue lock (queued, not on hold, every recording transcribed with its transcript among its files, its file list readable, not in a digest being made, its files unchanged by hash). No other meeting takes its place, and the queue-wide cleanup of abandoned drafts does not run. An interrupted digest found first is finished or undone and recorded as a run of its own. Any one of the three makes it a one-meeting request, so all three are required. Refusals happen before anything is written and are not recorded as runs: `400` for a missing or invalid field, `404` (`meeting_not_found`), `409` with `details.code` `other_workspace`, `analysis_setting_changed` (with `expect_analysis`, what holds now: confirm again), `digest_open` (with `open_digest`), `digest_busy`, `digest_interrupted`, `meeting_not_ready`, `meeting_changed` or `meeting_unreadable`, and `503` `digest_state_unknown` when a context update cannot be read (also for the batch, which then reports an error run). Once made, the analysis step starts only this digest; `analysis` in the answer says what it did: `started`, `waiting` (starts after the run going now), `paused_waiting` (another run was going and the routine is paused: start it from the update, or resume the routine) or `not_started` |
| `POST` | `/api/routines` | Create a routine: `title`, `schedule`, `task`, and optionally `enabled` and `catch_up`. Returns `201` |
| `GET` | `/api/routines/:id` | Get one routine |
| `PATCH` | `/api/routines/:id` | Update any of the create fields |
| `DELETE` | `/api/routines/:id` | Delete a routine. Tasks it already created stay. Returns `204` |
| `POST` | `/api/routines/:id/run` | Create the routine's task now. Returns `201` |

```text
GET /api/routines
→ 200 [{"id":"RT-0001","title":"Weekly ops summary","enabled":true,"summary":"Every Friday at 15:00",
        "next_run_at":"2026-11-06T06:00:00.000Z", …}]

GET /api/routines/history?limit=2
→ 200 [{"routine_id":"RT-0001","routine_title":"Weekly ops summary","trigger":"manual",
        "at":"2026-10-28T09:20:00.000Z","status":"ok","created":["TASK-2026-0153"],
        "message":"Created TASK-2026-0153.", …}]

POST /api/routines/preview
{"schedule":{"frequency":"weekly","interval":1,"weekdays":["fri"],"time":"15:00","starts_on":"2026-11-06"}}
→ 200 {"summary":"Every Friday at 15:00","next_runs":[{"at":"2026-11-06T06:00:00.000Z","due_date":"2026-11-06"}, …]}

POST /api/routines/run-due
→ 200 []

GET /api/routines/system-cleanup
→ 200 {"id":"SYSTEM-CLEANUP","title":"System cleanup","settings":{"enabled":true,
       "schedule":{"frequency":"weekly","weekdays":["mon"],"time":"09:00", …},
       "memory_review":{"enabled":true,"stale_after_days":180,"accepted_tasks":false},"rules":{…}, …}, …}

PUT /api/routines/system-cleanup
{"memory_review":{"enabled":true,"stale_after_days":120}}
→ 200 {"id":"SYSTEM-CLEANUP","settings":{"memory_review":{"enabled":true,"stale_after_days":120,"accepted_tasks":false}, …}, …}

POST /api/routines/system-cleanup/preview
{}
→ 200 {"plan":{"items":[],"counts":{"completed_tasks":0,"archived_tasks":0,"context_updates":0,"kaizen":0,"trash":0},
       "deferred":0},"memory":{"notes":4,"stakeholders":6,"duplicates":[],"stale":[],"thin":[], …},"open_review":null}

POST /api/routines/system-cleanup/run
→ 201 {"routine_id":"SYSTEM-CLEANUP","trigger":"manual","status":"ok","message":"…","context_update":…, …}

POST /api/routines/meeting-digest/run
→ 201 {"routine_id":"MEETING-DIGEST","trigger":"manual","status":"ok",
       "message":"Made digest CU-2026-0012 from 2 meetings. Run the analyze command to get proposals.","context_update":"CU-2026-0012", …}

POST /api/routines/meeting-digest/run
{"meeting":"MQ-2026-0031","workspace":"/path/to/workspace","expect_analysis":"manual"}
→ 201 {"routine_id":"MEETING-DIGEST","trigger":"manual","status":"ok",
       "message":"Made digest CU-2026-0013 from MQ-2026-0031 alone. Run the analyze command to get proposals.","context_update":"CU-2026-0013", …}
→ 409 {"error":"Error","message":"Digest CU-2026-0013 waits for review, so no new digest can be made until it is done. MQ-2026-0032 stays in the queue.",
       "details":{"code":"digest_open","meeting":"MQ-2026-0032","open_digest":"CU-2026-0013"}}

POST /api/routines
{"title":"Weekly ops summary",
 "schedule":{"frequency":"weekly","interval":1,"weekdays":["fri"],"time":"15:00","starts_on":"2026-11-06"},
 "task":{"title":"Weekly ops summary","priority":"medium"}}
→ 201 {"id":"RT-0001","title":"Weekly ops summary","enabled":true,"catch_up":"latest",
       "summary":"Every Friday at 15:00","next_run_at":"2026-11-06T06:00:00.000Z", …}

GET /api/routines/RT-0001
→ 200 {"id":"RT-0001","title":"Weekly ops summary", …}

PATCH /api/routines/RT-0001
{"enabled":false}
→ 200 {"id":"RT-0001","enabled":false, …}

DELETE /api/routines/RT-0001
→ 204 (no body)

POST /api/routines/RT-0001/run
→ 201 {"routine_id":"RT-0001","trigger":"manual","status":"ok","created":["TASK-2026-0153"],
       "message":"Created TASK-2026-0153.", …}
```

`schedule.starts_on` is required, as `YYYY-MM-DD`. Without it the server returns
`400` with `Invalid schedule.starts_on: use YYYY-MM-DD`.

---

## Workspace

The setup routes (`init`, `switch`, `recent`, `pick-folder`) also work before a workspace
is selected.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/workspace` | The current workspace: path, name, settings, whether it is a git repository, and `ai_tools`: the assistants it was set up for (`claude-code`, `codex`, `copilot`, from its instruction files; `["claude-code"]` when it has none), first the one the dashboard opens. `team_review`: whether it is set up for Claude Code (not only defaulted to it), which team review of a deck needs |
| `PUT` | `/api/workspace` | Rename the workspace. Body: `{ "name": "…" }` |
| `GET` | `/api/workspace/board` | The task board's columns: `{ "columns": [{ "id", "label", "status" }] }`, the default four when none are saved |
| `PUT` | `/api/workspace/board` | Save the columns (1 to 12; unique ids and names; `status` is `backlog`, `in_progress`, `blocked`, `in_review` or `done`). Returns `400` and changes nothing when the body is invalid |
| `DELETE` | `/api/workspace/board` | Back to the default columns |
| `POST` | `/api/workspace/init` | Create a workspace in an existing folder. Body: `path`. Returns `201` |
| `POST` | `/api/workspace/switch` | Point the app at another folder. Returns `409` with `needs_init: true` if it is not a workspace yet; send `initialize: true` to create one |
| `GET` | `/api/workspace/recent` | Workspaces opened on this machine |
| `POST` | `/api/workspace/recent/forget` | Remove a folder from that list (the folder stays on disk). Body: `path` |
| `POST` | `/api/workspace/pick-folder` | Open the system folder picker on the machine running the server. Returns `{ "path": null }` on cancel and `501` where there is no picker |
| `POST` | `/api/workspace/reinitialize` | Re-run the scaffold on the current workspace to add missing files |
| `POST` | `/api/workspace/open` | Open the workspace folder in Finder, Explorer or the file manager |
| `POST` | `/api/workspace/open-assistant` | Open the workspace's assistant. Body: optional `tool` (`claude-code`, `codex` or `copilot`; default the first in `ai_tools`). Claude Code and Codex open in a new terminal window at the workspace; Copilot does too with its CLI installed, otherwise VS Code opens the workspace (`via: "editor"`). Returned `command` quotes the workspace literally (an encoded PowerShell invocation safe to paste into cmd or PowerShell on Windows, with every single quote in the path, straight or typographic, doubled as PowerShell requires; POSIX shell otherwise). Optional `request`: `{ request, id }` to start with (`task` and a task ID, `analyze` or `apply` and a context update ID, or `review-open` / `review-pull` and `"TASK-… DEL-…"` for a team review of a deck). A team review always opens Claude Code and answers `409` with the reason, in plain words, when the workspace has no Claude Code or the review is not in the state the request needs (prepared for `review-open`, ready for feedback for `review-pull`). A task run needs `seen_updated_at`, the task's `updated_at` as the user saw it, and takes `seen_revision`, its `file_revision` (`409` when either changed): under the task's lock it records the run (see `GET /api/tasks/:id/owner`, returned as `owner`) and opens the window; `409` with `details.code: "task_owned"` when the task has a record already. When the window did not open, the record stays and `500` says how: `details.code: "launch_failed"` (with `command` to run by hand) or `"launch_uncertain"` (it took too long and may still open: no command) |
| `GET` | `/api/workspace/validate` | Validate every workspace file against its schema |
| `GET` | `/api/workspace/validation/count` | The number of validation errors and warnings |
| `GET` | `/api/workspace/git/status` | Git status of the workspace |
| `GET` | `/api/workspace/git/diff` | Git diff. Optional `file` for a single file |
| `GET` | `/api/workspace/git/log` | Recent commits. Optional `limit` (default 20) |
| `POST` | `/api/workspace/git/stage` | Stage one file. Body: `{ "file": "…" }` |
| `POST` | `/api/workspace/git/commit` | Commit what is staged. Body: `{ "message": "…" }` |
| `GET` | `/api/workspace/git/enabled` | Whether git features are usable (`git_enabled`: a repository and git installed) and whether git is installed (`git_installed`) |
| `GET` | `/api/workspace/files/<path>` | Serve any file inside the workspace. Add `?download=1` to save it. Paths that leave the workspace are refused |

Board columns are saved under `board` in `.situation-board/ui-preferences.json`, next to the
other dashboard preferences, so they follow the workspace through git. A column is a view over
task statuses: its `status` is what a task gets when it is dropped there. Tasks keep their
statuses; a deleted or renamed column never changes a task.

`switch`, `recent/forget`, `pick-folder`, `open` and `open-assistant` return
`{ "error": "…" }` on failure.

Git is optional. When no git program is installed, `git_enabled` and `is_repo` are
`false` and `git_installed` is `false`, even if the workspace has a `.git` folder.
`git/diff`, `git/log`, `git/stage` and `git/commit` then answer
`503 {"error":"Git not available","message":"Git is not installed on this computer. …"}`.

```text
GET /api/workspace
→ 200 {"path":"/Users/alex/gtd-demo","name":"Executive Workspace","git_enabled":false,"git_installed":true,
       "schema_versions":{"task":"1.0","stakeholder":"1.0", …}}

PUT /api/workspace
{"name":"Northwind ops"}
→ 200 {"path":"/Users/alex/gtd-demo","name":"Northwind ops", …}

PUT /api/workspace/board
{"columns":[{"id":"backlog","label":"Backlog","status":"backlog"},
            {"id":"col-k3x9q2","label":"Waiting on others","status":"in_progress"},
            {"id":"in_progress","label":"In Progress","status":"in_progress"},
            {"id":"needs_review","label":"Needs Review","status":"in_review"},
            {"id":"done","label":"Done","status":"done"}]}
→ 200 {"columns":[…]}

POST /api/workspace/init
{"path":"/Users/alex/gtd-demo"}
→ 201 {"message":"Workspace initialized","config":{"path":"/Users/alex/gtd-demo", …}}

POST /api/workspace/switch
{"path":"~/Documents/new-folder"}
→ 409 {"error":"This folder is not a Get Things Done workspace yet.","needs_init":true,
       "path":"/Users/alex/Documents/new-folder"}

POST /api/workspace/switch
{"path":"~/Documents/new-folder","initialize":true}
→ 200 {"message":"Workspace changed","initialized":true,"config":{"path":"/Users/alex/Documents/new-folder", …}}

GET /api/workspace/recent
→ 200 [{"path":"/Users/alex/gtd-demo","name":"Executive Workspace","current":true,"available":true,
        "last_opened":"2026-10-28T09:00:00.000Z"}]

POST /api/workspace/recent/forget
{"path":"/Users/alex/Documents/new-folder"}
→ 200 [{"path":"/Users/alex/gtd-demo","current":true, …}]

POST /api/workspace/pick-folder
→ 200 {"path":"/Users/alex/gtd-demo"}

POST /api/workspace/reinitialize
→ 200 {"message":"Workspace re-initialized","config":{…}}

POST /api/workspace/open
→ 200 {"opened":true}

POST /api/workspace/open-assistant  {"tool":"codex"}
→ 200 {"opened":true,"tool":"codex","via":"terminal","command":"cd \"/Users/alex/gtd-demo\" && codex"}

GET /api/workspace/validate
→ 200 [{"level":"info","rule":"workspace","message":"Workspace validation passed with no issues"}]

GET /api/workspace/validation/count
→ 200 {"errors":0,"warnings":0}

GET /api/workspace/git/status
→ 200 {"is_repo":true,"branch":"main","modified":["profile/executive-profile.md"],"staged":[],
       "untracked":[],"ahead":0,"behind":0,"is_clean":false,"git_installed":true}

GET /api/workspace/git/diff?file=profile/executive-profile.md
→ 200 {"files":["profile/executive-profile.md"],"diff":"diff --git a/profile/executive-profile.md …",
       "stats":{"insertions":1,"deletions":1,"files_changed":1}}

GET /api/workspace/git/log?limit=5
→ 200 [{"hash":"3f2a9c1…","author":"Alex Morgan","date":"2026-10-28T09:30:00+01:00","message":"Update profile"}, …]

POST /api/workspace/git/stage
{"file":"profile/executive-profile.md"}
→ 200 {"message":"Staged: profile/executive-profile.md"}

POST /api/workspace/git/commit
{"message":"Update profile"}
→ 200 {"message":"Committed successfully"}

GET /api/workspace/git/enabled
→ 200 {"git_enabled":true,"git_installed":true}

GET /api/workspace/files/tasks/active/TASK-2026-0001/deliverables/speaker-notes.md
→ 200 text/markdown
```

## Updates

The app's own version and whether a newer one is out. The check asks the npm registry (through the user's npm and its
settings, with npm's own update notice off) or the desktop app's update feed for the newest version number, once a day
while `auto_check` is on, and sends nothing from the workspace. State is shared by every dashboard of the user in
`~/.gtd/updates.json`, changed under a lock; answers are kept per source (npm, or a desktop channel and system).
`GTD_DISABLE_UPDATES=1` (and tests) keep every check off the network, "Check now" included.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/app/update` | `current` (the app version, as in `/api/workspace`), `latest` (the newest found, or `null`), `newer` (strictly newer: never the same or an older version), `kind` (`desktop`, `npm` for a global install, `npm-local` for one in a project, `npx` or `source`), `channel`, `how` (`self`: the desktop app updates itself; `command`: run `commands`; `manual`: from `release_url` or the source), `notes_url`, `auto_check`, `dismissed`, `checked_at`, `checking`, `error` (why the last check failed, or that the saved settings could not be read: automatic checks are then off) `busy` (a recording, transcription or AI tool run going now, or `null`), and for a global npm install `can_install` ("Update and restart" can update to `latest` from here now), `install_blocked` (why not: something running, a dashboard not started with `gtd start` in the background, npm installing somewhere else, or a global folder that is not writable), `installing` (an update is going, from any dashboard), `installed` (a version installed on disk, newer than the one running, e.g. from a terminal: restart to finish), `install_error` (why the last update from the dashboard did not finish, or what is left to do) and `updated` (it finished, to this version) |
| `POST` | `/api/app/update/check` | Asks now. Concurrent asks share one check, and a check a few seconds old is not repeated |
| `PUT` | `/api/app/update/settings` | Body: `{ "auto_check": true \| false }` (default `true`) |
| `POST` | `/api/app/update/dismiss` | Body: `{ "version": "<latest>" }`: "Later" for that version only. Any other version is refused (`400`) |
| `POST` | `/api/app/update/install` | Body: `{ "version": "<latest>" }`: a global npm install only. Takes the update lock (`~/.gtd/update.lock`), starts a helper and stops this dashboard right after answering. Once the dashboard has stopped, the helper installs exactly that version with npm (no shell, fixed arguments, the user's npm config), runs `gtd upgrade` and `gtd start`, and writes how it went to `~/.gtd/update-result.json`; when npm fails, the version that was running starts again. `400` for any other version; `409` for another kind of install, a version not newer than the running or the installed one, an update already going, something important running, or where it can't update from here (`install_blocked`) |

### Instruction updates

App files the user changed while the app ships a newer version of them (Settings → Instruction updates). Only files the
app ships to the open workspace are ever listed, compared or written; no link is followed. The app keeps the exact text
it shipped for each file in `.situation-board/app-files/<sha256>` (best effort: written whole and verified, but an upgrade does not stop when a copy cannot be written, and such a version then compares as `unknown`; only the versions a file's base or the
current release points to), and the manifest's `base_sha256` points each file to the version the user last had
untouched or resolved. A skipped release or an unresolved update keeps the old pointer; a manifest from an older app has
none, and none is guessed. Both resolutions take the upgrade lock and check again under it: `409` while an upgrade or
an agent works, when a newer app last upgraded the workspace, or when the file, its `.new` or the app version is no
longer what was compared.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/app/instruction-updates` | Rows: `path`, `state` (`ready`: the app's own `.new` is there; `edited`: a `.new` the user changed, or a link; `no_copy`), `mine_sha256`, `app_sha256`, `permission_file` (a file that allows or denies what agents may do, such as `.claude/settings.json`), `installed` (the file is in the workspace's manifest: only such a file can be kept or replaced; another is compared only, until a restart brings the files up to date), `workspace` (the workspace the row was read from) |
| `GET` | `/api/app/instruction-updates/compare?path=` | Send the row's `workspace` as `X-GTD-Workspace`: another workspace open now is refused with `409` `other_workspace`. A row plus `mine` and `app` (text) and `release`: `changed` (`base` is the text of the app version the file was based on, verified by its hash, so `base` → `app` is what the app changed), `unchanged` (the app ships the base again: every difference is the user's) or `unknown` (no verified base: compare `mine` with `app`). `404` for a file not listed, `413` when either side is above 512 KiB |
| `POST` | `/api/app/instruction-updates/merged` | "Keep my version". Body: `{ path, mine_sha256, app_sha256, workspace }` from the row or comparison (also send `X-GTD-Workspace`); a missing or other `workspace` is refused with `409` `details.code: other_workspace` (a missing one tells the page to reload). Only an `installed` file. The user's file stays; this app version's text is kept and verified, then it counts as resolved and becomes the file's base, and the app's own `.new` of it is removed. `500` with nothing settled when the text cannot be kept. Returns the rows left |
| `POST` | `/api/app/instruction-updates/use-app` | "Use the app's version". Body: `{ path, mine_sha256, app_sha256, state, workspace }` as compared (also send `X-GTD-Workspace`); `409` with `details.code: other_workspace` for another workspace, before anything is written. Only a file in the manifest (`installed`). Copies the user's file into the workspace trash and checks the copy, stages the app version beside the file, checks that one file, its `.new` and the app version again (the user's file last) and renames the staged copy into place, then resolves it as `merged` does. A journal (`.situation-board/instruction-replace.json`) is written first and names the staged copy: a replace interrupted after the rename is finished on the next start or resolution (later edits to the file are kept), one interrupted before leaves the file as it was. The journal is cleared only when recovery knows the answer; while it cannot be read or settled (or the manifest cannot be read), it is kept, resolutions are refused (`503`), the start's upgrade and pruning are skipped, and the release text it names is never pruned (nothing is pruned while the journal cannot be read). A rollback is recorded in the journal before the staged copy is removed. A refused or interrupted attempt can leave its verified backup in the trash. Returns `{ updates, backup }`, `backup` being the trash entry's workspace path. `403` for a permission file; `409` for an edited `.new` or a file the app did not install; `413` when either side is above 512 KiB |

## Devices

Phones paired on purpose can send meetings to this computer. The dashboard's API stays on `127.0.0.1`: these routes only manage the inbox.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/devices` | `enabled`, `listening`, and the paired phones. Keys are never returned |
| `PUT` | `/api/devices/enabled` | Body: `enabled`. Starts or stops listening on the local network |
| `POST` | `/api/devices/pairing` | A pairing code to show as a QR. Works once, for five minutes. Returns `201` |
| `DELETE` | `/api/devices/pairing` | Cancel the code on screen. Returns `204` |
| `DELETE` | `/api/devices/:id` | Forget a phone. It can no longer send anything |

The inbox itself is a separate server, on a port of its own, described in [device-inbox.md](device-inbox.md).

## First-run setup

The dashboard shows a setup screen instead of its pages until a workspace is open. These two
routes let it create or open one without `gtd init`. They work before any workspace exists.

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/setup` | Whether a workspace is open, a suggested folder for a new one, the recent workspaces that still exist, and which AI assistants are installed |
| `POST` | `/api/setup` | Create a workspace in a folder, or open the workspace already there |

`POST /api/setup` body:

| Field | Type | Notes |
| --- | --- | --- |
| `path` | string | Required. `~` is expanded |
| `create` | boolean | Create the folder when it does not exist. Without it a missing folder is a `400` |
| `require_existing` | boolean | Only open an existing workspace: a plain folder answers `409` with `needs_init: true` and creates nothing |
| `workspace_name` | string | Optional, at most 120 characters, one line. Default "Executive Workspace" |
| `profile` | object | Optional `name`, `role`, `organization`, each at most 120 characters, one line |
| `ai_tools` | string[] | Any of `claude-code`, `copilot`, `codex`. The workspace gets agent instructions for these only |

An existing workspace is opened as it is: its profile and agent files are never changed. AI
assistants are detected by looking for their programs on `PATH` and in the usual install folders
(Copilot also counts with VS Code); nothing is run.

```text
GET /api/setup
→ 200 {"configured":false,"workspace_path":null,
       "suggested_path":"/Users/alex/Documents/Get Things Done","suggested_path_is_workspace":false,
       "recent":[],
       "ai_tools":[{"id":"claude-code","label":"Claude Code","description":"…","installed":true,
                    "install_url":"https://claude.com/product/claude-code"}, …]}

POST /api/setup
{"path":"~/Documents/Get Things Done","create":true,"workspace_name":"Executive Workspace",
 "profile":{"name":"Alex Morgan","role":"COO","organization":"Northwind Labs"},"ai_tools":["claude-code"]}
→ 201 {"initialized":true,"config":{"path":"/Users/alex/Documents/Get Things Done","name":"Executive Workspace", …}}

POST /api/setup
{"path":"~/Downloads","require_existing":true}
→ 409 {"error":"This folder is not a Get Things Done workspace yet.","needs_init":true,"path":"/Users/alex/Downloads"}
```

## First context

After setup, the dashboard offers **Get started** (`/get-started`): a short interview and the
executive's own files, sent to their assistant as one context update with `origin: onboarding`
and `kind: first-context`. The analyze command then builds the first context library and
stakeholders from it, and the executive reviews every proposal as for any update. The answers are
saved as a draft in `.situation-board/first-context.json` while the executive goes through the
steps.

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/first-context` | The draft (`status`, `answers`), its update (or `null`), `interview_file` (the generated material name, or `null`; never infer ownership from a filename), `memory_empty`, and `suggested`: whether the dashboard should offer it |
| `PUT` | `/api/first-context` | `{ answers }`: save the draft. Fields over their limits are shortened, not refused. `409` once sent |
| `POST` | `/api/first-context/update` | `{ title }`: the update the files go into, made on the first file; files are then added with `POST /api/context-updates/:id/materials` |
| `POST` | `/api/first-context/submit` | `{ answers, title }`: write the interview to the update as `first-context-interview.md`, fill the empty profile sections it answers, and mark the draft sent. `400` with no answer and no file |
| `POST` | `/api/first-context/skip` | "Not now": stop offering it; the answers are kept |
| `POST` | `/api/first-context/restart` | Start again after sending: the answers stay, the next files go into a new update |

`status` is `not_started`, `in_progress`, `skipped` or `submitted`. `suggested` is true for a draft
in progress, or for a workspace never started whose `context/` and `stakeholders/people/` are
empty, so a workspace already in use is never asked to get started.

`answers` holds `work` (`responsibilities`, `priorities`, `communication_style`,
`language_preferences`), `organization` (`overview`, `structure`, `strategy`), `people` (each
`name`, `role`, `organization`, `relationship`, `notes`), `organizations` (each `name`,
`relationship`, `notes`), `current` (`programs`, `decisions`, `risks`, `glossary`) and `notes`.
