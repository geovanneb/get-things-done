# Release regression review — 1.0.0, 29 November 2026

Reviewed `main` at `5918221` (everything since `v0.19.0`: #504, #506, #507, #508) as the candidate for the first stable
release, with fixes on `fix/release-regression-1.0`. Beyond the changes since 0.19.0, this pass exercised the whole API,
workspace upgrades from an old version, shutdown, and a large workspace. All fixtures were disposable workspaces with
fictional content (the demo seed) and isolated HOME directories.

## Findings and fixes

| Finding | Effect | Fix and regression |
| --- | --- | --- |
| The file watcher watched each folder on its own; on macOS closing those watches is synchronous and rebuilds libuv's FSEvents stream each time | With a few thousand tasks the dashboard stopped answering: a 5,014-task workspace (26,766 folders) used a full CPU core and 5.3 GB and answered no request for 5 minutes. Closing the watcher of 900 folders blocked the server for about 20 s, so switching workspaces froze it and quitting could take minutes | macOS and Windows use one recursive watch of the system per tree, plus one per folder linked into the workspace (found on start and when something is added, with the existing loop check). Linux keeps chokidar. The same filters and debounce apply; add, change and unlink are decided once the file is quiet. Tests cover each event type, ignored files, a link made and removed while running, and stopping a 2,000-folder workspace in under 1 s (21,310 ms with chokidar on the same machine, 0 ms now). The 8 existing link-loop, unreadable-folder and linked-folder tests pass on the new watcher. A new CI job runs the watcher tests on macOS and Windows, which CI did not test before |
| Shutdown closed the file watcher before stopping runs, chats and transcription | On macOS the close blocked the process, so the runner's own shutdown and even the forced-exit timer could not run: `gtd stop` (12 s grace) or the desktop app ended the server before a run's record was saved and its processes were ended | `close()` stops runs, chats, transcription, the device inbox, sign-in and HTTP first, and the watcher last; `close({ exiting: true })`, used by the server entry and the desktop host, leaves the watcher to the exit. A test checks the order and the exiting case, and failed before the fix. Measured on the demo workspace a clean stop went from about 2 s to 3 ms; on the 5,014-task workspace from killed after the grace period to 5 ms |
| `gtd init -d <file>` | A raw `ENOTDIR` after the setup had started | Refused before anything is written, with "is a file, not a folder". Smoke check added |

## Coverage

- **API fuzzing:** every route of the 248 registered except those that start AI tools, download models, open
  windows or install updates (214 routes), with hostile path parameters (traversal in plain and encoded forms, NUL,
  `.git`, `__proto__`, a symlink to a folder outside the workspace, absolute paths, 3,000-character and Unicode
  names), hostile bodies (every field each router and service reads, with wrong types, 200,000-character strings,
  front matter injection, prototype-pollution keys) and malformed JSON and form bodies. Run against a scratch build
  with the rate limit raised so that no request was throttled: **247,087 requests, no 5xx response, no crash, no file
  read or written outside the workspace, no polluted prototype**. Repeated on the fixed build with the same result
  (247,100 requests), and that server then exited at once. In both runs one `DELETE /api/devices/:id` right after
  a heavy route got no answer on the fuzzer's reused connection; on its own every body and id answered in 1–22 ms
  and the server logged each, so it is counted as the client's connection, not a server fault.
- **Changes since 0.19.0:** source review of assistant accounts (#506): sign-in links limited to each maker's own
  pages, tools started with their input closed, a computer-wide lock, links refused for account folders, accounts
  checked again at each launch, automatic analysis held until its account is confirmed (recorded once per digest,
  shown with a fix on the Meetings page). The Context count fix (#504) through its suites.
- **Upgrade:** a workspace made and seeded with 0.7.0 (14 active and 148 archived tasks), upgraded with this build:
  all 366 user files byte-identical, 12 app files updated, validation clean, every read endpoint answering.
- **Security boundaries:** loopback binding, Host check against DNS rebinding, exact Origin allowlist, cross-site
  fetch metadata refused, attachments served with `CSP: sandbox` and `nosniff`, desktop links limited to the app's
  origin, http(s) and mailto.
- **CLI:** paths with spaces and Unicode, a non-empty folder (its files kept), a file as the folder, a missing or
  non-workspace folder for `upgrade`, `stop` and `status` without a server, unknown commands.
- **UI:** the browser page matrix (all routed pages at 390/768/1280 px, light and dark, names, labels, contrast,
  keyboard, language changes): 850 checks passed, no baseline changed.

## Validation

- Build passed. Complete `npm test` passed on Node **26.13.0**, **22.23.4** and **24.22.2**, macOS arm64, one at a
  time: each discovers **1,106 server tests** (1,095 pass, 11 skipped without their model or GPU fixtures) and passes
  all UI suites, desktop tests and **1,182 built-package smoke checks**. Node 20.19.0 is covered by CI only.
- Lint: **0 errors, 36 warnings**, the same as `main`.
- `npm run test:visual`: passed (Playwright 1.65.1, cached Chromium).
- Audits: production and full root **zero advisories**. The desktop build tools still report **six moderate**
  entries from minimatch in `electron-builder`, unchanged since the November review; no high or critical.

## Performance sample

Node 26.13.0, local APFS, one process, the fixed build. The demo seed scaled to **5,014 tasks**, 800 context notes
and 100 extra stakeholders (26,766 folders). First call, then the median of the next five. OS caches not cleared.

| Operation | First call | Median of next five |
| --- | ---: | ---: |
| List tasks (4.2 MB of JSON) | 332 ms | 277 ms |
| Search | 299 ms | 302 ms |
| Situation | 1,131 ms | 1,141 ms |
| Insights | 569 ms | 335 ms |
| Agent activity | 502 ms | 495 ms |
| Validation count | 906 ms | 887 ms |
| Context (800 notes) | 39 ms | 34 ms |

- Server start 206 ms; 20 parallel task lists 2.4 s; a file change reaches the live stream in 363 ms.
- Switching away from this workspace: 31 ms, the longest health check meanwhile 4 ms (before: the server froze).
- Server memory 521 MB with this workspace (before: 5.3 GB and no answer).
- The production entry chunk is **412 KB minified / 124 KB gzip** (385 / 116 KB in November).

Situation and validation grow linearly and take about a second at 5,000 active tasks; they are acceptable for 1.0
and the first places to optimise if workspaces of that size become common.

## Remaining risks

- The recursive watcher is new on macOS and Windows. macOS ran the complete suite and the large-workspace sample;
  Windows is covered by the new CI job only, not by a manual session. Network drives and very deep link chains were
  not tried. At most 200 linked folders are followed.
- A file's add or change is decided by whether this watcher has reported it and when it was made; the dashboard only
  uses the path, so a misread type would not change what is shown.
- The local workspace owner remains trusted. Path checks do not exclude a folder swapped between check and use.
  Atomic replacement does not prevent lost updates between processes.
- Not certified by this pass: live signed-in Claude/Codex/Copilot sessions, sign-in from the app against the real
  services, microphone and system audio, real transcription accuracy, Electron packaging and signing, Windows and
  Linux by hand, screen readers and 200% zoom.

This is a broad automated regression run with focused source review. It is not proof that every feature and platform
is free of defects.
