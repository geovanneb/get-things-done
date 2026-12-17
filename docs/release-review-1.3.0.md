# Release regression review: 1.3.0, 17 December 2026

Reviewed `main` at `0e3327c` (everything since `v1.2.0`: #565, #566, #570, #571, #572, #574, #576) as the candidate
for 1.3.0, with fixes and the version change on `release/1.3.0`. All fixtures were disposable workspaces with fictional
content and an isolated HOME directory; `~/.gtd/config.json` was compared before and after and did not change.

## Findings and fixes

| Finding | Effect | Fix and regression |
| --- | --- | --- |
| A relearn pass scanned every meeting even when no voice needed relearning (#571) | The pass runs a minute after every start and again, at most every five minutes, whenever transcription models or settings change (a download reports progress through the same event). It hashed the transcript of every queued and kept meeting where an unremembered stakeholder is named, only to find no voice of an earlier model. Its own comment said such a pass "only lists the remembered voices" | `relearnStale` now decides from the voice prints alone first and returns before it reads the queue or any meeting. New test in `voiceprints.test.ts` ("a relearn pass with no voice of an earlier speaker model reads no meeting"): **fails before, passes after** |
| `docs/api.md` missed the new fields of #571 | `again` on each Voices to learn item, the `remember_again` list in `GET /api/voiceprints/to-learn`, and `speakers.outdated` in `GET /api/transcription` were not described | Described as `service.ts` and `transcriptionModels.ts` return them |
| semver 5.7.2, 6.3.1 and 7.8.5 (GHSA-rfgr-cjwv-66j6, moderate, published on 15 December 2026, after the 1.2.0 review) | A slow, quadratic parse of a crafted version *range*: denial of service only, for code that parses untrusted ranges. At the root it is only in ESLint's Babel; in `desktop/` in the build tools, and in `electron-updater`, which ships inside the app. Moderate, so no CI audit blocked it; Dependabot's update for `desktop/` failed | Lockfiles only, no `package.json` range changed: semver 6.3.2 at the root (3 lines, the root audit is back to **zero**), and 5.7.3, 6.3.2 and 7.8.6 for the copies `desktop/` can update (18 lines). `electron-updater` 6.8.11 (its latest) and `app-builder-lib` pin `~7.7.3`, and no 7.7.x is patched, so their copies stay at 7.7.4 until they move. **Not forced with `overrides`**: the updater compares version numbers from this project's own update feed, never a range from anyone else |
| The macOS screenshot baselines of the design-system page were not updated with #576 | `npm run test:visual` failed three checks on a Mac (`design-system` at 390 light, 1280 light and 1280 dark, "100% of pixels changed"). CI has no Linux baselines, so it never compared them. The page is 91 px taller: the showcase gained the type-to-find **Owner** field, and nothing else moved | The three baselines replaced with this run's screenshots after comparing them: identical above the new field (anti-aliasing only), the new field, then the same page shifted down. The other baselines are untouched |
| A comment of #576 used a Japanese personal name that is not in the demo seed | Code comments must use fictional data only | `optionSearch.ts` now uses the demo seed's Hana Sato. Older test files still use the same name (`meetingAction.test.ts`, `recordDoubts.test.ts`, `transcript.test.ts`); left as they are for the maintainer to check |
| More production dependencies declare Node 22 or later; this package declares `>=20.19.0` | helmet 9.0.0 (#566) joins ora 10, chalk 6 and `@inquirer/*`: `npm install` on Node 20 prints `EBADENGINE` warnings. The app runs: CI's Node 20.19.0 job passes the build, the tests and the smoke checks. helmet 9's breaking changes (directive values, HSTS `max-age`, an empty Referrer-Policy) do not touch this app's configuration, and the served CSP is the same as in 1.2.0 | **Decision, not a fix** (as in 1.2.0): Node 20 reached end of life on 30 April 2026. 1.3.0 keeps `>=20.19.0` and the changelog says Node 22 or newer is recommended. Moving `engines` to Node 22 drops a supported runtime, so it belongs in its own release note |

## Coverage

- **Source review of the changes since 1.2.0**, with the risky parts first:
  - **New speaker model and relearning (#571).** The embedding file is pinned by commit, size and SHA-256 and
    checked by the app's downloader. `outdated` reads only the model's own `installed.json`. Prints of the earlier
    model are never used for suggestions (`known` filters by model hash), are listed under Voices to learn, and are
    remembered again only through `remember`, with all its checks (the naming, the transcript hash, the recording
    hash, the source lock), from recordings where the user named that person, keeping the consent given. A former
    stakeholder's voice is never relearned. One pass at a time; timers are unref'd and stopped with the server.
  - **Thresholds (#571).** `SAME_SPEAKER` 0.85, `JOIN_SIMILAR` 0.65 and `EXPECTED_JOIN` 0.55 come with their
    measurements in the source; the voice matching rules are unchanged.
  - **GPU engine and sleep (#572).** Time is counted in steps of at most `AWAKE_STEP_MS` (5 s) per check, so a long
    sleep counts as one step; a stalled helper still times out because checks come at least once a second.
  - **Claude Code on macOS (#570).** The terminal is reached by its own name from `tty` of standard error, quoted;
    `/dev/tty` and plain input stay as fallbacks.
  - **Untested GPU model (#574).** `untestedGpu` only changes a message, never which model runs.
  - **Type-to-find picker (#576).** `SearchSelect` is a shared component, documented in `docs/design-system.md` and the
    showcase. Escape closes only its list inside a dialog, keys of a Japanese input method are left to it, and the
    pinned **Not named yet** is never highlighted by typing, so Enter never clears a name.
  - **Dependencies (#565, #566).** sherpa-onnx-node 2.0.4 broke speaker detection with the earlier model in the 1.2.0
    review; with the new model it passes the real-model checks (below). helmet 9: see above.
- **No new routes, no changes to `templates/`, the CLI or the desktop shell**, so no workspace upgrade step and no new
  bridge call to check. The API only gained optional fields.

## Validation

- Build passed. Complete `npm test` passed on Node 26.15.0, macOS arm64: **1,359 server tests** (1,348 pass, 11
  skipped without their model or GPU fixtures), every UI suite with the
  DOM tests of #576, the desktop tests, and the built-package smoke checks. Node 20, 22 and 24 are covered by CI.
- **Real model, on this Mac:** SenseVoice and the new speaker model, downloaded and checked byte for byte by the app's
  own downloader, with the two pinned sample recordings: **5 pass, 2 skipped** (both need Whisper, as in CI). "Two
  voices are told apart" and "a remembered voice is suggested again", the checks sherpa-onnx-node 2.0.4 failed with the
  earlier model in the 1.2.0 review, pass. CI's real-model job passes on Linux too.
- Lint: **0 errors, 34 warnings** (as in 1.2.0). Design checks: 267 files OK.
- Audits: root production and full **zero advisories**; the blocking desktop audit passes (no high or critical).
- **Browser:** `npm run test:visual` (Playwright 1.66.0, installed with `--no-save`) **886 checks passed** after the
  three intended baseline updates; the release flow check **13/13** on a seeded demo workspace; the voice UI check
  **6/6**. The type-to-find picker of #576, in Chromium on the design-system page, keyboard only, at 390, 768 and
  1280 px in light and dark: **84/84** (Down opens every choice; typing a role finds the person; the pinned choice is
  never highlighted; Enter takes the highlighted person, does nothing when nothing matches; Escape keeps the choice; Tab
  closes; no sideways scroll; no page errors).
- **Packaging:** the npm tarball holds **862 files** (857 in 1.2.0: the relearn module and UI chunks). Installed offline
  into a separate prefix with lifecycle scripts disabled, it created a workspace through the CLI and served the
  dashboard, `/health`, the task list and the new fields, with the same CSP as 1.2.0 under helmet 9. The ad-hoc signed
  macOS arm64 app built at 1.3.0 passed its **13** packaged smoke checks, the speech engine (2.0.4) and GPU engine
  loading inside the app and bundled Git included.

## Remaining risks

- **Real recordings.** The new speaker model and its thresholds were measured on public data (AMI, VoxConverse, JVNV)
  in #571 and ran here on the test fixtures, not on a long real meeting.
- **Relearning cost.** While any voice of the earlier model is left, a pass still reads every meeting once. It runs at
  most every five minutes, and a voice with no kept recording stays until that person is named again in a meeting or the
  voice is forgotten.
- **Node 20** (see above): end of life, still declared, works today.
- The thirteen moderate desktop advisories (eleven in 1.2.0, plus the entries for semver and for `electron-updater`,
  which pins it) are in build tools and in the updater's pinned semver (see above); none is high or critical, and they
  wait for upstream updates.

The version is 1.3.0 on this branch. This local pass did not exercise the Windows or Linux runners, distribution
signing or notarization. No tag or package was published.
