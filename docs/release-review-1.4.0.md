# Release regression review: 1.4.0, 21 December 2026

Reviewed `main` at `3cc21fe` (everything since `v1.3.0`: #579, #580, #583, #584, #586 to #607) as the candidate for
1.4.0, with fixes and the version change on `release/1.4.0`. Everything since 1.3.0 adds new features (`feat`), so the
version is a minor one. All fixtures were disposable workspaces with fictional content and an isolated HOME directory;
`~/.gtd/config.json` was compared before and after and did not change.

## Findings and fixes

| Finding | Effect | Fix and regression |
| --- | --- | --- |
| The workspace `.gitignore` missed the run state this release adds (#591, #592, #599, #605) | Only `.situation-board/task-owners/` was added (#589). Not ignored: `task-runs/` (one record per task with a process id and a heartbeat, and the copies a rework keeps in `task-runs/previous/`), `task-queue.json`, `run-slot.json` and `run-slot.lock` (rewritten every 10 seconds while a run goes) and `publications/` (the journal and recovery copies of a published draft). In a workspace kept in git, the dashboard's Git changes showed them as changes during and after every background run, and a commit would send one computer's process ids and recovery copies to another | The five entries added to `templates/workspace/gitignore`, next to the folders like them. The file is one of the app's own, so the dashboard brings it up to date when it opens a workspace (or `gtd upgrade`); a `.gitignore` the user changed is kept and listed in **Settings > Instruction updates**. New test `workspace-gitignore.test.ts` asks `git check-ignore` about each path, using the path helpers of the modules that write them where they exist: **fails before, passes after**. The workspace's own files (a task, `reserved-ids.json`) are still not ignored |
| `docs/api.md` missed three routes | `GET /api/tasks/:id/run` (the run, `eligible`, `draftOnly`, `draft`, `recovery`), `POST /api/tasks/:id/run/cancel` and `GET /api/tasks/:id/progress` were not described | Described as `routes/tasks.ts`, `taskRunner.ts` and `taskService.workProgress` return them |
| The changelog's Unreleased section held only #595 | The other 25 changes had no entry | A 1.4.0 section: summary, downloads, upgrade notes (the new skill, the instruction line, the `.gitignore`, `task_owned`, nothing on Windows yet), Added, Changed and Fixed with PR numbers. README "New in 1.4", user guide version |

Checked and **by design**, not changed: the board's "Team review" badge shows only while a review is `open` in Claude, not
while a deck is only prepared (`BoardView.tsx` filters on `open`, as #583 describes). A review keeps a copy of the deck
(`brainstorm/<round>/source/deck.pptx`) inside the task's folder, so a workspace kept in git commits it: it is the
baseline feedback is compared with.

## Coverage

- **Source review of the changes since 1.3.0**, with the risky parts first:
  - **Untrusted Office input (#579).** `zipReader.ts` checks the whole package once (directory and local headers
    agree, entries inside the file, before the directory and not overlapping, no ZIP64, no split archives), unpacks
    one entry at a time within a byte limit and checks its CRC-32; no entry name is ever used as a path.
    `xmlTree.ts` refuses a DOCTYPE and entities beyond the five, needs declared namespaces, and caps depth, elements
    and declarations. `pptxSlides.ts` caps members, part and total size, slides, pictures, items per slide and output.
    Fonts reach CSS only from an allow-list; pictures are named `img-NN.<type>` from their bytes. Text is escaped.
  - **Team review files (#579, #583).** The caller sends only IDs (both checked by pattern); the deck must be the
    deliverable's own file inside the task's folder with no link on the way; each conversion claims a new folder with
    an exclusive `mkdir`, writes every file with `wx`, and writes its record last, so a failed conversion leaves no
    review. Launching Claude Code for a review checks the task, the deliverable and the review state on disk first.
  - **Background runs (#588, #589, #591, #592, #593, #597, #599, #600).** The task is claimed under its lock before
    launch; the slot is one lease per workspace, whose holder is probed and never signalled; a run's result is decided
    from the files; any refused step keeps it from success; the run record holds ids, states, times and fixed codes
    only. Stop now waits for the whole process group.
  - **Drafts and publication (#601, #602, #603, #605, #606).** Drafts are kept in memory only (at most three, one
    hour, a random token compared in constant time). Publishing re-reads the task's inventory under the task's lock,
    creates new files exclusively, keeps the originals and replaces `task.md` last; the remaining race with an outside
    editor is stated in the code and the user guide.
  - **PDF in the desktop app (#604, #607).** Plain text blocks only, escaped into one fixed template with a CSP of
    `default-src 'none'`; a sandboxed view with JavaScript off, a fresh partition, no preload, every other request
    cancelled, navigation and windows refused, a 15 s limit and an 8 MB cap. Only the app's own server process can ask.
  - **Routes.** Refusals of the new routes carry fixed codes; an error's text, which may name a path, never reaches the
    page.
- **Templates.** The `gtd-brainstorm` skill ships for Claude Code and, as an Agent Skill, for Codex and Copilot, whose
  instructions say it needs Claude Code; the instruction line changed in all three together.
- **Fictional data.** New code, tests and scripts use the demo seed's people and organization, or names made up to test
  long text.

## Validation

- Build passed. Complete `npm test` passed on Node 26.15.1, macOS arm64, before and after the fixes: **1,513 server
  tests** after (1,502 pass, 11 skipped without their model or GPU fixtures; 1,512 before, the new regression being the
  difference), every UI suite, the desktop tests and the built-package smoke checks. Node 20, 22 and 24 are covered by
  CI.
- Lint: **0 errors, 34 warnings** (as in 1.3.0). Design checks pass.
- Audits: root production and full **zero advisories**; the blocking desktop audit passes (13 moderate, no high or
  critical, as in 1.3.0). No dependency changed since 1.3.0.
- **Browser:** `npm run test:visual` **886 checks passed** with no baseline change; the release flow check **13/13** on
  a seeded demo workspace; the speaker popover check of #584 **30/30**. The new screens on the seeded workspace, in
  Chromium at 390, 768 and 1280 px in light and dark, with a fictional two-slide deck converted for team review: the
  deck's team review group (prepared, then open with **Open in Claude** and **Bring back feedback**), reachable with
  Tab; each deliverable's steps; the Assistant panel's reason when a task cannot run in the background (and, for an
  eligible task, that Claude Code is not signed in); the files check on a task in review; the board's "Team review"
  badge once the review is open; no sideways scroll and no page errors anywhere. The conversion wrote the record,
  `source/deck.pptx`, two slides, `deck.json`, `deck.css` and `report.json`, with nothing listed as not converted.
- **Desktop PDF:** `desktop/scripts/check-report-pdf.mjs` in Electron 45.7.0 passed: a report is rendered, a second
  job is refused while one runs, and a job stopped before or during printing gives no PDF.
- **Packaging:** the npm tarball holds **939 files** (862 in 1.3.0: the new services, the skill, UI chunks) and no
  sources or tests. The ad-hoc signed macOS arm64 app built at 1.4.0 passed its **13** packaged smoke checks, the speech
  and GPU engines loading inside the app and bundled Git included; the new workspace it set up has the `gtd-brainstorm`
  skill.

## Remaining risks

- **A real background run.** The runner, the line, rework and drafts were checked with the tests' fake assistant and,
  in the browser, up to the start button: with an isolated HOME, Claude Code is not signed in and the page says so. No
  run with a signed-in Claude Code was made here, because it would use a real account.
- **Team review in Claude.** The conversion ran on a fictional deck; the `gtd-brainstorm` skill was not run against
  Claude's artifact tools.
- **Windows.** Background runs and drafts are refused there by design; this pass did not run the Windows or Linux
  runners, distribution signing or notarization.
- **Node 20** (as in 1.3.0): end of life, still declared, works in CI.
- The thirteen moderate desktop advisories of 1.3.0 are unchanged; none is high or critical.

The version is 1.4.0 on this branch. No tag or package was published.
