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
