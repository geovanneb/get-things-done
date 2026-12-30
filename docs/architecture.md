# Architecture and engineering boundaries

Get Things Done is a single-user local application. Markdown files are the source
of truth; the HTTP API, CLI and dashboard are interfaces over those files. The
existing npm workspace layout separates these interfaces without requiring a
framework rewrite or a database migration.

## Module ownership

| Location | Responsibility |
| --- | --- |
| `src/cli/` | Commands, process lifecycle and local configuration |
| `server/src/server.ts` | HTTP composition, listener and SSE; `startServer()` for any host (CLI entry, desktop shell) |
| `desktop/` | Electron shell: starts the server with `startServer()` in a utility process, the window, tray and link rules |
| `server/src/index.ts` | Process entry: reads env vars, starts the server, handles signals and exit |
| `server/src/routes/` | HTTP inputs, status codes and response formats |
| `server/src/services/` | Domain operations and workspace persistence |
| `server/src/utils/` | Shared parsing, path, file response and write boundaries |
| `ui/src/views/`, `components/` | Screens and reusable presentation |
| `ui/src/hooks/`, `store/` | Request lifecycle and client state |
| `templates/` | Generic content shipped into users' workspaces |
| `server/tests/` | Isolated server regression tests |
| `scripts/` | Package smoke tests, demo fixtures and boundary checks |

`scaffold.ts` owns workspace creation and upgrades. Runtime state belongs in the
user's workspace or home configuration, never in the source tree. Optional SQLite
search is a derived index, not authoritative storage. Keep templates generic and
update all three agent integrations together when changing workspace guidance.

### Meeting files

A meeting's files live in one of two places, and every reader asks `meetingFiles()` in
`server/src/services/meetingFolder.ts` which one, file by file:

- `context-updates/<CU id>/materials/`: while its update waits for review, and for meetings
  kept before meeting folders (an update without `meeting_folders`).
- `meetings/<meeting id>/v1/`: once the update is done and meeting text is kept. `meeting.json`
  names the update, the current version and each file with its SHA-256. With Keep recordings
  (`keep_recordings` on the digest), the recordings go to `meetings/<meeting id>/audio/`, listed
  the same way; digests kept before that set `keep_materials` and stay as they are. The folder is written
  under a hidden draft name (text copied, recordings hard-linked where possible; every file hashed
  and checked against the hash the update recorded) and renamed into place only when complete; the files leave
  `materials/` only after that, so a crash leaves a copy in one place or both, never in neither.
  A folder of another update, or one whose `meeting.json` cannot be read, is never used.
- Every update this version finishes or approves gets `meeting_layout: folders`, kept text or not. Only an update
  without it and without `meeting_folders`, with meeting text kept, counts as kept before meeting folders; one that kept
  only its files is left as it is (no copy that releasing its files would leave behind). Recordings are copied only while
  the update keeps recordings (its files or Keep recordings), checked when planning and again when publishing.
