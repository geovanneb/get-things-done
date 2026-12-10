# Release regression review — 1.1.0, 10 December 2026

Reviewed `main` at `b7d351f` (everything since `v1.0.1`: #518, #519, #520, #523, #524, #525, #526, #527, #528) as
the candidate for 1.1.0, with fixes on `docs/release-review-1.1` and in Dependabot's #516 and #521. All fixtures were disposable workspaces with
fictional content (the demo seed) and an isolated HOME directory; `~/.gtd/config.json` was compared before and after.

## Findings and fixes

| Finding | Effect | Fix and regression |
| --- | --- | --- |
| `cross-spawn` 7.0.6 in the root development tree, through ESLint. 1.0.1 updated it in the desktop build tools only (#514) | `npm audit` reports one critical advisory (three Windows command and argument injections: [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh), [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f)). It runs only when the code is linted on a developer's computer: not in the `npm` package or the desktop app, and the production audit CI blocks on was clean | Dependabot's #516 makes exactly this change, so it is merged before the release instead of a second copy: `package-lock.json` only, 7.1.2, which ESLint's `^7.0.6` allows (6 changed lines, no other entry moved). Applied locally, `npm audit` found 0 vulnerabilities and ESLint passed. #516's one red job (the Intel Mac installer build, 2 December) cannot come from a development-only lockfile line, and `main` built it since: rebase #516 and let CI run again |
| `docs/api.md` did not describe naming the speakers of a reviewed meeting's original transcripts (#520) | `PUT /api/meetings/:id/versions/:version/speakers` was documented for Transcribe again versions only, and `originals` in the meeting's detail not at all | The row now describes `recording`, `originals[]` and the status codes, as the route and `meetingVersions.ts` answer them |

## Coverage

- **Source review of the changes since 1.0.1**, with the security boundaries first:
  - **Open Claude Code in this folder (#524).** The terminal routes take no path or program from the request: the
    folder is the server's open workspace and the program the one the dashboard starts. Every path is one quoted
    literal (POSIX `'…'`, PowerShell `'…'` with every kind of quote doubled); the copied command reaches the user's
    shell as plain words and base64 only. Variable values are never written. On Windows `cmd.exe` and
    `powershell.exe` come from a checked `%SystemRoot%` and start in `System32`. The macOS script is in a `700`
    folder, created with `wx`, and removes itself. A second click within 3 seconds is refused. Express 5 passes the
    async route's errors with their status to the error handler. The **Get Claude Code** link accepts only `https`
    without credentials, else the built-in page.
  - **Speakers after review (#520, #523).** The handoff file is read without following links, size-capped and parsed
    field by field; folder entries are written only for transcripts and audio copied with their recorded hashes, and
    stretches only for audio of the very same bytes with a known length. Naming runs under the meeting's lock and
    accepts only labels the verified transcript has.
  - **Assistant accounts (#518, #528).** `rename` takes a folder only from the listed ones, a name of at most 40
    characters without control characters, and changes only that name in `~/.gtd/config.json`; fields this version
    does not know are kept.
  - **Settings (#525, #527, #528).** Layout and wording only; nothing removed. Covered by the browser checks below.
- **API probe of the new routes:** 2,536 hostile requests against a built server with the rate limit raised (type
  confusion, traversal in plain and encoded forms, NUL, `__proto__`, 3,000-character and Unicode values, malformed
  JSON) to `terminal-command`, `open-terminal` (invalid bodies only, so no window opened), the account `name` route
  and the speakers route with `recording`: **no 5xx, no crash, nothing written outside the workspace**; 1,333 `400`,
  1,191 `404`, 12 `200`. The demo seed has no reviewed meetings, so the speakers route was exercised up to its
  checks; its write path is covered by `meeting-original-speakers.test.ts` (15 cases) and `voiceprints.test.ts`.
- **Upgrade:** no template, scaffold, CLI or desktop shell change since 1.0.1; `gtd upgrade` on a fresh workspace
  reports nothing to change. `meeting.json` gains an optional `originals` on the reviewed version; meetings reviewed
  before have none and start from the names their update recorded.
- **UI:** the browser page matrix (all routed pages at 390/768/1280 px, light and dark, names, labels, contrast,
  keyboard, language changes): **885 checks passed, no baseline changed**.

## Validation

- Build passed. Complete `npm test` passed on Node 26.13.0, macOS arm64: **1,150 server tests** (1,139 pass, 11
  skipped without their model or GPU fixtures), all UI suites, desktop tests and the built-package smoke checks.
  Also passed whole on Node 22.23.4 and 24.22.2 (same counts). Node 20.19.0 is covered by CI only.
- Lint: **0 errors, 36 warnings**, the same as 1.0.0.
- `npm run test:visual`: passed (Playwright 1.65.1, cached Chromium).
- Audits: production **zero advisories**; full root **zero** with #516. The desktop build tools report **eleven
  moderate** entries (minimatch and glob in `electron-builder`; six in November), no high or critical, so the
  blocking desktop audit passes.

## Bundle size

The production entry chunk is **710 KB minified / 210 KB gzip** (412 / 124 KB in the 1.0.0 review). Measured again
from clean builds: 1.0.0 410 KB in 52 chunks, 1.0.1 682 KB, this release 710 KB in 41 chunks. The jump came with
Vite 8.4.0 (#513, in 1.0.1), which folds shared chunks that the first page loads anyway (`Button`, `Input`,
`LanguageProvider`, `store`, `styles` and seven more) into the entry. **What the first page downloads did not grow:**
1.0.0 loaded 685 KB (208 KB gzip) in 12 files before the first paint, this release 710 KB (210 KB gzip) in one. This
release itself adds 28 KB (7 KB gzip). No change needed; routes still load on demand.

## Remaining risks

- **Open Claude Code in this folder** was not opened for real in this review (it would open a terminal window on the
  reviewer's computer); its plan, scripts, quoting and every platform's launch are covered by
  `assistant-terminal.test.ts` (518 lines) with a fake opener. Windows and Linux terminals are covered by those
  tests only, not by a manual session.
- Naming a reviewed meeting's speakers was not exercised on a real recording here; it depends on a digest made with
  this version for the stretches (older meetings need **Transcribe again** to remember a voice, as the changelog says).
- The eleven moderate desktop advisories are in build tools only and wait for `electron-builder` updates.
