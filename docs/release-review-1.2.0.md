# Release regression review: 1.2.0, 15 December 2026

Reviewed `main` at `082fb0b` (everything since `v1.1.0`: #349, #350, #509, #532, #534, #538, #539, #540, #542, #544,
#545, #547, #548, #549, #550, #551, #553, #554, #555, #556, #557, #558, #560, #561, #563, #564) as the candidate for
1.2.0, with fixes on `release/regression-1.2.0`. All fixtures were disposable workspaces with fictional content (the
demo seed) and an isolated HOME directory; `~/.gtd/config.json` was compared before and after and did not change.

## Findings and fixes

| Finding | Effect | Fix and regression |
| --- | --- | --- |
| The sign-in test of `assistant-accounts.test.ts` raced its fake `claude` and `codex` tools | CI only, no product change: the fake tools poll for `login-go` and read it as soon as it exists, but `fsp.writeFile` creates the file before it fills it. Read empty, the fake signs in with no account and the test sees `email` `undefined`. It failed #563's first run on Node 20.19.0 | The five `login-go` answers are written aside and renamed (`answerGate`). On Node 20.19.0, the test alone: **1 failure in 40 runs before, 0 in 150 after**. The other gates of the file are written empty, so they cannot be read half-written |
| `docs/api.md` missed three changes of this release | `DELETE /api/meetings/:id/voice-recordings` (**Remove now**, #548), `keep_recordings_for_voices` and the read-only `voice_recordings_revoked_at` in the transcription settings (#548), and the `X-Source-SHA256` header of a meeting's text (#547) were not described | A row for the route, the two settings fields and the header, as `meetings.ts`, `meetingHistoryService.ts` and `transcriptionModels.ts` answer them (`409` without such a recording, `410` when deleted; `0` to `60` days or `null`) |
| `CHANGELOG.md` had two `### Added` headings under Unreleased | The quiet-recording reminder (#544) sat in a second Added section after Fixed | Moved into the one Added section; nothing reworded |
| sherpa-onnx-node 2.0.4 (Dependabot's #565, not merged) | The real-model job fails "two voices are told apart" and "a remembered voice is suggested again": the bump breaks speaker detection, the core of this release | Left out of 1.2.0. sherpa-onnx-node stays pinned at `2.0.2`; the other four updates of #565 can come without it |
| ora 10.0.0 (#509) declares Node 22 or later; this package declares `>=20.19.0` | On Node 20, `npm install` prints an `EBADENGINE` warning. ora itself runs: started on Node 20.19.0 here, and CI's Node 20 job passes. helmet 9 (Dependabot's #566, not merged) has the same requirement | **Decision, not a fix**: Node 20 reached end of life on 30 April 2026. Either 1.2.0 ships with the warning, or a later release moves `engines` to Node 22 and takes helmet 9 with it |

## Coverage

- **Source review of the changes since 1.1.0**, with the security boundaries first:
  - **Recordings kept for voices (#548).** A file is removed only under the meeting's lock and the corrections lock,
    only as a plain file with the recorded hash, reached without a link (`removeOwned`); one replaced by hand stays
    and is reported. `retiredAudio` decides by the file's real path; on macOS `realpath` returns the real case, so
    `MEETINGS/…/AUDIO/…` cannot get around it (checked). The workspace file route, @-mentions, materials, meeting
    audio and files all go through it; the context and output template routes cannot reach `meetings/` or
    `context-updates/`.
  - **New write routes (#547, #554, #560, #561).** `review-speakers`, both `lines` routes and Find speakers again
    take the meeting and file from the path through `queueId`, `meetingId` and `topLevelName`, and accept a change
    only for the transcript hash the page read. A stale `request` on stopping a transcription is refused, never taken
    as absent.
  - **Background upgrade of older meetings (#553).** One meeting at a time, under the update's queue; failures counted
    in `.situation-board/legacy-meeting-upgrades.json` under a lock, and given up after three. The ledger's key
    pattern matches every update and meeting id the app makes.
  - **Desktop (#544).** `gtd:recording-quiet` checks the sender frame like the other bridge calls and parses its value.
- **API probe of the new and changed routes:** 17,640 hostile requests against a built server on the demo workspace
  with a real queued meeting and recording (type confusion, traversal in plain and encoded forms, NUL, `__proto__` and
  `constructor`, 3,000-character and Unicode values, malformed JSON, repeated and nested query values) to
  `review-speakers`, both `lines` routes, `transcriptions` (POST with `only`, DELETE with `request`),
  `voice-recordings`, `voiceprints/suggestions/*` with every source kind, `voiceprints/to-learn`, the transcription
  settings and the workspace file route: **no 5xx, no crash, nothing written outside the workspace, no prototype
  pollution**; 11,131 `400`, 6,400 `404`, 105 `429` (the API rate limit doing its job), 4 `2xx`.
- **Upgrade:** a workspace with the 1.1.0 versions of the changed app files (`context-update.schema.json`,
  `gtd-context-analyze.md`, recorded as installed) gets both updated by `gtd upgrade`; edited copies are kept with a
  `.new` beside them. The agent instructions changed the same way for Claude Code, Codex and Copilot. Meetings kept
  before meeting folders are upgraded by the background job (#553), covered by its tests.
- **UI:** the browser page matrix (all routed pages at 390/768/1280 px, light and dark, names, labels, contrast,
  keyboard, language changes): **886 checks passed, no baseline changed**.

## Validation

- Build passed. Complete `npm test` passed on Node 26.15.0, macOS arm64: **1,406 tests** (1,395 pass, 11 skipped
  without their model or GPU fixtures), all UI suites including the new DOM tests (#556), desktop tests and the
  built-package smoke checks. Node 20, 22 and 24 are covered by CI; the fixed test file also ran on Node 20.19.0.
- Lint: **0 errors, 34 warnings** (36 in 1.1.0).
- `npm run test:visual`: passed (Playwright 1.66.0, installed with `--no-save`).
- Audits: production and full root **zero advisories**. The desktop build tools still report **eleven moderate**
  entries (minimatch and glob in `electron-builder`, as in 1.1.0), no high or critical, so the blocking desktop audit
  passes.

## Bundle size

The production entry chunk is **779 KB minified / 229 KB gzip** in 44 chunks (710 / 210 KB in the 1.1.0 review). This
release adds 69 KB (19 KB gzip) to what the first page loads: the voice and speaker screens and their messages in four
languages. No change needed; routes still load on demand.

## Remaining risks

- **Real recordings.** Speaker detection, Find speakers again and remembering voices ran on the test fixtures and in
  CI's real-model job, not on a long real meeting here.
- **Recordings kept for voices and git.** `meetings/` is ignored by the workspace's `.gitignore`, but an update's
  `materials/` is not. While an update waits for review, a recording kept for voices sits there, and a user who stages
  it by hand commits it to their history, where removing the file later does not reach. The dashboard never stages or
  commits by itself. A later release could ignore such recordings, or warn before staging one.
- **Node 20** (see ora above): end of life, still declared, works today.
- The eleven moderate desktop advisories are in build tools only and wait for `electron-builder` updates.

## Follow-up on `release/regression-1.2.0`

The follow-up started from `8b4d9b6`. The findings below were reproduced in disposable workspaces.
The original review above describes the earlier build.

| Area | Reproduction and change | Regression coverage |
| --- | --- | --- |
| Task storage | Linked task directories and metadata could lead task operations outside the intended folder. Task reads and writes now check the workspace path, listing skips linked metadata, and the optional command uses exclusive creation. Cleanup reports a failed plan if it cannot read a task root. | `task-create.test.ts`, `system-cleanup.test.ts` |
| Archiving | A parse failure after moving a task removed it from the board. The service now reads and backs up the file before moving it and attempts to move the folder back on write failure. | `task-create.test.ts`, `archive-deliverable-paths.test.ts` |
| Task edits | A full save could retain a removed person's reference in a later execution package. A malformed edit could also clear identity fields or bypass an intended version check. Saves synchronize the people and their references and reject empty edits and malformed versions. | `task-create.test.ts`, `scripts/smoke-test.mjs` |
| Routine history | Clearing a scheduled task's routine in an edit and cloning the workspace without local receipts created a duplicate on startup. Edits now preserve both the routine and its occurrence. | `routines.test.ts` |
| Task IDs and search | A backup directory could advance the counter beyond the four-digit schema. The allocator now counts complete IDs and reports exhaustion with HTTP 409. A numeric YAML description no longer hides matches in the body. | `task-create.test.ts` |
| Name checks | A partial closing tag inside a script exposed the rest of the script to the prose checker. Matching the complete tag and blanking whole lines keeps the original line numbers and UTF-16 offsets. | `name-check.test.ts` |
| Audio retention | Sweeping one workspace delayed cleanup in the next by up to ten minutes. Changing workspaces now permits an immediate sweep. The expiry check for playback was already independent of cleanup. | `meeting-voice-recordings.test.ts` |
| Dashboard data | The previous response could appear while loading a different URL or after a failed workspace change. A late refresh could cancel the new request. The API hook now binds each response and refresh to its URL and workspace argument. Transcript reads also track the expected digest and attempt. | `requests.dom.test.tsx` |
| Retention prompt | A second cleanup request left a stale warning after enabling transcripts. On a phone, the buttons squeezed the explanation to a few letters per line. The prompt now uses the page's current choice and puts the actions below the text. | `scripts/voiceprint-ui-check.mjs` |
| Browser checks | Outdated accessible names and two matching import actions stopped the release script. It now uses the created task's actual title and selects the intended import action. | `scripts/release-browser-check.mjs` |
| Test shutdown | Two browser scripts failed with `ENOTEMPTY` after successful assertions. The browser and smoke scripts now wait for the server to exit and retry transient errors when removing their disposable workspace. | `scripts/visual-check.mjs`, `scripts/voiceprint-ui-check.mjs`, `scripts/smoke-test.mjs` |
| npm package | A local build included eight obsolete Kaizen route and service files left in `server/dist`. The server build now clears its output before compiling. CI puts a stale module there and checks that it stays out of the tarball. | `.github/workflows/ci.yml` |

### Performance and scope

A local Node 22 comparison of `TaskService.listTasks()` on 1,000 small fictional Markdown tasks gave
a median of **56 ms before and 22 ms after** over seven warm runs per build, following two warm-ups.
Reads now share the meeting list's bounded mapper, with eight concurrent reads and stable order for
equal priorities. Saving also reads the task once for both the version check and its body. This sample
measures service time on one Mac, excluding the network, rendering and cold disk access.

The name check and DOCX scaling tests exceeded their timing limits when running several Node suites
and builds simultaneously. The HTML check was allocating a match per character to mask markup.
For a 2 MiB HTML sample of repeated unclosed script tags, the median time to extract and check the
blank output fell from **79 ms to 15 ms** after one warm-up and seven measured runs per build, alternating
which build ran first. This benchmark exercises `proseOf` and a check of the resulting string,
excluding the rest of the name checker.
Both test files passed together in isolation. The DOCX code and all timing limits are unchanged.

A task lock coordinates participating writers. An external editor can still change a file between
the read and replacement. An interrupted archive can still require recovery between the folder move
and the metadata write. The release still uses four-digit yearly task IDs, with a maximum of 9,999.
The dashboard hook isolates workspaces when the caller supplies the workspace argument.

### Follow-up validation

- **Node 22.24.0 on macOS arm64** passed all 1,354 server tests, including the eleven model and GPU
  cases with English and Japanese audio. The UI, desktop, design, architecture and end-to-end suites
  also passed. The smoke script reported 237 passing checks.
- **Node 24.24.0 and 20.19.0** ran the standard suite without the speech fixtures. The server passed
  1,343 tests on Node 24 and 1,341 on Node 20. Both skipped the eleven model cases. Node 20 also
  skipped two SQLite cases and reported engine warnings during installation. The release matrix
  used separate clean installs. The scaling checks passed when the server suites ran in sequence.
- **Chromium** passed 886 visual checks with the existing baselines, 13 release flow checks and six
  voice UI scenarios across 390, 768 and 1280 px in both themes. These included keyboard navigation,
  focus restoration and saving transcript retention. The voice UI scenarios simulate API responses.
- **Packaging** produced 857 npm files. All matched the clean build byte for byte. A local offline
  install of the tarball with lifecycle scripts disabled created a workspace through the CLI and
  served the dashboard, health endpoint and task list. The ad-hoc signed macOS arm64 application
  passed 15 smoke checks with the native helper, speech model and bundled Git.
- **Dependencies and lint** passed the blocking audit and lint checks. The full root audit and both
  production audits reported zero vulnerabilities. The desktop build dependencies still have eleven
  moderate entries. The proposed forced downgrade of `electron-builder` was left out. ESLint reported
  34 warnings and no errors.

The version remains 1.1.0 pending the maintainer's release step. This local pass did not exercise the
Windows or Linux runners, distribution signing or notarization. No tag or package was published.