- Meetings kept before meeting folders get theirs in the background (`legacyMeetingUpgrade.ts`, on the routine
  scheduler's tick, one meeting at a time; opening such a meeting only asks for it to be next). Only files the meeting
  owns alone, that are ordinary files of `materials/` and match the one hash the update recorded for them, are
  **copied** (never linked or moved) through the same draft-and-rename writer; recordings only while the disk keeps
  room to spare (`utils/diskSpace.ts`), else the text alone. `meeting.json` carries a `migration` receipt (meeting,
  update, copied files and hashes, files left and why), and `meeting_upgrades` in `update.md` records each outcome
  once. The update keeps `meeting_folders` unset and its `materials/` exactly as they were, so pinned paths keep
  working; a meeting in the trash or deleted for good is left alone. Copying runs with no lock held; the rename
  happens under the corrections lock and the update's queue (the order trash, restore, purge and release use) only
  after the same choice, made afresh, matches what was copied from the very same files. A folder counts as upgraded
  only with a receipt that covers exactly its first version and recordings; any other folder there is `blocked`, left
  as it is, and the meeting is read from its update. A failed attempt is retried no sooner than five minutes later,
  three times at most, counted in `.situation-board/legacy-meeting-upgrades.json` so a restart neither forgets nor
  repeats them. A recording left out for lack of room is copied later, at the lowest priority, once there is room,
  with the same checks (the choice made again under the locks, the copy added under the folder's lock, the receipt
  extended; the recording is named in `.pending-audio.json` before it is linked in without replacing anything, so a
  stop half way is settled, and a copy never listed is removed). Recovery checks every receipt entry against the update's
  own ownership and recorded hash, never the receipt alone; the receipt is also kept in `.upgrade-receipt.json`, which
  older dashboards do not rewrite. Speakers handed over by the digest are kept while a recording waits, and their
  stretches are checked again when it is added. A copy that keeps failing is `stopped`. While an upgraded meeting is in
  the trash, what of it stayed in its update goes to the trash inside its folder (`update-files/`) and comes back with
  it. The retry ledger is changed under a short lock, key by key.

`meetings/` is private: git-ignored, never task input unless a task's pinned sources name a file
in it, and never part of anything shared. "Task input" is what the dashboard packages and what the
agent instructions allow; it is not read isolation. The agent permissions in `templates/ai/` allow
reading the whole workspace (Claude Code's `Read(**)`, for example) and deny only edits under
`meetings/`, and a run inherits them: an agent that does not follow its instructions can read any
meeting. Treat transcripts as untrusted evidence, and do not describe pinned sources as a sandbox.
Real isolation would need a run-specific reader or sandbox holding only the pinned files, with a
test that an unmentioned meeting cannot be read. There is no publisher yet; when one is added (Phase 3),
it must refuse every path under `meetings/` and `context-updates/` itself, not rely on git-ignore.
Versions after `v1` are written by Transcribe again (`meetingVersions.ts`): the transcription job takes a
request from `meeting.json` once no queued recording waits, and the result becomes `v2`, `v3`… (the other
files copied, the transcript replaced), listed only when complete. Versions never share a file: editing one
version's file in place leaves every other version as it was. Nothing switches the current version
by itself, and a task's pins on an older version stay valid. Every change to `meeting.json` after the
folder is made holds that meeting's lock (`meetings/.<id>.lock`).
Find speakers again (#481) is the same request with `only: "speakers"` and `base` (the version shown when it was
asked): the job runs only the `speakers` worker job (`engine.findSpeakers`), and `transcription/relabel.ts` puts the
new labels on the base transcript's lines with the transcription's own `speakerOf`, leaving every line of text as it
was. The version stays `made_from: "transcription"` (with `only_speakers` and `base`), so older dashboards read it as
one and record names never carry over to it.
Corrections to the words go through the same writer: `checkTranscriptChanges` (read only, for the
review) and `writeCorrectedVersion` in `meetingVersions.ts` take changes `{ file, turn, before, after }`
against a numbered turn of a readable copy (`transcriptChanges.ts`). `before` must stand once in that
turn, on one line; a WebVTT original changes in its one cue and its copy is made again from it, checked
to differ only there. The new version becomes current, since approving the correction is the choice,
and it is refused when the version it started from is no longer current.
A correction's record carries them as `transcript_changes` (`correctionTranscript.ts`): the version they
change is read from its pins (`meetings/<id>/vN/…`, one `vN`), never written by the agent. Only sure
changes and the suggestions the executive used count, and those must each stand alone in the pinned turn
(no two on the same text). Approving keeps `finishing` (the changes and their receipt) on the update
before calling the writer, then marks it done with `transcript_version`; approving again after a stop
finishes exactly that, and every other change to the correction waits under the corrections lock.
Remaining risk: the first move is coordinated with the update's own queue, not across two dashboards
on the same workspace. A WebVTT original saved in UTF-16 is written back in UTF-8 when corrected. The writer takes a receipt (its caller's hash of what is being finished) and records it on the version: finishing the same correction again returns the version already written, and another receipt for it is refused. Reading a version's files checks their hashes, so a file changed on disk is never corrected.

### Remembered voices

Recognize known voices (`server/src/services/voiceprints/`, [voiceprints.md](voiceprints.md)) keeps biometric
data, so its store is **outside the workspace**, in `~/.gtd/voiceprints/<binding>/`, private to the account, and
never read by anything but its own routes. The worker computes voice embeddings (`speakers` with `identify`, and
the light `embed` job, which takes no engine slot); a recording or a Transcribe again version keeps only the
**times** of each speaker's clean speech (`speaker_voices`, `versions[].speakers.voices`) and the suggestions
made (`{ label, ref, score }` with the transcript's and speaker model's hashes). A suggestion is a hint: names
are given only through the existing confirm paths, `nameSpeakers` for the queue and `nameVersionSpeakers` in
`meetingVersions.ts` for a kept meeting's version, both refusing a click on a transcript, suggestion or model
that changed. Saving a voice re-checks the confirmed name, a forget counter and the print's revision under the
store's lock, so a Forget or a correction during an extraction always wins.

### Assistant chat

The chat (`server/src/services/chat/`, `routes/chat.ts`, `ui/src/components/chat/`) talks to the AI tool the
user already signed in to, through that tool's own command line: Claude Code (`claude -p` with stream-json on
stdin), Codex (`codex app-server`, JSON-RPC) and Copilot (`copilot --acp`, the Agent Client Protocol). The
dashboard never holds a password, token or API key. What each tool may do:

- **Read-only.** Claude Code gets only `Read`, `Glob` and `Grep` under `dontAsk`, the workspace's settings only,
  no hooks (`--settings` with `disableAllHooks`) and no MCP servers (`--strict-mcp-config`); its model check runs
  the same way, in an empty temporary folder. Codex starts with hooks, apps, plugins, memories and the other
  non-read features off (`-c features.<name>=false`). The MCP servers `config/read` reports for the workspace are
  read by a short-lived process that starts no thread, and the chat's process is launched with each of them off
  (`-c mcp_servers={<name>={enabled=false},...}`: a dotted `-c` path cannot name a server with a dot or slash, and
  an empty table would be merged, not replace them). Before a thread starts, Codex must report every configured
  server off; then threads, new or resumed, run in the `read-only` sandbox without network, with
  `approvalPolicy: never`, web search off and the same overrides, and are checked again through `hooks/list` and
  `mcpServerStatus/list`. A Codex that reports a hook or server still on, or cannot report it, is not used. Copilot
  is offered only `view`, `grep` and `glob` (`--available-tools`), is denied `shell`, `write`, `url` and `memory`
  (deny rules win over approvals the user saved), has the built-in servers and every server in the user's and the
  workspace's MCP files off (`--disable-mcp-server=<name>`, one argument each), plugins undiscovered
  (`COPILOT_PLUGIN_DIR_ONLY`) and experimental features off; every permission question is refused. Copilot has no
  option to turn hooks off, so it is not offered while its settings, its hooks folder or the workspace (Copilot
  and Claude Code settings, `.github/hooks`) define one it would run (a personal `disableAllHooks` covers the
  personal settings' hooks; a trusted workspace's covers personal and repository settings' hooks; hook files always
  count), while one of those files cannot be read (settings are JSON with comments, a byte order mark and any line
  ending), or when its `--help` lacks an option above. Its sign-in
  check opens its session in an empty temporary folder, not the workspace. Any approval request is declined.
- **The plan only.** API-key and provider variables are removed from each tool's environment; Claude Code must
  report a claude.ai sign-in and a run that reports an API key is stopped; Codex must report a ChatGPT sign-in;
  Copilot's custom providers (BYOK) are removed. Folder trust is not required: it only gates allow rules, which a
  read-only chat never needs.
- **Prompt injection.** The instructions tell the tool to treat workspace text as data, the tools cannot write
  or reach the network, and the page turns Markdown images into links (the CSP blocks remote images too), so an
  answer steered by a file cannot send workspace data anywhere without a click.

A conversation is `.situation-board/chat/<id>.json` (git-ignored by the template and by a `.gitignore` inside the
folder; the watcher skips it). It keeps the tool's own session id, so a conversation resumes after its process
ends; when the tool lost that session or the user switched tools, the next message carries the earlier messages
as bounded text and the chat says so. One turn per conversation, at most three tool processes (a process still
starting counts, and one that starts after its answer ended is closed), ten idle minutes, ten minutes per answer;
Stop, a timeout and shutdown keep what was written. A send's setup, a change of tool and a delete hold the
conversation's lock (`<id>.json.lock`, `utils/fileLock`) through the answer's last save, so two dashboards on one
workspace never save the same conversation over each other. Answers stream on a per-conversation SSE stream
(`/api/chat/conversations/:id/stream`), never on the shared `/api/events`; shutdown ends these streams too. The
panel's requests carry the workspace it shows (`X-GTD-Workspace`, `?workspace=` for the stream) and it drops a
response that arrives after it moved to another workspace or chat. Errors are classified for
what the user can do (sign in again, wait for the plan reset, start a new chat, use another tool); plan usage and
context use come from the tools' own reports. The panel's **Create context update** button opens the Context
page's importer (`ImportUpdateModal`, update only) for the workspace the panel shows; the tool has no way to open
it, and the importer's requests carry `X-GTD-Workspace`, so a workspace switched in another tab refuses the save.
The update's page then opens pinned to that workspace (navigation state `workspace`, as from a run-finished notice),
so a retried upload after a switch is refused too.
Tests: `server/tests/chat.test.ts` (fake CLIs for all three tools),
`ui/src/utils/chat.test.ts`, and the chat block of the smoke test. Copilot's ACP adapter is tested against a fake
server; check it with a signed-in Copilot CLI before relying on it.

**Continue in assistant** (on the latest answer) carries a chat into the workspace's own assistant, where changes
can be made. `ui/src/utils/chatHandoff.ts` builds plain English text: a header saying the quoted chat is data, the
user's next request, the latest exchange (or more, as the user picks) with every line quoted under
`User:`/`Assistant:` (all line boundaries, Unicode separators included, are normalised first), and the workspace
paths and IDs in the quoted text (URLs and dot segments are skipped). A message keeps at most 6,000 characters (its
beginning and end), and older exchanges are left out past 16,000 characters (the latest always stays); the text and
the dialog say what was left out. The user edits it in a preview and copies it. The draft is kept in memory by the
dock, per workspace, chat and latest answer, so edits and removals survive closing the panel. **Open** calls
`POST /api/workspace/open-assistant` (unchanged) with the chat's workspace in `X-GTD-Workspace`, so it is refused,
not launched elsewhere, when another window switched the workspace. Nothing goes on a command line, nothing is
submitted, and no session moves. A failed launch shows its command without copying it over the handoff. Tests:
`ui/src/utils/chatHandoff.test.ts`, `ui/src/utils/openAssistant.test.ts`, and `scripts/chat-handoff-browser-check.mjs`
(run by `npm run test:visual`).

## Request and file flow

1. The listener binds to loopback. The local request guard checks Host, Origin and
   Fetch Metadata before body parsing or route execution; CORS config shares its
   origin list. This is a local-browser boundary, not user authentication.
2. Routes delegate to services. Validate request values at runtime before using
   them in paths; interfaces and casts do not establish that a string is safe.
3. Services use `utils/markdown.ts` for frontmatter. Its explicit options disable
   executable JavaScript (including aliases) and the parser's global content cache.
4. Download and mention resolution use `fileInside`, checking both lexical and
   canonical paths and requiring a regular file. `sendFile` applies a sandbox CSP
   even to HTML and SVG attachments. Do not use raw Express file responses in routes.
5. Attachment writes use `saveAttachment`, protecting entity metadata and hidden
   filenames. `atomicWrite` writes an exclusive, unique sibling temporary file,
   then renames it; failure cleanup removes that temporary file. Existing regular
   file permissions are retained; new files are private to the current user.
6. Errors preserve explicit client statuses, including malformed/oversized bodies.
   Unexpected server error messages stay in server logs, not HTTP responses.

The workspace owner and other local processes remain trusted. Canonical path
checks cannot prevent another process swapping directories between checking and
opening a file. Atomic replacement provides whole-file visibility, not durability
against power loss or transaction isolation across read-modify-write operations.

## Regression harness

Run `npm run build && npm test`. The test command executes:

- `test:harness`: rejects direct gray-matter imports outside the parser wrapper, and
  Japanese full names that are not on the fictional list (`scripts/check-private-names.mjs`).
- Server tests: executable frontmatter, path traversal, symlink escapes, metadata
  protection, concurrent atomic writes, cleanup, request rejection and error status.
- UI unit tests: simulation and organization-chart domain behaviour.
- Smoke tests: a built CLI/server/UI with a throwaway HOME and fictional workspace,
  including sandbox headers, upload protection and filesystem escape attempts.

CI runs the build and tests on Node 20.19, 22 and 24, validates package contents,
checks production dependency advisories and blocks high/critical findings.
A parser boundary violation or a security regression must not be waived to make CI
pass. Add new regression cases next to the behaviour they cover.

## Assessment and follow-up work

The October 2026 review of main at `f8587ef` found and addressed:

| Finding | Correction |
| --- | --- |
| Executable frontmatter in workspace/marketplace parsing | Shared data-only parser; no global document-content cache |
| Request-controlled paths in tasks, skills, context and templates | Path component validation before filesystem access |
| Lexical-only file confinement and unsandboxed attachment previews | Real-path checks and shared sandboxed responses |
| Uploads could replace entity metadata or follow a file symlink | Protected attachment writer using atomic replacement |
| Fixed temporary filename caused concurrent writes to collide | Unique exclusive temporary files and failure cleanup |
| Missing Host validation and inconsistent browser rejection | Middleware before routes and parsers |
| Parser client errors could be reported as server errors | Preserve explicit status; classify upload limit errors |
| Aborted UI requests could change current loading state | Ignore state updates after cancellation |
| No server regression suite and advisory CI was report-only | Server tests in npm test, import boundary check and blocking audit |

For the subsequent release review, current dependency audit, performance samples
and context-update concurrency fix, see [the October release review](release-review-2026-10.md).
For the v0.16.0 regression pass, attachment containment, assistant command quoting, UI fixes and current audit results,
see [the November release review](release-review-2026-11.md).
The findings and validation below describe the earlier snapshot.

Remaining engineering work should be separate, measured changes:

- Add runtime request schemas consistently across all endpoints; the current checks
  protect path boundaries but do not constitute complete domain input validation.
- Introduce optimistic concurrency/version checks if multiple writers are expected;
  unique temporary files do not prevent lost updates or duplicate sequence IDs.
- Separate application construction from listener/SSE lifecycle when expanding HTTP
  integration coverage. Current boundary tests instantiate Express independently;
  smoke tests exercise the actual composition.
- Profile large workspaces, then consider bounded scan concurrency and route-level
  UI splitting. As of 3 November 2026 (main at `630d9a5`) the production entry chunk is
  about 345 KB minified (104 KB gzip); no startup latency claim has been measured.
- Dependencies, as of the same date: the production audit (`npm audit --omit=dev`) reports
  no advisories, and the React Router advisories noted earlier no longer apply. As of
  30 December 2026 the full audit of `desktop/` reports none either: `electron-builder` and
  `electron-updater` still ask for minimatch and semver ranges with no patched release, so
  `desktop/package.json` moves only those ranges with `overrides`. Remove each entry once
  the package that needs it asks for a patched version itself.

This assessment is a targeted source review and regression pass, not a penetration
test, exhaustive platform certification or a guarantee that all defects are absent.


## Validation of this change

The build and complete test command passed locally on macOS with Node 22.23.3 and
26.12.0. Seven server regression tests and the existing UI suites passed; the
expanded built-package smoke test passed. The package dry run included the new
runtime utilities and excluded test sources. `npm audit --omit=dev --audit-level=high`
passed with the two moderate Router findings noted above. Node 20/24 and Linux
remain covered by the configured CI matrix, which has not run for this local branch.
No browser interaction or large-workspace benchmark was performed.
