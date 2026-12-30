# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/). While the version is `0.x`,
minor versions may include breaking changes.

## [Unreleased]

## [1.4.1] - 2026-12-30

**Security updates for the desktop app.** A maintenance release with no new features and no changes to how the app
works. It updates Electron and the bundled Git, and fixes the open security advisories in the packages used to build and
update the app.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.4.1-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.4.1.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.4.1-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.4.1`, or **Update and restart** in Settings. No schema, agent instruction
or API changes, so your workspace needs no upgrade.

### Security

- **Electron 45.8.2 in the desktop app** (#610), with Chromium 156.0.8078.159, Node.js 24.24.0 and the fixes Electron
  took from Chromium, V8, Skia and PDFium.
- **`semver` in the desktop app's updater.** A crafted version range could make it very slow
  ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6), medium). The updater only compares version
  numbers from this project's own releases, so the risk was low. It now uses the fixed 7.8.6. (#621)
- **Advisories fixed in the tools that build and check the code.** None of these packages ships inside the app you
  install or the `npm` package:
  - `tar` 8.2.3: reading an entry could return other data from memory
    ([GHSA-q6pp-gp3x-fc7h](https://github.com/advisories/GHSA-q6pp-gp3x-fc7h), high), and six more advisories. (#619)
  - `plist` 5: [GHSA-rwwr-mcmf-whxp](https://github.com/advisories/GHSA-rwwr-mcmf-whxp), high. (#617)
  - `minimatch` 11.0.31: [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249),
    [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) and
    [GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr), medium. (#620, #621)

### Changed

- Dependency updates: Git 2.56.1 in the desktop app, through dugite 3.3.4 (#612); React Router 7.18.8, which rejects
  malformed redirect addresses (#614); TypeScript 7.1.2 for the desktop app (#611); Vite 8.4.6 and other tools for
  building and checking the code (#618).
- For contributors: real names of people and clients are now blocked before a commit and in pull requests. Run
  `npm run hooks:install` once per clone ([CONTRIBUTING.md](CONTRIBUTING.md)). (#616)

## [1.4.0] - 2026-12-21

**Tasks run in the background, and decks go to team review.** A task can now run from its page with no terminal
window: Claude Code works on it while you do other things, several tasks wait in line, and the result is checked from
the files before the task counts as done. You can also have the assistant prepare a draft first and decide whether to
publish it. A finished PowerPoint deck can go to team review as a private Claude Slides copy the team comments on, and
the feedback comes back into the deck only after you approve the changes. Each deliverable shows its progress in plain
steps, and a task in review gets a check of its files. Before this release the changes since 1.3.0 went through a
regression review ([docs/release-review-1.4.0.md](docs/release-review-1.4.0.md)).

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.4.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.4.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.4.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.4.0`, or **Update and restart** in Settings. The workspace gains the
`gtd-brainstorm` skill for team review, one line about it in the agent instructions for Claude Code, Codex and Copilot,
and new entries in its `.gitignore` that keep this computer's run records out of git. The dashboard brings these up to
date when it opens a workspace, or run `gtd upgrade`. If you changed your instructions file or `.gitignore`, it is kept:
**Settings > Instruction updates** shows the new version to merge. The API only gained routes and optional fields
([docs/api.md](docs/api.md)); nothing was removed or renamed, but a task that an assistant was asked to work on from the
dashboard now refuses changes from the dashboard (`409`, `task_owned`) until you resume editing. Background runs and
drafts are not available on Windows yet. Node 20 still works, but it reached end of life in April 2026: Node 22 or newer
is recommended.

### Added

- **Run a task in the background** (#591, #592, #593). On the task page, **Start in the background** runs the task with
  the installed Claude Code and no window, under the workspace's own permission rules, while you keep working. The page
  shows the elapsed time, the current step and **Stop**. When it ends, the dashboard checks the files (the task is in
  review, each deliverable has its own new file, there is a new run log, the files check finds nothing) and says the
  result in plain words. This first version runs a task's first run whose deliverables are Markdown or HTML from an
  output template; for anything else the page says why and offers **Run in …** as before. A pending deliverable row can
  start the whole task too. Not on Windows yet.
- **A waiting line for background runs** (#592). Starting a task while another runs puts it in line, with its number
  on the task page and an "In line N" badge on the board. **Remove from the line** and **Pause the line** are on the
  task page. A task that changed since it was added, or that someone else works on, is never started by itself. The
  line pauses itself when a run ends for sign-in, the plan's usage limit or an unconfirmed clean-up, and a dashboard
  that closes does not resume its line after a restart.
- **Update a file in the background after Request changes** (#599). A task back In Progress with one open change
  request and one Markdown or HTML deliverable offers **Update file in the background**. Copies of the previous file
  and of the task file are kept before the run starts.
- **Review a draft before it is saved** (#601, #602, #603, #605, #606). **Prepare draft** lets the assistant prepare the
  files with read-only tools. **Review draft** shows the proposed text, the run log and where the previous version
  goes; **Publish** saves them and moves the task to review, **Discard** drops only the draft. Drafts live in memory
  for at most one hour or until the server stops. A save that is interrupted keeps every file, with recovery copies.
- **PDF drafts in the desktop app** (#604, #607). With the built-in executive document template, the desktop app can
  prepare a first draft as a PDF, rendered in an isolated view with no scripts and no outside resources, and publish
  exactly the bytes you reviewed.
- **Team review of a deck** (#579, #580, #583). A finished `.pptx` deliverable shows **Open for team review**: the
  dashboard converts the deck (positions, text styles, tables, pictures and speaker notes), and Claude Code opens it
  as a private Claude Slides artifact with the new `/gtd-brainstorm` skill. Only you decide who sees it. **Bring back
  feedback** shows every proposed change before the deck changes, and replies to comments are posted only with your OK.
  What the copy cannot show (charts, SmartArt, some fonts) is listed. The board shows a "Team review" badge. Needs
  Claude Code in the workspace.
- **Each deliverable shows its progress** (#586, #600). Not started, In Progress, Draft saved (with when) and Complete,
  from the files on disk only: the dashboard never claims an assistant is working. During a background run a row also
  says when its own file was saved. A task In Progress with no change for 15 minutes says so.
- **A files check when a task reaches review** (#590, #598). In review, the task page describes the saved work in
  plain words, for example "D2: the PDF file is missing" or "1 change request is still open". Read-only and advisory.
  A PDF must end the way a finished PDF does.

### Changed

- **One writer per task** (#589). **Run in Claude Code / Codex / Copilot** on the task page now records that an
  assistant was asked to work on the task, and the dashboard pauses editing it (saves, Request changes, archive,
  attached files) until you choose **Resume editing**. Other tasks stay editable. The board says why a card did not
  move.
- **The Agent Floor shows only what it can see** (#594). An agent works only while a file of its task changed in the
  last 5 minutes, and waits otherwise. Labels say what the file watcher saw ("deliverable file changed"), never "read".

### Fixed

- **A recording no longer ends when the disk is nearly full for a moment.** The server keeps 2 GB of disk free and
  refused a block of audio below that; the page took the refusal as final, so a long meeting on a nearly full disk
  could stop near its end, and had to be finished and transcribed by hand from the Meetings page. The audio now waits
  in the page, the banner asks you to free some space (also while saving), and it is saved once there is room again;
  before the page's half hour of audio runs out, the recording stops and goes on as **Stop and save**. When the server refuses a
  recording for good, the page now tries to finish and queue what was saved, as **Stop and save** would. A part of the
  dashboard that fails to draw, the recording banner included, no longer ends a recording or the menu bar's Stop. (#595)
- A background run that was refused a step it needed (for example a command) no longer counts as a success. (#597)
- Stop and the end of a run now end everything the run started, also a child process that ignored the first stop,
  before the next run may start. (#588)
- The "Who is Speaker N?" box no longer scrolls sideways, buttons with a long name wrap inside their box, and a hint's
  **Use** and **Not them** stay together. (#584)
- On a narrow board column the task ID stays inside its card. (#587)
- On a narrow page the Agent Floor's side panel moves below the floor instead of covering it. (#596)

## [1.3.0] - 2026-12-17

**Better at telling speakers apart, and quicker to name them.** A new speaker model puts less speech under the wrong
person and recognizes the same voice across meetings more surely, including Japanese voices. Voices you remembered
with the earlier model are remembered again by themselves where the recording is still kept. Naming a speaker is now a
matter of typing part of a name, role or organization. This release also fixes a GPU transcription that failed after
the Mac woke from sleep, **Open Claude Code in this folder** on macOS, and a misleading message for a GPU model that
still needs its speed test. Before this release the changes since 1.2.0 went through a regression review
([docs/release-review-1.3.0.md](docs/release-review-1.3.0.md)).

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.3.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.3.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.3.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.3.0`, or **Update and restart** in Settings. Nothing in your workspace
changes: the agent instructions and templates are the same as in 1.2.0, so `gtd upgrade` has nothing to do. If you
tell speakers apart, **Settings > Transcription** offers the new speaker model (28 MB); until it is downloaded,
transcripts have no speakers. The API only gained optional fields ([docs/api.md](docs/api.md)); nothing was removed or
renamed. Node 20 still works, but it reached end of life in April 2026 and `npm` prints an engine warning there:
Node 22 or newer is recommended.

### Changed

- **A better speaker model** (#571). Telling speakers apart now uses 3D-Speaker CAM++ trained on Chinese and English
  speech (28 MB instead of 40 MB, Apache-2.0 like the earlier one). On public test recordings, with the app's own
  speaker steps as they ship now, it put less speech under the wrong person on two- and three-person recordings (2.2%
  instead of 4.8%), about the same on four-person meetings (1.7%), recognized the same person across meetings more
  surely, and made about half the mistakes on Japanese voices. It is faster and needs less memory. **Settings >
  Transcription** offers the download; until then transcripts have no speakers.
- **Remembered voices are remembered again** (#571). A voice is tied to the model that made it, so voices remembered
  with the earlier model are not suggested until they are remembered again with the new one. Nothing is deleted, and no
  one is suggested wrongly meanwhile. Where a meeting still keeps its recording, the app remembers the voice again by
  itself, from the speakers you named, with the consent already given. The others are listed in **Voices to learn** with
  **Remember again**, or are remembered again from the next meeting where you name that person.
- **Naming speakers is quicker** (#576). The person picker beside each speaker finds people as you type: part of a name
  (kanji, romaji, katakana or hiragana), a role or an organization. **Someone else…** takes what you typed as a new
  name.
- The list of speakers above the transcript is open while a speaker is still to be named, so you can listen to each one
  and name them all in one place without scrolling through the transcript. It stays open until you hide it. Naming a
  speaker in the transcript itself works as before. (#576)
- Once a speaker is named with a stakeholder whose voice is not remembered yet, the row asks "Remember their voice?"
  with **Remember voice**, instead of a small button under the picker. Remembering a voice still asks for that person's
  consent first. (#576)
- Dependency updates: helmet 9.0.0 (#566); express-rate-limit, mdast-util-to-markdown, simple-git, react-router-dom and
  sherpa-onnx-node 2.0.4, the speech engine, checked with the new speaker model on real recordings (#565); semver 5.7.3,
  6.3.2 and 7.8.6 in the tools that check the code and build the desktop app, for a moderate advisory
  (GHSA-rfgr-cjwv-66j6).

### Fixed

- A Mac that sleeps in the middle of a GPU transcription (a laptop closed, then opened again) carries on where it
  stopped. Before, the time asleep counted as time spent on the part, so it failed with "The GPU engine took too long on
  a part" as soon as the Mac woke. (#572)
- On macOS, **Open Claude Code in this folder** opens Claude Code ready to answer its questions, such as "trust this
  folder". Before, Claude Code stopped at once with "EINVAL: invalid argument, kqueue", so the problem it was meant to
  fix stayed. (#570)
- A GPU transcription model that has not passed **Test speed** on this computer no longer fails with "The model chosen
  for it is not downloaded" when it is downloaded: the message now says to run Test speed for it in Settings >
  Transcription. Settings no longer marks such a model **Used for transcription**, and points to Test speed instead.
  (#574)

## [1.2.0] - 2026-12-15

**Speakers you can trust, and voices you can remember after the meeting.** Speaker detection now splits one person
into far fewer speakers, and when it still gets something wrong you can fix it where you read: click a speaker in the
transcript to name them, move one line to another speaker, or find the speakers again without a new transcript. Names
given once travel through the digest, the review and the meeting's folder, and you can name speakers while an update
still waits for review. With Recognize known voices on, **Voices to learn** lists people whose voice could still be
remembered, recordings can be kept for a limited time to do it after review, and everything about voices is in its own
part of Settings. A recording that has gone quiet asks whether the meeting has ended. Before this release the changes
since 1.1.0 went through a regression review ([docs/release-review-1.2.0.md](docs/release-review-1.2.0.md)), which
also fixed task storage, task edits and dashboard loading issues.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.2.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.2.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.2.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.2.0`, or **Update and restart** in Settings. The agent instructions for
Claude Code, Codex and Copilot learn to use "sounds like" voice hints as evidence, never as a name, and the context
update schema gains two fields only the dashboard sets. The dashboard brings these up to date when it opens a
workspace, or run `gtd upgrade`. If you changed your instructions file, it is kept: **Settings > Instruction updates**
shows the new version to merge. Meetings kept before meetings had their own folders are upgraded in the background,
one at a time; nothing to do. The API only gained routes and optional fields ([docs/api.md](docs/api.md)); nothing was
removed or renamed. Node 20 still works, but it reached end of life in April 2026 and `npm` may print an engine
warning there: Node 22 or newer is recommended.
### Added

- **Voices to learn** (#549). With Recognize known voices on, a card on the Meetings page (and at the top of Settings >
  Voices) lists people named in recent meetings whose voice is not remembered yet: one row per person, from
  their newest meeting, with **Listen** and **Remember voice** (asking for their consent first, as before). A
  voice learned leaves the list; **Not now** hides a person until a newer meeting of theirs. A voice remembered with too
  little speech to suggest the name offers **Add this meeting to their voice** from meetings named before it (no
  consent asked again), with the seconds still needed. Only meetings whose recording and transcript are still here and
  where the person spoke on their own are listed. New `GET /api/voiceprints/to-learn`.
- **Find speakers again on a reviewed meeting** (#481, #554). When only the speakers of a transcript look wrong, **Find
  speakers again** next to **Transcribe again** keeps the text and only finds who spoke again, which is much faster than
  a new transcript. Every line stays word for word; only the speaker labels change, and the result is a new version
  (with its speakers unnamed) that you choose with **Use this version**. It needs the speaker model and is offered where
  the transcript shown was made on this computer from the kept recording; without the speaker model, or for a recording
  too long for speaker detection, it is shown disabled with the reason. An older dashboard on the same workspace
  transcribes such a request again in full instead.
- **Name a speaker from the transcript** (#547). On a meeting's transcript, a speaker label ("Speaker 3", or the name
  given) is now a button: it opens a small box anchored to it, or a sheet at the bottom on a phone, with that speaker's
  row (who it is, **Listen**, the "Sounds like" suggestion and **Remember voice** with consent). It saves through the
  same checks as the list of speakers, for exactly the recording and transcript shown, and the name appears on every
  line of that speaker. The list of speakers stays, folded to one line such as "3 of 5 speakers named" once the
  transcript can be named this way. Labels stay plain text where names cannot be changed. Works with the keyboard alone:
  Escape closes the box and returns to the label.
- **Name each speaker once** (#542). When you confirm who the speakers are in a meeting record, the reviewed meeting's
  **Names on this transcript** now shows those names too, so you do not name them a second time. It only fills
  speakers with no name yet (a name you gave or removed there stays as you left it), only from a confirmed record or
  a finished correction, and never remembers a voice by itself.
- **Voice suggestions go with the digest** (#542). "Sounds like …" hints from remembered voices that were still open in
  the queue now travel with the meeting, whether the digest was made automatically or by hand: the analysis sees them as
  evidence (never as confirmed names), and the reviewed meeting shows them again with **Use** and **Not them**. A hint
  for a voice you forgot, someone who is no longer a stakeholder, or with Recognize known voices off goes nowhere.
  Settings and the Remember voice dialog say that a digest's assistant sees these hints.
- **Name speakers and remember voices while a digest waits for review** (#561). A meeting held by a context update that
  is not done yet (also while it is analyzed) can have its speakers named on its page, and **Remember voice** works
  there while the update keeps the recording. The names go with the meeting into its own folder when the review is done
  (the page says when meeting text is not kept, so they will not); the meeting record is still confirmed on its own. A
  meeting record's speakers in the update link to **Names on the transcript** when the meeting has recordings to name.
- **Keep recordings for a while to remember voices after review** (#548). With Recognize known voices on, you can choose
  to keep each recording for 14 days after it leaves the queue (asked when you turn recognition on, and once on the
  Meetings page if it was on already). Automatic and manual digests alike then keep the recording with the meeting, so
  **Listen**, **Remember voice** and **Transcribe again** work on the reviewed meeting until the date its page shows,
  with **Remove now**. Afterwards the page says when it was removed; names stay. Turning recognition or the choice off
  removes them all at once, Keep recordings still keeps recordings for good, and a digest without enough disk space goes
  on with the transcript and says which recording was not kept.
- **Older meetings get the meeting tools by themselves** (#553). Meetings whose text was kept before meetings had their
  own folders could not have their speakers named or be transcribed again. The dashboard now upgrades them quietly in
  the background, one at a time: it copies each meeting's own transcripts, notes and recordings into its folder, checked
  against what the review saw, and leaves the update's files and any links to them as they were. While it works, the
  meeting says “Getting this meeting ready for naming speakers and new transcripts…” and reads as before. A file it had
  to leave (changed since review, shared with another meeting, or a recording when the disk is nearly full) says why in
  **Files**. A recording left out for lack of disk space is copied later by itself, once there is room (only while its
  update still keeps recordings). Releasing an update's files says that its meetings keep their own copies. Where an
  older meeting kept no voice timings, its transcript says how to remember voices and offers **Transcribe again** right
  there.
- **Move one line to another speaker** (#560). When speaker detection got just one line wrong, the speaker box opened
  from that line now has **Only this line: move to…**, with the other speakers of the transcript and **New speaker**.
  The line then counts for that speaker everywhere: on the page (with a small "moved" mark and **Restore original
  speaker**), in the names, in what the digest is told about who spoke, and in the voices: the moved line's time is
  never used as the old speaker's voice, and a voice sample that held it is taken again without it (or removed when that
  cannot be done). The transcript file itself never changes; the move is kept next to the names of that exact transcript
  and is refused when the transcript, the line or the moves changed meanwhile, so a second window or a retry never
  undoes another change. Works in the queue (carried into the reviewed meeting), on a reviewed meeting's original
  transcripts and on Transcribe again versions, and nowhere names cannot be changed. While a digest waits for review,
  lines moved in the queue still count, but a line cannot be moved there. An older version of the app opening the same
  workspace forgets moved lines the next time it saves that meeting: the lines go back to the speaker detection gave
  them.

- **A reminder when a recording has gone quiet** (#544). When nobody has spoken for a while during a recording (5
  minutes by default; Off, 3, 5, 10 or 15 in Settings > Notifications), the recording banner asks "Has the meeting
  ended?" with **Stop and save** and **Keep recording**, and asks again at 15 and 30 minutes of quiet, then every 30
  minutes. It never stops the recording by itself. Speech is estimated from sound levels: the computer's sound counts
  too, and steady background noise and typing usually do not. When the dashboard is not in front, a notification asks
  too (in a browser once notifications are allowed, which the recording banner offers once at the first recording with
  **Allow notifications** or **Not now**; in the desktop app with the same two buttons on macOS, and in the menu-bar
  menu).

### Changed

- **Settings > Voices** (#557). Everything about voices now has its own part of Settings: Voices to learn at the top
  when someone is waiting, the Recognize known voices switch, the remembered voices with Forget and Forget all, and in
  plain words what is kept and where (the folder folded away). It opens directly at `/settings/voices`, from **Manage
  voices** on the Meetings page's Voices to learn card and from a stakeholder's Voice section (in every state). Settings
  > Transcription keeps the speaker model and Tell speakers apart and points there; when either is missing, Settings >
  Voices and Remember voice say which one and where. Settings links now also work as `/settings/<part>` for
  `assistant-accounts`, `transcription`, `speakers`, `voices`, `updates`, `advanced` and `workspace-checks` (`#part`
  links keep working): the part stays in view while the cards above it load, and the keyboard moves there.
- Dependency updates: Electron 45.7.0 in the desktop app, with Chromium and V8 security fixes from upstream (#563);
  date-fns 4.4.0 (#349) and ora 10.0.0 (#509) in the app; ESLint, Prettier, Vite 8.4.2 and other tools for checking and
  building the code (#350, #564).

### Fixed

- Removing the last stakeholder from a task also removes their reference from future execution packages.
  A task with unreadable Markdown stays in its active folder when archiving fails. (#567)
- Editing a scheduled task preserves its routine and occurrence. A fresh clone without local receipts can
  recognise the existing task and skip creating a duplicate. (#567)
- The task list reads files in small batches. A backup folder no longer consumes task IDs, and a numeric
  description in Markdown no longer hides search results from the task body. (#567)
- Name checks skip large embedded HTML blocks faster and ignore script content after a partial closing tag. (#567)
- Task operations refuse linked task paths. Invalid version fields and empty edits no longer change the saved task.
  (#567)
- Switching workspaces no longer delays cleanup of expired recordings. The Meetings page updates its retention
  warning when you enable transcripts and keeps the explanation readable on a phone. (#567)
- Switching files clears the previous response immediately, including when the next request fails. (#567)
- **Far fewer speakers in a transcript** (#481, #545). Speaker detection split one person into many speakers, so a
  two-person meeting could show dozens of labels, most holding a single word. Parts of a recording that sound like the
  same person are now joined under one label, and a voice heard only briefly usually gets no label of its own (a guest
  who says very little may be left unlabeled too). On six public four-person test meetings, scoring who spoke when,
  labels went from 25.5 to 4.0 per meeting; speech under the wrong person stayed at 2.1%, speech with no label went
  from 4.1% to 6.0%. Two parts that overlap but sound the same (one voice heard twice) are now joined too: on the
  same meetings that gave 3.8 labels, with the same wrong and unlabeled speech (measured by replaying the joining on
  saved detections). When a meeting lists who was expected, only the count is used, never names: if there are at
  least two more labels than expected, a speaker heard less than a minute who sounds like someone else is joined into
  them, so a guest who spoke briefly may share someone else's label; that speech is never used as the voice's sample
  (suggestions, Remember voice). Nobody with more speech is ever joined this way. On these meetings and
  on 30 public two- and three-person VoxConverse recordings the count changed nothing: none had more than one label
  too many. Transcripts made before keep their speakers; **Transcribe again** adds a version with the new ones.
- **More meeting and update messages in your language** (#558). A failed or stopped analysis or apply now explains what
  to do next in the interface language, with what the assistant said shown apart, quoted as it said it. The meeting
  digest and System cleanup results, the reasons a meeting's file is gone on its Files tab, a System cleanup plan's "in
  the trash" items, common transcription errors and the confirmations and notices of the meeting pages and the queue are
  translated too. The server still sends the English text, so older pages keep working.
- **Stop always ends a Transcribe again that was just starting** (#558). A Stop that came in the moment after the job
  was picked, before it was under way, could leave it running until its next check.
- **A forgotten voice stops suggesting names at once** (#558). "Sounds like" suggestions from a voice forgotten in
  Settings or on a stakeholder's page disappear from open meeting pages without a reload.
- **A meeting whose update keeps its files can be named and transcribed again** (#532). A digest with **Keep the
  original files** ticked never gave its meetings their own folders, so a reviewed meeting showed neither **Names on
  this transcript** nor **Transcribe again**, and releasing the files was the only way out. Its meetings now get their
  folders as soon as the review is done, while the kept files stay in the update as they were (recordings are linked,
  not copied, where the disk allows). Meetings already affected get their folders the next time their update is opened.
- **Stop and save no longer stays on "Saving…" forever when the server cannot be reached** (#534). It still keeps trying
  through short outages, and now shows how much audio the server has saved and how much is not sent yet. **Stop
  trying** (with a confirmation) finishes the recording with what the server already saved, as soon as it can be
  reached; the unsent part is never reported as saved. **Discard** works while saving too.
- A finished update no longer asks you to fix an analysis or apply that failed earlier and was then done another
  way: the failure is kept as a short note of what happened, with nothing to fix. (#540)
- An update no longer asks you to fix an analysis or apply that failed earlier once the update has moved past that step:
  the failure is kept as a short note in your language, saying what happened since (done another way, gone back to an
  earlier step, or closed without applying). What still needs you stays a visible warning: accepted changes the apply
  did not record as applied, or proposals from an analysis that ended with an error, with a way to check them. (#540)
- A meeting with a corrected record now shows when a task made from one of its action items was deleted, as the
  correction itself does, instead of linking to the missing task. The recorded link is kept. (#540)
- Create deliverable no longer offers to open or make a task for an action item whose task was deleted: it says the
  task no longer exists, and a deliverable can still be made for it. (#540)
- Transcribe again now expects the people of a meeting's finished, confirmed correction, not the attendees it
  replaced, when it suggests remembered voices. A correction still open changes nothing. Everyone named in the
  reviewed transcript still counts, also in an older one whose names were kept only with its update. (#540)
- **An old Dismiss or Stop no longer cancels a newer Transcribe again** (#539). A meeting page that had not refreshed
  yet could clear the transcription another window had just asked for. Stop and Dismiss now name the request the page
  shows; when it was replaced meanwhile, nothing is stopped and the page shows where it stands.
- **"Use [model]" works for a recording that waits for a GPU model's CPU counterpart** (#539). When a GPU model is not
  verified on this computer, the recording waits for its CPU counterpart; switching to the downloaded model offered
  for it was refused. It now waits with the new model and keeps its spoken language, and the switch is offered only
  for a model that can really be used here.
- **A live transcript can be read beside a partial one** (#539). When the accurate transcript stopped part way and the
  live one was kept, the meeting's Transcript tab now lists both, the partial one named as such. Each has its own **Read
  it** button, and a search hit opens that very text, so you can compare them before choosing.
- **A meeting in the trash stays restorable until System cleanup deletes it for good** (#538). With the Trash rule on,
  System cleanup no longer deletes a deleted meeting's files behind its back while Meetings still offers **Restore**: a
  meeting's files leave the trash only through the meeting, never before its 30 days in the trash, and the cleanup
  preview lists such a meeting once, not twice.
- **Meetings protected by their update's kept files no longer show a cleanup date** (#538). A meeting whose update keeps
  its original files shows no **Kept until** date, and its **Keep this meeting** option says that the update's kept
  files protect it until they are released.
- **The Meetings list says what is really still on this computer** (#538). Whether a meeting's transcript is still kept
  is read from its files, as the meeting itself shows it, and **Open folder** is offered for a meeting with only its
  recording left, never for one with nothing left.

## [1.1.0] - 2026-12-11

**Fixes you can click, and speakers you can name after the review.** When an assistant cannot run, the dashboard now
offers the fix right where it says so: install it, sign in, choose the account, or open Claude Code in the workspace
folder to answer its own "trust this folder" question. A reviewed meeting's transcript can have its speakers named and
their voices remembered without transcribing it again. Settings is shorter: everyday settings first, every
explanation one click away. Before this release the changes since 1.0.1 went through a regression review
([docs/release-review-1.1.0.md](docs/release-review-1.1.0.md)).

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.1.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.1.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.1.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.1.0`, or **Update and restart** in Settings. No agent instruction or
template changes, so your workspace needs no upgrade. The API only gained routes and optional fields
([docs/api.md](docs/api.md)); nothing was removed or renamed.

### Added

- **A button that fixes each assistant problem** (#524). Wherever the dashboard says an assistant cannot run (the
  analysis and apply buttons, the hands-off switch, the Meeting digest settings, the chat and Settings → Assistant
  accounts), it now offers the fix: **Get Claude Code** (the install page) when it is not installed, **Sign in** (the
  in-app sign-in, for the account the dashboard uses) when it is not signed in or not with a plan, **Open account
  settings** when the chosen account is gone, and **Check again**. When Claude Code has not trusted the workspace
  folder yet, **Open Claude Code in this folder** says in one sentence what happens, then opens the system's terminal
  in the workspace folder with Claude Code started under the same account as the dashboard, so you only answer its
  own "trust this folder" question; the dashboard never answers it for you. The exact command is under **Details**,
  with **Copy**, and is shown instead when no terminal can be opened. After a fix is opened, the status is checked
  again when you come back to the window. Nothing opens when the dashboard's own sign-in comes from a setting in its
  environment (a terminal could not use it), or when another workspace was opened since the problem was shown.

- **Name speakers and remember voices after a meeting's review is done** (#520). A reviewed meeting's transcript now
  has **Names on this transcript**: name its speakers, or choose **Remember voice**, without transcribing it again.
  The names given in the queue and where each speaker speaks alone (times only) now travel with the meeting through
  its digest into its own folder, one entry per recording, so two recordings that both have a "Speaker 1" stay apart.
  These names are for reading the transcript and remembering voices: the confirmed record, its hash, the transcript
  files and search stay as they were; correcting the record still goes through **Suggest corrections**. Meetings reviewed before this
  release can be named too, starting from the names given in the queue; remembering a voice there still needs
  **Transcribe again** (no timings were kept). Taking a name back now removes only the voice sample of that very
  recording, also one taken while the meeting was queued.
- **"The only expected person not named yet"** (#523). When one speaker is left unnamed, no remembered voice matches
  them, and exactly one of the people the meeting expected is not given to a speaker yet, the speaker's row offers that
  person with **Use name** and **Not them**. It comes from the meeting's own people (the queue's expected participants,
  or the attendees of a reviewed meeting's confirmed record), never from a voice, and names nobody by itself. A reviewed
  meeting's speaker lists now also offer its record's attendees first.

### Fixed

- **Assistant accounts no longer shows the same account several times.** Settings → Assistant accounts shows
  several setups (config folders) signed in to the same account as one row, "you@example.com · Team plan", with
  **Using Team** and **Choose setup** to pick the exact one. Every setup has a name ("Default", or from its folder:
  `~/.claude-team` is "Team") that **Rename** can change, and sign-in, sign-out and removal prompts name it. When
  Claude Code still keeps the account of a signed-out setup (for example after a sign-in expired), the row also
  says who last used it. Which setup runs use, and the hands-off confirmation, work
  exactly as before. (#518)

### Changed

- **Settings is easier to read.** Everyday settings come first (appearance and language, workspace, assistant
  accounts, notifications, transcription, devices, cleanup, updates); the workspace folder and its checks, Git,
  Experimental and About are under **Advanced settings**, closed until you open it. A link to fix a validation error
  opens it by itself. Notifications, Cleanup and the Agent Floor now show one short line, with the full
  explanation under a named question such as **What does System cleanup do?**. Nothing was removed: every explanation is still
  there, one click away. (#525)
- **Transcription settings are shorter.** Each model shows its name, one line and its buttons; its pluses and minuses
  are under **What is it good and bad at?**. Language, live transcript, speaker detection, remembered voices and
  recordings each keep one plain line, with the full explanation under a named question. What matters before choosing
  stays in view: transcription runs offline and sends nothing, voices are remembered only with consent and never
  shared, and **Keep recordings** says what happens to a recording with the current choice. (#527)
- **Assistant accounts, Updates and Instruction updates are shorter.** Each starts with one plain line; the rest is
  under a named question: **When does a change apply?**, **Folders and terminal sign-in** (was
  **Details**), **What does the check ask, and where?**, **How do I update by hand?** (the terminal commands, open by
  itself after a failed update) and **How do I choose?**. The update check still says in view that it does not upload
  your workspace files, and Instruction updates that your file stays as it is until you choose the app's version.
  Closing **Folders and terminal sign-in** while signing in now drops the per-use method it offered, so the sign-in
  that starts is always the one in view. (#528)
- Dependency updates: Electron 45.6.1 in the desktop app, with Chromium and V8 security fixes from upstream (#521);
  minimatch 11.0.10 for checking the code (#519).

### Security

- **`cross-spawn` updated to 7.1.2 in the tools that check the code.** 1.0.1 updated it in the desktop app's build
  tools; ESLint still brought in 7.0.6, which has command and argument injections on Windows
  ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
  [GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh),
  [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f)). It runs only when the code is checked on
  a developer's computer: it never ships inside the app or the `npm` package. (#516)

## [1.0.1] - 2026-12-02

**Safer builds of the desktop app.** A maintenance release with no new features and no changes to how the app
works. It fixes two security advisories in the tools that build the desktop app, and updates Electron.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.0.1-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.0.1.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.0.1-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.0.1`, or **Update and restart** in Settings. No schema, agent instruction
or API changes, so your workspace needs no upgrade.

### Security

- **Two advisories fixed in the desktop app's build tools.** `tar` had a high-severity bug where extraction could
  hang after a failing entry ([GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm)), and
  `cross-spawn` a critical command injection on Windows when starting batch files
  ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)). Both come in through
  `electron-builder`, which packages the app: they run when the app is built, and neither ships inside the app you
  install or the `npm` package. `tar` is pinned to 8.0.5 until `electron-builder` moves to it, and `cross-spawn` is
  updated to 7.1.2. (#514)

### Changed

- Dependency updates: Electron 45.5.0 in the desktop app (#512); Vite 8.4.0, ESLint 10.16.0 and typescript-eslint
  8.74.0 for building and checking the code (#513).

## [1.0.0] - 2026-11-29

**The first stable release.** Get Things Done has grown from a task board over Markdown files into a workspace that
carries a meeting from recording to deliverable, keeps your context up to date with your AI assistant, and runs on
your computer only. 1.0 adds the choice of **which account each assistant uses**, with sign-in from the app, and
keeps **large workspaces fast**: on macOS a workspace of a few thousand tasks could stop the dashboard from answering,
and now lists them in under a third of a second. Before this release the whole app went through a regression review:
every API route with hostile input, an upgrade from 0.7.0, shutdown and a 5,000-task workspace
([docs/release-review-1.0.0.md](docs/release-review-1.0.0.md)).

From 1.0, versions follow [semantic versioning](https://semver.org): a change that needs you to change your workspace,
your agent instructions or a script that calls the API comes only in a new major version.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-1.0.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-1.0.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-1.0.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@1.0.0`, or **Update and restart** in Settings. No schema or agent instruction
changes. If **Analyze automatically** was on for the Meeting digest, analyses wait until you confirm the account of
the background runner once on the Meetings page. If you call the API directly, see Changed.

### Added

- **Choose each assistant's account, and sign in from the app.** Settings → **Assistant accounts** asks, for
  each assistant installed, "Which account does it use?", and names each account by who is signed in and the plan.
  With more than one account, **Use this account** picks the one the dashboard uses from the next start: for Claude
  Code the chat and the analyses it runs, for Codex the chat. **Sign in** says first that your browser opens, then
  waits for you there (Claude Code: your Claude account, or your organization's single sign-on; Codex: single
  sign-on is on its own sign-in page). **Use another account** adds a second account, and **Sign out** asks first.
  The choice is kept on this computer, never in a workspace; a run or chat going keeps its account. GitHub Copilot
  shows its account and says how to sign in from a terminal. The app never sees or stores a password or a token.
  Automatic meeting analysis goes only to the account you confirmed: after a switch it pauses until you confirm the
  new one. If automatic analysis was on before this update, confirm its account once on the Meetings page. (#505)

### Fixed

- **Large workspaces no longer freeze the dashboard on macOS and Windows.** The file watcher watched each folder on
  its own, and on macOS closing those watches blocked everything else: with a few thousand tasks the dashboard stopped
  answering (a 5,000-task workspace used a full CPU core and over 5 GB of memory and answered nothing for minutes),
  switching workspaces froze it, and quitting could take minutes. macOS and Windows now watch the whole workspace with
  one recursive watch of the system (Linux keeps its watcher), and follow folders linked into it as before. Measured
  on that workspace: the task list in under 0.3 s, a switch away in 31 ms. (#510)
- **Stopping the dashboard ends a running analysis and chat properly first.** The file watcher was closed before
  them, and on macOS that held up everything else, so `gtd stop` or quitting the app could end the dashboard before a
  run's record was saved and its processes ended. Runs, chats and transcription now stop first; a dashboard about to
  exit leaves the watcher to the exit. (#510)
- **`gtd init` says when the folder given is a file.** `gtd init -d notes.txt` ended in a raw `ENOTDIR` after the
  setup had started; it now stops before writing anything and says to choose a folder. (#510)
- **Import & review shows the same count as the sidebar's Context entry.** A context update waiting for you to start
  its analysis (for example the weekly memory review) lit the sidebar's Context dot, but Context's own **Import &
  review** entry showed no count, so the dot led nowhere visible. Both now show one shared count. (#504)

### Changed

- **API:** `GET /api/assistant-accounts` and the routes below it are new (see [docs/api.md](docs/api.md)).
  `GET /api/runner` also returns `config_folder`, `account_fingerprint` and `launch_key` for the account the check
  used. Turning on **Analyze automatically** with `PUT /api/routines/meeting-digest` keeps a fingerprint of the
  confirmed account, never the account itself; an automatic analysis for another account is not started and the
  digest's state says `account_changed`. (#505)
- **CI:** the file watcher tests also run on macOS and Windows. (#510)
- Dependency updates: Electron 45.4.1 in the desktop app (#507); `express-rate-limit` 8.7.5, `simple-git` 4.1.0,
  `sherpa-onnx-node` 2.0.2, `mdast-util-to-markdown` 2.2.4 and React Router 7.18.6 (#508).

## [0.19.0] - 2026-11-23

**From meeting to deliverable.** A meeting now moves on by itself, and tells you when it needs you.
Each meeting shows **its next step with one button**, from transcription to review to
**Create deliverable**, which drafts the task from the meeting's confirmed record. **Process this
meeting now** makes a digest of one meeting without waiting for the batch, **Transcribe next** and
**Transcribe now** change the order of the queue, and **one switch** prepares meetings for review
automatically. The sidebar shows the meetings that need you, transcriptions show their step and the
time left, and **Open folder** shows where a meeting, task, note or deliverable lives on your computer.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.19.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.19.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.19.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.19.0`, or **Update and restart** in Settings. No schema or
agent instruction changes. **Open folder** opens Finder or File Explorer in the desktop app; in a
browser it shows the path to copy. If you call the API directly, see Changed.

### Added

- **Next step on each meeting.** The top of a meeting now says the one thing to do next, with its button:
  the transcription's progress, **Download it in Settings** for a missing model (also for an upload waiting for the
  model chosen in Settings), **Try again** or **Use this transcript**, **Make digest now**, **Open it** for the digest
  that holds it back, **Open its update** to analyze it (saying when automatic analysis will start it), **Review this
  meeting** or **Apply**, then **Create deliverable**. **Create deliverable** is also offered beside the step wherever
  the list allows it, queued meetings included, and the tasks made from its action items and those that mention it
  are listed. Opening a meeting only reads. (#483)
- **Next step opens the review at the meeting.** **Review this meeting**, **Apply** and **Open its update** on a
  meeting's Next step open its digest's review at that meeting, and a ready meeting's step offers **Process this
  meeting now** beside **Make digest now** (it moved there from the dialog's header). (#501)
- **Process one meeting now.** A queued meeting has **Process this meeting now**: a digest of that
  meeting alone, without waiting for the schedule or sending the whole queue. The confirmation says
  whether the analysis then starts with your AI assistant or is yours to start, and that one-meeting
  digests use somewhat more AI usage than a batch. While another digest waits for review it says
  which one, with a link. (#487)
- **Prepare meetings for review automatically.** One switch at the top of the Meetings page turns on
  both **Right after each meeting** and **Analyze automatically** of the Meeting digest. It turns on
  only while the background runner is ready, and first says what it will do and with which account;
  turning it off always works. When only one of the two is on, or the routine is paused, it says so and
  what to do. (#496)
- **Draft a deliverable from a meeting's record.** **Create deliverable** on one meeting with a
  confirmed record first asks what the deliverable is for: one of its action items or the meeting as a
  whole. The New task form then holds the record's decisions and the chosen action item, with its due
  date, picks the output template only when the action item names it in full, and offers the people of
  the meeting as stakeholders to tick (none is ticked for you). One action item can instead become a
  task of its own with **Create task instead**. If the record changed since you opened it, nothing
  from it is copied and the plain draft opens, with a notice saying why. (#495)
- **Choose which meeting is transcribed next.** Each waiting meeting has a small menu with
  **Transcribe next**, **Transcribe now** and **Move back**. **Transcribe now** asks first and says how
  far the running transcription got: that one goes back in line right after, and starts again from the
  beginning. A meeting that cannot start (its model is not downloaded, for example) is put first, and
  the running transcription goes on. (#491)
- **Review one meeting of a digest.** **Review this meeting** in the Meetings list opens the digest's
  review at that meeting (`/context/updates/<id>?meeting=<meeting id>`): its record first, the
  proposals from it below with their diffs one click away, and a scope line ("Meeting 2 of 6 in this
  digest") with the previous and next meeting and what is still open across all meetings. A proposal
  drawing on several meetings is listed under each and counted once. Approving works as before; at one
  meeting, the first Approve first shows any records still without a choice or proposals folded away.
  (#488)
- **Meetings in the sidebar.** Meetings that need you now put an amber count on **Meetings**, the
  same meetings as its **Needs you** filter, and appear under **Waiting on you** on Situation. Both
  open the list on that filter. While meetings are only in progress, a quiet ring with no count
  shows that they are moving. (#476)
- **Transcription progress in the Meetings list.** A meeting being transcribed shows a thin bar under
  its badge and the step it is in: converting the recording, finding who speaks, loading the model,
  then the percent. Steps before transcribing show how long they have run, and once a minute of audio
  is done the line adds the recording's length and about how long is left. Another dashboard on the
  same workspace now shows the same progress, marked as running in another dashboard. The meeting's
  files and **Transcribe again** use the same wording. (#480)
- **Open folder.** A meeting (from its dialog and from its row in the Meetings list), a task's
  **Files** tab and an archived task, each deliverable, a context note's and an output template's
  files, and a context update's materials have **Open folder**. The desktop app shows the item in
  Finder or File Explorer, a file selected in its folder; it never opens or runs anything. A browser,
  which cannot open folders, shows the full path with **Copy path**. (#482, #494)
- **API:** `GET /api/meetings/:id/folder`, `GET /api/tasks/:id/folder`, `GET /api/context/:id/folder`,
  `GET /api/outputs/templates/:id/folder` and `PUT /api/meeting-queue/:id/priority` are new.
  `GET /api/context-updates/:id` gains `held_meetings` and `materials_folder`, and
  `GET /api/context-updates` marks a `ready` update that is not your move with `waits_on_agent`.
  `POST /api/routines/meeting-digest/run` takes `meeting`, `workspace` and `expect_analysis` to make a
  digest of that queued meeting alone; refusals answer `404`/`409`/`503` with a `details.code`.
  `GET /api/routines/meeting-digest` gains `analyze_open_digest` and `workspace`, and its
  `transcription` gains `phase`, `phase_started_at`, `phase_part`, `generation` and, for another
  dashboard's job, `elsewhere`. `/api/events` also sends `run-change`. See [docs/api.md](docs/api.md).
  (#480, #482, #487, #488, #491, #492, #494, #496)

### Changed

- **API: Meeting digest settings are checked before they are saved.** `PUT /api/routines/meeting-digest`
  no longer replaces settings it cannot read with the defaults: it refuses with `400` and writes
  nothing. Switching `auto_analyze` on (or `after_each_meeting` on while `auto_analyze` is on) now
  checks the background runner and refuses with `409` (`runner_not_ready`) when it is not ready, and
  with an optional `account`, also when another account is signed in now (`runner_account_changed`).
  An optional `workspace` refuses the save in any other workspace (`other_workspace`). (#496)

### Fixed

- **An old single-file note can no longer overwrite another note.** Opening the context library moves a
  note saved as one file (`<category>/<slug>.md`, from older versions) into a folder of its own. When
  that folder already held a note, the move replaced it and its text was lost. The move now never
  overwrites: the old file stays where it is, both notes stay listed, and the log says to rename one of
  them. (#494)
- **Meeting digests keep what they cannot verify.** A queued meeting whose files changed after
  its digest was made, while the dashboard was stopped halfway, now stays on hold instead of
  being removed. A meeting with a damaged list of files, or a recording marked transcribed without
  its transcript, no longer goes into a digest. No new digest is made while a context update
  cannot be read, so two digests can no longer wait for review at once. (#487)
- **The sidebar shows an update waiting for you to start its analysis.** After **Make digest now** or an
  import with **Analyze automatically** off, the new update waited for you, but neither the Context dot
  nor **Waiting on you** said so. It now counts, unless its analysis is queued or running, or the
  Meeting digest will start it by itself. (#492)
- **An uploaded recording waiting for a model that is not downloaded needs you.** A recording added as a file has no
  model of its own and is transcribed with the one chosen in Settings; when that one is not downloaded, the Meetings
  list, its files and the sidebar now say it waits for a model to download instead of "Waiting for transcription".
  (#483)
- **A meeting being recorded is in progress, not waiting on you.** The Meetings list showed it as
  Recording but filed it under **Needs you**. It is now under **In progress** until the recording
  stops; an interrupted or unreadable recording still needs you. (#476)
- **"Loading the model" no longer stands in for speaker detection.** With speaker detection on, a
  long recording could say "loading the model" for many minutes while the computer was busy finding
  who speaks, or converting a phone recording. Each step is now named, and finding who speaks shows
  its percent. (#480)
- **The sidebar no longer reads the meeting queue every second during a transcription.** It now
  follows a running transcription at most every 10 seconds, on every page. (#502)
- **A task title from an action item stays on one line.** An action item written over two lines ran
  two words together in the title ("deckto"). (#502)
- **Listing tasks no longer creates `tasks/active/`.** A missing folder now reads as no tasks. (#483)

## [0.18.0] - 2026-11-21

**From answer to action.** The assistant chat now leads somewhere. Tasks, people, notes and files
it names **open with one click**, a chat can be **continued in your own assistant**, where the
change it cannot make gets made, and **Create context update** files new material without leaving
the panel. Every request you used to copy and paste now has a **Run in Claude Code** (or Codex,
Copilot) button. **Settings > Instruction updates** shows only what a release changed in a file you
customised, and lets you keep yours or use the app's. Most of the rest keeps the chat strictly
read-only and every file the dashboard saves inside your workspace.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.18.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.18.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.18.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.18.0`, or **Update and restart** in Settings. No schema or
agent instruction changes. When the dashboard next opens a workspace, it keeps a copy of the text it
ships for each of its files in `.situation-board/app-files/`, so later releases can show what they
changed. If you call the API directly, see Changed.

### Added

- **Open what the chat names.** Tasks, stakeholders, context notes, meetings, context updates,
  routines and files named in an answer become links that open the item in the dashboard, with its
  title on hover. Only items the workspace confirms become links, and a mention of something deleted
  is struck through. (#463)
- **Continue in your own assistant.** The chat can only read. When an answer says something needs
  changing, **Continue in assistant** on the latest answer prepares a handoff: your request first,
  then the latest exchanges quoted as background. You review and edit it, copy it and paste it into
  Claude Code, Codex or Copilot, where it runs under that tool's usual permission prompts. Nothing
  is sent for you. (#468)
- **Create a context update from the chat.** **Create context update** at the top of the chat opens
  the usual import dialog, which now lists the workspace, the new update and the files it will save
  before you press Save. The update's page opens beside the chat, which keeps its conversation.
  (#469)
- **Past chats and chat names.** A new chat lists your past chats, so you can continue where you
  left off, and **Rename chat** gives a chat a name of your own. (#467)
- **Run requests in your assistant with one click.** Wherever the dashboard asked you to copy a
  request (run a task, analyze or apply a context update), a **Run in Claude Code**, **Run in
  Codex** or **Run in Copilot** button now opens the assistant in a new terminal window at the
  workspace with the request already sent. It is your own session, under the tool's own permission
  prompts. Copilot without its CLI opens VS Code and copies the request for you to paste. The
  request is still there to copy. (#473)
- **See what a release changed in a file you customised.** **Settings > Instruction updates** now
  shows **What the app changed**: the app version your file was based on against the new one, so
  you see only the release's own changes, however much you customised the file. Then choose **Keep
  my version**, or **Use the app's version**, which shows what your file would lose and moves it to
  the workspace trash before replacing it. Files that decide what agents may do, such as
  `.claude/settings.json`, are never replaced from the dashboard. A workspace set up by an older
  version learns which version a file started from the first time you resolve it. (#472)
- **API:** `POST /api/mentions/resolve` resolves up to 50 references at once,
  `POST /api/workspace/open-assistant` takes an optional `request`, and
  `POST /api/app/instruction-updates/use-app` is new. See [docs/api.md](docs/api.md). (#463, #472,
  #473)

### Fixed

- **The chat reads, and nothing more, with every tool.** Claude Code's model check could run a
  personal start-up hook. Codex started the MCP servers in your configuration and kept hooks, apps
  and plugins on. Copilot started the workspace's and plugins' servers and hooks, and offered the
  model tools it then had to refuse. Now Claude Code and Codex start with hooks, MCP servers and
  plugins off, and Copilot is offered only its read and search tools. When a tool cannot be locked
  down this way (a hook Copilot cannot turn off, or a version without the options needed), the chat
  says why and does not use it. (#458)
- **A chat stays deleted, stopped and in its own workspace.** A chat deleted while it answered could
  come back, **Stop** while the tool was starting could leave it running, and a chat panel left open
  while another tab switched workspace could show or save into the wrong one. (#459)
- **Note, template and chat files stay inside the workspace.** Saving, moving, attaching and
  deleting now refuse a folder that is a link to somewhere else, and a new file appears only once it
  is complete. (#460)
- **Your own categories keep what you wrote.** A change to the categories rewrote a hand-edited
  `context/categories.md` from a partial read, which could drop every other category. A file the
  app cannot read in full is now left as it is, and the change is refused with the reason. A note
  saved into a category while it is being removed no longer ends up hidden. (#457)
- **Windows commands for folder names with curly quotes.** The copied command that opens your
  assistant broke for a folder such as `Team’s notes`, and a crafted folder name could run its own
  PowerShell. (#456)
- **A confidential task is counted in one memory review only**, also when it was accepted at the
  moment a review started. A chat file edited by hand can no longer put options on the assistant's
  command line. (#474)

### Changed

- **API:** `POST /api/app/instruction-updates/merged` now takes the `workspace` from the row or
  comparison (also sent as `X-GTD-Workspace`), and refuses another or a missing one with `409`
  (`details.code: other_workspace`). The chat stream takes `?workspace=` and refuses another
  workspace the same way. (#459, #472)

## [0.17.0] - 2026-11-19

**Ask your workspace, and file it your way.** A chat button on every page lets you **ask the
assistant about your workspace**: Claude Code, Codex or Copilot reads your files and answers on your
own plan, and it cannot change anything from the chat. You can also **add your own context
categories** when the eight built-in ones do not fit how you work. A task moved to Done after its due
date no longer shows up as a validation error, and this release closes a few gaps in how task
attachments and assistant commands handle unusual folders and names.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.17.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.17.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.17.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.17.0`, or **Update and restart** in Settings. The context
and context update schemas accept a workspace's own categories, and the agent instructions for
Claude Code, Codex and Copilot learn how to use them. The dashboard brings these up to date when it
opens a workspace, or run `gtd upgrade`. If you changed your instructions file, it is kept:
**Settings > Instruction updates** shows the new version to merge.

### Added

- **Ask the assistant from any page.** A chat button in the bottom-right corner opens a panel that
  talks to the AI tool you already signed in to: Claude Code, OpenAI Codex or GitHub Copilot CLI, on
  your own plan. The dashboard never holds a password, token or API key, and API-key sign-ins are
  refused. The chat is read-only: the tool can read and search your workspace files, but it cannot
  write, run commands or reach the network. Pick the model and effort from the lists each tool
  offers, and see how much of the context and your plan is used, with the reset time. A clear message
  and a next step cover an expired sign-in, a plan limit, a full context, a lost session, a crash and
  a timeout. Conversations survive restarts, switching tools carries the earlier messages along, and
  you can dictate offline. Chats are saved in `.situation-board/chat/` and kept out of git. (#453)
- **Your own context categories.** When company, organization, strategy and the other built-in
  categories do not fit (vendors, regulators, board matters, a product line), click **Add category**
  on the Context page. Give it a name and, optionally, a description of what belongs there, which your
  AI tool reads when it decides where a new note goes. It gets its own folder, is listed in
  `context/categories.md`, and works like a built-in one everywhere: notes, search, `@` mentions,
  sharing, context updates and the memory review. Renaming keeps the folder and its notes; a
  category can be deleted only when it holds no notes. (#450)
- **API:** `GET`, `POST`, `PUT` and `DELETE` on `/api/context/categories`, and the chat endpoints
  under `/api/chat`. See [docs/api.md](docs/api.md). (#450, #453)

### Fixed

- **A task finished late is late, not invalid.** Moving a task to Done or In progress after its due
  date stamps today as its start date, and Settings > Validation then listed "due_date must be after
  start_date" as an error you could not clear without changing a true date. That rule is gone. An
  open task past its due date still gets the `overdue` warning. (#451)
- **Task attachments stay inside the workspace.** Listing, adding and deleting a task's files now
  refuse a task folder, or a folder above it, that is a link to somewhere outside the workspace. (#454)
- **Answer in an attached file with an unusual name.** A file whose name started with a space could
  not be picked as the file to answer in, because the task and the upload saw two different names.
  (#454)
- **Get started keeps your own files.** A file of yours named like the generated interview was
  hidden, and a draft with files but no answers could not be sent. (#454)
- **Safer commands to paste.** When the dashboard cannot open your assistant and copies the command
  for you instead, the workspace path is now quoted so nothing in a folder name can run as a command.
  On Windows it works pasted into cmd or PowerShell, including names with accents or non-Latin
  characters. (#454)
- **Phone layout.** The Get started reminder on the Situation page no longer squeezes its message
  into a thin column, and the chat button no longer covers the last button on a page. (#454)

### Changed

- Dependency updates: TypeScript ESLint 8.73.0 with a patched `minimatch` in the development tools.
  (#454)

## [0.16.0] - 2026-11-17

**Get started, with any assistant.** A new workspace now offers **Get started**: a short interview
and a place to drop the files you already have, which your assistant turns into your first context
notes, stakeholders and org chart, for you to review. Codex and Copilot workspaces get the **same
procedures, specialists and skills** as Claude Code, and the dashboard **opens and talks to the
assistant your workspace uses** instead of assuming Claude Code. A task can also be answered **in a
file you attached**, such as a questionnaire to fill in, and a new System cleanup setting keeps the
original files of new context updates by default.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.16.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.16.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.16.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.16.0`, or **Update and restart** in Settings. The task
schema gains the optional `fill_file` field and the context update schema the `first-context` kind.
The agent instructions for Claude Code, Codex and Copilot learn the get-started analysis and how to
answer in an attached file, and Codex and Copilot workspaces get the new `.agents/skills/` folder.
The dashboard brings these up to date when it opens a workspace, or run `gtd upgrade`. If you
changed your instructions file, it is kept: **Settings > Instruction updates** shows the new version
to merge. If you call the API directly, see Changed: `POST /api/workspace/open-claude` is now
`POST /api/workspace/open-assistant`.

### Added

- **Get started: give your assistant a head start.** Right after setup, and on the Situation page
  of a workspace whose memory is still empty, the dashboard offers a short interview: you and your
  work, your organization, the people and other organizations you deal with, and what is going on
  now. You can also drop the files you already have, such as org charts, strategy decks and status
  reports. Every question is optional and answers are saved as you type, so **Finish later** picks
  up where you left off. **Organize my workspace** sends it all as one context update (*First
  context*), whose analysis proposes your first context notes, stakeholders, groups and org chart
  and ends with what it understood, the gaps and a few suggested first tasks. Nothing is written
  until you review and approve it. Your answers about yourself also fill your profile where it is
  still empty. **Not now** stops the offer for good. Works with Claude Code, Codex and Copilot, in
  all four languages. (#443, #448)
- **Codex and Copilot get the full procedures.** Their workspaces only had short summaries. They now
  get the same task, context analysis and context apply procedures, the four specialists and the
  five skills as Claude Code, as Agent Skills in `.agents/skills/`, which both tools read.
  `AGENTS.md` and `copilot-instructions.md` point to them. Existing workspaces get the files on
  their next refresh, and a file you edited is kept with the new version beside it. (#437)
- **Answer in an attached file.** A deliverable can now be **Answer in an attached file** instead
  of an output template: pick one of the task's files (a form, a questionnaire, a Q&A sheet) and
  the assistant returns a filled-in copy in the same format, keeping its structure, styles and
  language, and uses placeholders instead of inventing answers. The original is never changed, and
  the task's other files stay reference material. With one file attached, it is picked already.
  (#442)
- **Keep the original files of new context updates by default.** A new System cleanup setting,
  under Finished context updates, ticks **Keep the original files after this update finishes** on
  every update you create. You can still untick it on each update. It is off by default, and the
  dashboard's own updates (meeting digests, memory reviews, Kaizen) keep their own rules. (#440)

### Changed

- **The dashboard follows your workspace's assistant.** It assumed Claude Code everywhere. Now the
  header button is **Open Claude Code**, **Open Codex** or **Open Copilot**, for the first assistant
  the workspace was set up for. Codex opens in a terminal like Claude Code; Copilot does too with
  its CLI installed, otherwise VS Code opens the workspace. The requests to copy follow the
  assistant: slash commands for Claude Code, plain words for Codex and Copilot ("Execute task
  TASK-…"). With more than one assistant, a context update shows the request for each. One-click
  runs are still Claude Code only, and a workspace without it now says so and copies the request
  instead of "Claude Code is not installed". (#438)
- **API:** `GET /api/workspace` now returns `ai_tools`, and `POST /api/workspace/open-assistant`
  (with an optional `tool`) replaces `POST /api/workspace/open-claude`, which is removed. See
  [docs/api.md](docs/api.md). (#438)
- Dependency updates: Electron 45.3.2 and dugite 3.3.3 in the desktop app, `@inquirer/prompts`
  8.8.0 and `express-rate-limit` 8.7.4, and the usual development tools. (#444 to #447)

## [0.15.0] - 2026-11-15

**Queue a second analysis, and keep every save.** Running analysis on a context update while
another run is going now **puts it in line** instead of refusing it, and it starts by itself when
the run before it ends. Most of the rest makes **two changes at the same moment** safe: a
stakeholder, an org chart, a context note, an attachment and the task panel no longer lose or bring
back what the other change did. Dates written by hand keep their form when the dashboard saves the
file, a task due today is no longer overdue on a stakeholder's page, and `gtd upgrade` no longer
runs under a dashboard that is still running.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.15.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.15.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.15.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.15.0`, or **Update and restart** in Settings. No schema
or agent instruction changes, so your workspace needs no upgrade. If you script `gtd stop` or
`gtd start`, see Changed: they now exit with 1 when they cannot tell whether a dashboard is running.

### Added

- **A second analysis waits in line.** **Run analysis** on another context update while one is
  going was refused. Now it waits ("Waiting: starts when the current run
  ends", with **Cancel this run**) and starts by itself when the run before it ends, however that
  run ends. If its update changed meanwhile (no longer ready, deleted, or another workspace is
  open), it does not start, and its page says why. The line is kept only while the dashboard runs,
  and an apply never waits in line: start it once nothing else is running. (#432)
- **Accepted tasks in the memory review (preview, off by default).** With the new System cleanup
  setting `memory_review.accepted_tasks`, the weekly memory review also gathers the tasks you
  accepted since you turned it on: a list in `accepted-tasks.md` and copies of each task, its
  deliverables and its latest execution log, so the review can check them against your context.
  Confidential and restricted tasks are only counted, never copied or named, and the cleanup rules
  keep a task until it is gathered. For now it is set through the API (see
  [docs/api.md](docs/api.md)); the switch in System cleanup and the agent instructions come in a
  later release. (#433, #435)
- **A 22-minute video tutorial** is linked from the README and the user guide. (#434)

### Changed

- **`gtd upgrade` stops when a dashboard is running.** It said "Run `gtd stop` first" and then
  upgraded the workspace anyway, under a dashboard that keeps the code it started with. Now it
  changes nothing, says why and exits with 1. (#429)
- **`gtd stop` waits for the dashboard to close on its own** (up to 12 seconds) before forcing it.
  It forced it after 5 seconds, while the dashboard gives itself 10. (#429)
- **When the CLI cannot confirm that the process it recorded is the dashboard,** `gtd stop`,
  `gtd start` and `gtd upgrade` say the same thing: what it could be, how to see which program it
  is, and how to stop it or delete the PID file. `gtd stop` and `gtd start` now exit with 1 in this
  case instead of 0, because nothing was stopped or started. (#429)
- **A stakeholder save writes only stakeholder fields.** Fields a request carries for other
  reasons, such as `expected_version`, were written into the stakeholder file. Keys an agent added
  to the file are still kept. The PUT response no longer echoes those request-only fields. (#427)

### Fixed

#### Two changes at the same moment

- **Stakeholders: one save or delete at a time per person.** A save during a delete could write
  the deleted person back, and two saves at once could undo each other. A save after the delete now
  answers "not found", and a person busy for more than 5 seconds answers "try again". (#427)
- **Org charts: two charts created at once are both kept.** They got the same id, and the second
  replaced the first. (#415)
- **Org charts: a removed person or a deleted chart stays removed.** Deleting a stakeholder while a
  chart was saving could put the person back into the chart, or write a deleted chart back. A
  chart save also keeps front-matter keys the dashboard does not know, such as one an agent
  added. (#426)
- **Context notes: moving, editing and deleting one note wait for each other.** Two of them at once
  could end in a server error and lose the edit. Now both succeed, or the second one says the note
  is not found. (#416)
- **Removing one attachment from two tabs at once** removes it once and tells the other tab it is
  gone. On a Mac both could say they removed it. Removing a name that is a folder is refused
  instead of ending in a server error. (#431)
- **The task panel compares your edits with the version you started from.** When an agent changed
  the task while you edited it, saving stayed on even after you undid your edits, and the
  save was refused as a conflict. A task archived or deleted elsewhere while you edit now keeps your
  edits on screen, read only, with a notice to copy them. (#428)

#### Values written by hand

- **Dates written by hand keep their form.** An unquoted day such as `review_date: 2026-11-20` in a
  task, an `expiry_date` in a context note or a `source_date` in a context update was saved back as
  `2026-11-20T00:00:00.000Z`. It now stays the day (saved as `'2026-11-20'`). One context note with
  an unquoted `updated_at` no longer makes the whole Context list fail. (#421)
- **An oversized hand-written id no longer blocks every new item.** Deleting an item with an id
  such as `STK-99999999999999999999` made every later create (tasks, stakeholders, groups, context
  updates, queued meetings) fail until the reservations file was edited by hand. (#414)
- **Waiting on them: a date that is not a real day counts as not given.** A hand-written
  `2026-13-01` showed "NaN days". (#420)

#### Stakeholders, search and runs

- **A task due today is due soon all day, not overdue,** in a stakeholder's task list. It turned
  red from 09:00 on its due day in Japan, and the evening before in the Americas. The Situation
  progress bar of a task in progress also measures to the end of its due day. (#418)
- **Meeting search snippets show the text as it was written,** around the real hit. With
  half-width katakana, ligatures and some other characters, a snippet showed the converted text, or
  missed the word. A snippet no longer splits an emoji or a letter from its accent. (#430)
- **Only a real plan usage limit is called one.** "You've hit your context limit" or "Output token
  limit exceeded" were named a plan limit, with advice to wait for a reset. (#419)

## [0.14.0] - 2026-11-14

**See who you are waiting on, and why a run stopped.** A stakeholder's page now lists the open
tasks **waiting on them**. When the dashboard runs Claude Code, it shows **which Claude account**
the runs use, and when Claude Code stops a run, for example at a usage limit, the dashboard
**quotes what it said**. The rest is fixes: a file written by hand or by an agent can no longer
blank a screen, a task due today is no longer overdue, Japanese search with several words works
again, and the dashboard keeps running on a folder it cannot read.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.14.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.14.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.14.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.14.0`, or **Update and restart** in Settings. No schema
or agent instruction changes, so your workspace needs no upgrade. If you run the dashboard from
source with `npm run dev`, nothing changes for you; an installed dashboard now accepts calls from
its own address only (see Security).

### Added

- **Waiting on them.** A stakeholder's page lists the open tasks whose waiting record names them:
  the task, what it waits for, since when, and the follow-up date, with due follow-ups first. It is
  read from the tasks each time, so **Set waiting** and **Resolve** on a task are the only places
  to change it. (#410)
- **Signed in as.** Next to the button that runs Claude Code on a context update, the dashboard
  shows the Claude account its runs use. A computer can have more than one Claude Code sign-in, and the dashboard's may not be
  the one your terminal uses. (#409)

### Changed

- **A run that Claude Code stops says why.** When Claude Code ends a run with an error of its own,
  such as "You've hit your weekly limit", the dashboard quotes it, and says plainly when the account
  has reached its plan's usage limit. Before, the run only said it had failed. (#409)

### Fixed

#### A file written by hand no longer takes a screen down

- **Hand-written files are read as what they mean.** A stakeholder or output template without a
  name, a context note with an unquoted date, or a task whose `tags`, `stakeholders` or
  `deliverables` were written as plain text made the Stakeholders, Output templates, Context,
  Situation or Insights screen fail for everything, and could leave the Board as a blank window.
  Now `tags: urgent` is one tag, `stakeholders: [STK-0001]` names a person, and a person without a
  name is listed under their id. (#412)
- **A page that cannot be drawn says so.** The dashboard used to go completely blank, sidebar
  included. Now the page shows a message with a reload button, and the rest of the dashboard keeps
  working. (#412)
- **Clearing a due date removes it.** The task page wrote `due_date: null`, which **Validate
  workspace** then reported as an error on that task. (#412)
- **A task cannot be saved with a status or priority the board does not know**, and text fields
  sent with another type are refused with a clear message instead of a server error. (#412)

#### Board, Situation and Insights

- **A task due today is not overdue.** Situation counted it as overdue from midnight UTC on its due
  day (from the evening before in New York) and left it out of Due soon. It now waits until the end
  of the day, as Insights already did. (#399)
- **The weekly chart on Insights keeps every week** across a daylight saving change. A week could
  go missing, and its tasks with it. (#400)
- **Opening another task while editing one opens it fresh.** Following an @-mention or a search
  result kept the first task's unsaved edits on the second task, and Save tried to send them
  there. (#401)
- **A count of one reads in the singular:** "1 task", not "1 tasks", on the board column badge, on
  meeting records and in the Insights turnaround tooltip. (#403)

#### Search, people, notes and files

- **Japanese search with several words finds results again.** 0.13.1 looked for the whole query as
  one exact piece of text, so `ノースウィンド　経営` found nothing. Each word is now looked for on its
  own, anywhere in the title or text. (#396)
- **Search shows a task's description once** when it is also the task's text. (#412)
- **Emptying a stakeholder's email or notes clears them.** The dialog closed as if it saved, but
  the old values stayed. (#402)
- **A context note cannot be saved in a category that does not exist.** A typo made a folder the
  dashboard never showed, and the note disappeared from Context. Asking for the notes of such a
  category no longer makes a folder either. (#406, #412)
- **Deleting an attachment that is already gone** (removed in another tab, by an agent or in
  Finder) says it is not found instead of showing a server error. (#398)

#### Meetings, git and the server

- **The dashboard keeps running on a folder it cannot read or a symlink loop** in the workspace.
  The server exited, again on every restart and on switching to that workspace. (#397)
- **A meeting from your iPhone that holds an empty file is delivered.** It was refused on every
  retry, so it never reached the queue. (#404)
- **An upload to the meeting queue whose name ends in a dot is kept.** It was saved under a name
  the queue hides, and the next upload deleted it. (#405)
- **The changes view names each changed file and counts its lines as git does.** It gave every file
  the first file's name and counted header lines as changes. (#407) Staging, committing, the log
  and the diff in a workspace that is not a git repository answer plainly instead of with a server
  error. (#412)
- **`gtd use` refuses a file**, and `gtd start --port` refuses a value that is not a port
  (`3001abc`, `0`, `70000`) with a message that says what to use. (#412)

### Security

- **An installed dashboard trusts only its own address.** Pages served on `localhost:3000`, `:5173`
  and `:4173` (the development ports) were also allowed to call the API, so another program serving
  a page there could read and change the workspace from the browser. Those ports are now trusted
  only when the server runs from source (`npm run dev`). (#412)

## [0.13.1] - 2026-11-10

**Ids stay put, text stays as written.** A fix release with no new features. A deleted task or
person never hands its id to the next new one, a context note keeps its subfolders when it moves,
saving an output template no longer erases its body, Japanese words are found inside unspaced text,
text with `$$` or `$&` is saved as typed, and `gtd stop` never signals a process that is not your
dashboard.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.13.1-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.13.1.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.13.1-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.13.1`, or **Update and restart** in Settings. No schema
or agent instruction changes, so your workspace needs no upgrade. If a dashboard from 0.13.0 or
older is still running when you update with `npm`, the new `gtd stop` cannot confirm it is the
dashboard and leaves it alone: quit it yourself once, or stop it before you update.

### Fixed

#### Ids that never come back

- **A deleted task's id is never handed out again.** Deleting the newest task gave its id to the
  next new task, so old mentions, routine receipts and run history pointed at the wrong one. (#368)
- **A deleted person's id is never handed out again either**, so tasks and @mentions that named
  them do not move to the next new stakeholder. (#369, #382)
- **Two people added at the same moment get two ids.** Before, the second could silently replace
  the first. (#370)
- **Deleting several items at once keeps every id reserved.** Two deletions at the same time could
  lose one of the reservations. (#382)

#### Context notes and output templates

- **A context note keeps its subfolders when it changes category.** Only the files at the top of
  the note's folder moved, and its subfolders were deleted. (#367)
- **A note title without Latin letters gets its own id.** A title in Japanese, for example, gave no
  id at all, or only its digits, which an unrelated title could share. Such a title now gets a
  short ASCII id of its own, and the same title always gets the same one. (#381)
- **Saving an output template keeps the body of `output.md`.** Agents read that body, and every
  save from the dashboard replaced it with the description. A body you wrote is now kept. (#372)
- **A new output template cannot replace an existing one.** A name that differed only in case or
  punctuation took over the other template and its files. It is now refused with a message that
  says to edit the existing template or choose another name. (#371)

#### Search and meetings

- **Search finds Japanese words inside unspaced text.** With the SQLite index, a word inside a
  longer run of kanji or kana, in a title or in the text, was never found. (#379, #382)
- **Meeting search matches only what was said.** The header of a transcript copy could match a
  search and show a result with nothing to point at. (#380)
- **Transcript corrections with `$$`, `$&` or `$'` are saved as written.** They were read as
  replacement patterns, so the saved text differed from what you reviewed. (#375)

#### Dates

- **An unquoted `due_date` reads as the day.** Written without quotes, by hand or by an agent, it
  broke validation and was saved back as a timestamp. One already saved that way reads as its day
  again. (#373)
- **"Days ago" counts calendar days.** Something from last night said "0 days ago", and so did
  tomorrow morning. (#374)

#### The `gtd` command

- **`gtd stop` never signals a process that is not your dashboard.** After a crash or a reboot, a
  leftover `gtd.pid` could name an unrelated process that got the same PID. `gtd` now checks that
  the dashboard on the recorded port reports that PID, and otherwise says so and leaves the process
  alone. (#377, #382)
- **A `gtd.pid` written by older versions is read again.** A file holding only a PID was not
  recognized. (#378)
- **`gtd init` keeps `$$` and `$&` in your name and organization**, and text that looks like a
  placeholder inside them is kept as typed. (#376, #382)

### Changed

- **Dependency updates:** Electron 45.2.3, dugite 3.3.2 (the bundled git in the desktop app),
  express-rate-limit 8.7.3, mdast-util-to-markdown and build tools. (#345, #346, #347, #348)

## [0.13.0] - 2026-11-08

**Share what is ready, keep the rest in.** Context notes now carry a **sharing label**, and only
notes labelled shareable can be **shared as one Markdown file** or feed a deliverable that leaves
your organization. **Board > Share pack** puts the files you choose from your tasks into **one ZIP
with a README**, a **names and terms check** catches a misspelled name or an unexplained
abbreviation before a deliverable goes out, and your **iPhone can send meetings** to this computer
over your local network.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.13.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.13.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.13.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.13.0`, or **Update and restart** in Settings from 0.11.0
on. The context note schema gains the optional `sensitivity` field, and the agent instructions for
Claude Code, Codex and Copilot learn to respect sharing labels. The dashboard brings these up to date
when it opens a workspace, or run `gtd upgrade`. The instruction changes only add lines, so if you
changed your instructions file, the new version in **Settings > Instruction updates** is pure
additions to merge. A note without a label counts as internal, so existing notes need no work.

### Added

#### Sharing

- **Sharing labels on context notes.** The note editor has a **Sharing** field: shareable, internal
  or personal, and note cards show the label. A note with no label counts as internal, and only you
  make a note shareable. A label typed by hand that is not one of the three shows as unknown, is
  kept, and never counts as shareable. (#327)
- **Share context notes as one Markdown file.** **Share** on the Context page lists the notes
  labelled shareable. Tick the ones you want, **Preview** the exact text, then **Download .md**. The
  file holds each note's title and body, without frontmatter, HTML, images, link targets,
  attachments, related notes or sources. If a note changes after the preview, the download is
  refused until you preview again. A label cannot catch a private sentence inside a shareable note,
  so the preview is where to check. (#329)
- **Agents respect sharing labels.** In a deliverable that leaves your organization (a `public`
  task, or a stakeholder from another organization), agents use only facts from shareable notes and
  say what they left out. A personal note is never quoted in anything someone else will see. A
  context update can make a label stricter but never looser: the review flags such a proposal, and
  accepting or approving it is refused. (#330)
- **Share pack.** **Board > Share pack** gathers deliverables and attached files from your tasks
  into one ZIP for a colleague. Choose the files, put them in reading order, **Preview** the final
  list, edit the README and **Download ZIP**. A task's own text, logs, sources, notes and backups
  never go in, and confidentiality is shown as information, not as permission. If a file changes
  after the preview, the download is refused until you preview again. The README starts in the
  dashboard's language. (#320, #337)

#### Before a deliverable goes out

- **Check names and terms.** Under a task's Deliverables, **Check names and terms** reads a
  Markdown, HTML or text deliverable and lists words close to a known stakeholder name ("Did you
  mean …?") and abbreviations that are neither in the glossary nor defined in the text, each with
  its line and a snippet. **Dismiss** what is fine, and the check remembers it for that deliverable.
  It is advisory and local: it changes nothing, blocks nothing, and uses no AI and no network.
  (#328)

#### Meetings and people

- **Receive meetings from your iPhone.** In **Settings > Devices**, choose **Connect an iPhone** and
  scan the code with Meetlaud. While Meetlaud is open, new meetings arrive in the meeting queue over
  your local network, encrypted, with no account and no cloud. It is off by default, the pairing
  code works once for five minutes, and the dashboard itself stays on this computer only. How it works: [docs/device-inbox.md](docs/device-inbox.md).
  (#331, #342)
- **The latest meeting with a person.** A person's page shows the newest confirmed meeting record
  that lists them as an attendee, with its date and a link. Meetings still in review, expected
  participants and names in a transcript do not count, and it is not proof that you attended. (#319)

### Changed

- **A context note's title must be new across all categories.** Creating a note whose title exists
  in the same category used to replace that note, and in another category it shared the other
  note's id, so saving, relabelling or deleting one changed the other. Both are now refused with a
  message that says where the existing note is. Workspaces that already have such a pair keep it;
  rename one note's folder to separate them. (#327, #333)
- **The Context folder download is now called "Download raw folder, unfiltered (.zip)"**, so it is
  not mistaken for Share. (#329)
- **A task's Files tab no longer lists hidden files** (names that start with a dot), as the folder
  ZIP and the share pack already did. (#328)

### Fixed

- **A save from an older version of a task no longer undoes Request changes.** A task page opened
  before someone used **Request changes**, or before an agent updated the task, saved its draft
  over the newer task and put it back in review with the feedback still open. The page now says the
  task changed, keeps your draft and offers **Load latest version**. Other failed saves are shown
  instead of being ignored. (#325)
- **A board drag from an out-of-date card no longer undoes Request changes.** A card that still
  showed In review could move a task you had just sent back to Done, with its feedback open. The
  board now says the task changed and leaves it where it is. (#334)
- **A task with an unquoted `updated_at` can be saved again.** Written without quotes, by hand or
  by an agent, the date never matched, so every save, **Request changes** and **Waiting for** said
  the task had changed. (#332)
- **A busy task keeps your draft.** When another writer held the task for a moment, the page said
  the task had changed and offered to drop your draft. It now says to save again in a moment.
  (#336)
- **An archived task opens read-only.** Opened from the board's Archive tab or a meeting's related
  work, it looked editable and every action failed with "Task not found". It now shows a notice and
  no editing controls, and its deliverables still open. (#336)
- **An archived task's deliverable links work.** Archiving moved the task's folder but kept the old
  path, so **Open** and the preview pointed at nothing. New archives update the path, and tasks
  archived before this show the right one without being rewritten. (#323)
- **Cleanup leaves a reopened task alone.** System cleanup could archive or delete a task that was
  reopened, or got **Request changes**, between its check and its action. (#324)
- **Search opens the context note you chose**, not just the Context page, also when the note was
  created after the page loaded. A note that no longer exists says so. (#321, #335)
- **A hand-written `__proto__` label no longer breaks the Context page.** It shows as an unknown
  label. (#335)
- **Dates and messages follow the dashboard's language.** The latest-meeting date and the
  change-request times used the computer's locale, and messages from **Request changes**, **Waiting
  for** and the share pack, like other server messages in error notices, were always in English.
  (#322, #337)
- **On macOS, a workspace path written as `/System/Volumes/Data/…` is no longer reported as not
  trusted.** That spelling and the short one are the same folder, and Claude Code files trust under
  the short one, so the dashboard refused every run of a trusted workspace and its advice to trust
  the folder could not help. The same goes for a git worktree whose bookkeeping uses the other
  spelling. (#339, #342)
- **Runs work when `ESB_WORKSPACE_PATH` is a relative path.** Claude Code runs inside the
  workspace, so the relative path the runner gave it for its settings file pointed inside the
  workspace a second time, and every run stopped at once with "The analysis did not finish". The
  server now resolves the workspace path to an absolute one, from the environment variable and from
  `~/.gtd/config.json`. (#338)

## [0.12.0] - 2026-11-07

**In your language, with your feedback on the record.** The dashboard now speaks **Japanese,
Portuguese and Spanish** as well as English. A task in review takes your **feedback right on the
task**, a task can say **what it is waiting for and when to follow up**, and after you correct a
meeting you can see **which work used it**.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.12.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.12.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.12.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.12.0`, or **Update and restart** in Settings from 0.11.0
on. The task schema gains the optional `change_requests` and `waiting` fields, and the agent
instructions for Claude Code, Codex and Copilot learn to work through change requests. The dashboard
brings these up to date when it opens a workspace, or run `gtd upgrade`. If you changed your
instructions file, it is kept: **Settings > Instruction updates** shows the new version to merge.
Existing tasks keep working as they are.

### Added

#### Your language

- **The dashboard in four languages.** Every screen, dialog and notice is available in English,
  Japanese, Brazilian Portuguese and Latin American Spanish. It follows the language of your system
  or browser, and **Settings** lets you pick one. Your choice applies across workspaces and takes
  effect without a restart. Some text can still appear in English, and the `gtd` command stays in
  English for now. (#305)
- **READMEs in Japanese, Portuguese and Spanish.** Each one is a short version of the English
  README. (#305)

#### Review and follow-up

- **Request changes on a task in review.** **Request changes** (Work tab) records your feedback in
  the task, with the date, and moves the task back to In progress in one step. It starts no agent.
  The next agent run reads every open request, addresses it and marks it addressed, so the feedback
  stays with the task instead of getting lost in a chat. (#315)
- **Say what a task is waiting for.** **Set waiting** records what the task waits for, from whom
  (a stakeholder or anyone else), since when, and an optional follow-up date separate from the due
  date. The board card shows **Waiting**. Once the follow-up date comes, the task appears under
  **Needs attention** on Situation as **FOLLOW UP**. It never changes the status, so other work can
  go on, and **Resolve** clears it. (#316)

#### After you correct a meeting

- **See the work that used a meeting.** A meeting's **Tasks** tab now has **Check related work**:
  every task, active or archived, that pinned the meeting, mentions it or was made from its action
  items, with how each one stands now (changes to review, an earlier version that is still valid,
  not pinned yet, and so on) and its complete deliverables. It changes nothing: open a task to
  look. (#312)

#### Instruction updates

- **See and settle new instructions in Settings.** When you changed an app file such as `CLAUDE.md`
  or `AGENTS.md` and the app ships a newer version, **Settings > Instruction updates** lists it.
  **Compare** shows yours against the app's. Once you have merged what you want, **I merged it**
  removes the `.new` file, and none comes back until a later release changes that file. (#314)

### Fixed

- **The dashboard warns before a run when Claude Code does not trust the workspace folder itself.**
  Claude Code applies a workspace's permission rules only when it trusts that folder (inside a git
  repository, the repository's root), not another folder further up. The dashboard also counted a
  trusted folder further up, so **Run analysis**, **Apply with Claude Code** and the meeting
  digest's analysis started and stopped within a second. It now shows the trust problem before the
  run, with the steps to fix it. (#306, #313)
- **Search finds words inside context notes.** Search only looked at a note's title and tags. No
  action needed: existing notes are found right away. (#307)
- **Enter opens the search result you highlighted.** With mixed result types it could open a
  different one. An older answer can no longer replace newer results, and a failed search now says
  so instead of showing "No results". (#308)
- **The `.new` copy stays current.** After the first conflict on a file you changed, the `.new`
  beside it was never refreshed, so you could be comparing against an old release. It now follows
  each release, and a `.new` you edited yourself is left alone. (#309)
- **A task's Files tab says when it could not load.** A failed request showed "No files attached",
  which looked like the files were gone. It now shows an error with **Try again**. (#310)
- **Validation flags a complete deliverable whose file won't open.** A wrong `file_path` passed
  silently and the dashboard showed a link that returned 404. It is now a warning that says what to
  fix, so a workspace that had this problem may show new warnings. (#311)

## [0.11.0] - 2026-11-05

Get Things Done now **updates itself from the app**, lets you **shape the Kanban board** the way
you work, and lets you **dictate into text fields**, transcribed offline on your computer.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.11.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.11.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.11.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or newer update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.11.0` (or, from 0.11.0 on, **Update and restart** in
Settings). The workspace task schema gains an optional `board_column` field. The dashboard adds it
when it opens a workspace, or run `gtd upgrade`. Existing tasks and statuses keep working as they are.

### Added

#### Update from the app

- **Update and restart from Settings.** When Get Things Done was installed with `npm install -g`,
  **Settings > Updates** and the new version notice offer **Update and restart**: it installs the
  version it found, runs `gtd upgrade` and starts the dashboard again, and the page reconnects by
  itself. If npm fails, the version you had starts again and Settings says why. It works for a
  dashboard started with `gtd start`; elsewhere it says why not, and **How to update** still shows
  the commands to run yourself. (#296)
- **Restart to update in the desktop app.** A signed desktop app downloads a new version by itself,
  shows the progress in Settings > Updates, and offers **Restart to update** when it is ready. If
  the installer fails, **Restart to update** tries again. (#297)
- **It waits for what is running.** An update never restarts in the middle of a recording, a
  transcription, a dictation or an AI tool run. It waits until they finish, and new ones can't
  start once it begins. When the app can't tell whether something is running, it does not
  restart. (#296, #297)

#### Your board, your columns

- **Edit the board's columns.** **Edit columns…** on the Kanban board renames, adds, removes and
  reorders columns (drag a row, or use **Move up** and **Move down**). Each column says which
  status a task gets when you drop it there, so tasks, agents, Insights and the Agent Floor keep
  the statuses they know. (#301)
- **Two columns, one status.** "In Progress" and "Waiting on others" can both mean in progress: a
  task dropped in one remembers it in the new optional `board_column` field and stays there. (#301)
- **Nothing gets lost.** A new column only holds the tasks you drop in it. Removing a column never
  changes a task, and tasks no column shows stay in the List view ("N not in a column"). Columns
  are saved per workspace in `.situation-board/ui-preferences.json`, next to the sidebar order;
  **Reset to default** brings back the four columns. (#301)

#### Dictate instead of typing

- **Dictate into text fields.** **Dictate** (the microphone icon) under a field records your voice
  and adds the words when you press **Stop**: a new task's Objective, a context note's Content, the
  Notes for the agent of an imported context update, and a stakeholder's What matters and Notes.
  Up to five minutes at a time. While it records, the field shows the same red dot, time and
  **Stop** as a meeting recording. (#302)
- **Offline, on this computer.** It uses a transcription model you downloaded in **Settings >
  Transcription**, in the language set there (pick one next to the button when you have several;
  the choice is remembered in this browser). The clip goes to a private temporary file and is
  removed once it is transcribed. (#302)

### Fixed

- **The dashboard no longer opens as a blank page after a burst of requests.** The local request
  budget (3000 a minute, against runaway scripts) now counts the API only. It also counted the
  page's own scripts and styles, and a refused one left an empty page with no message. (#299)
- **Links from other websites open the dashboard.** A link to the dashboard from another
  site (a chat, a wiki) now opens it, while requests to the API from other sites stay blocked.
  (#299)
- **A run-finished notice opens the update in the right workspace.** When you switched workspaces
  after starting a run, a click on its notice now opens the update in the workspace where it ran.
  (#298)

## [0.10.0] - 2026-11-04

Get Things Done now **runs the next step for you and tells you when it is your move**. A context
update's analysis or apply starts from the dashboard with one button, shows what the agent is doing
while it goes, and sends you a notification when it is done. The app also **recognizes the voices of
people you know**, with their consent, and suggests their names in new transcripts. And it now
**says when a new version is out** and how to update.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.10.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.10.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.10.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 or 0.9.0 update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.10.0`. No workspace files changed in this release, so
`gtd upgrade` is not needed this time (running it does no harm).

### Added

#### Context updates that run themselves

- **Run the next step from the dashboard.** When Claude Code is installed and signed in, a ready
  update's main action is **Run analysis**, and an approved one's is **Apply with Claude Code**. The
  command to copy is still one click away under **Or run it yourself**, for Codex, Copilot or your
  own terminal. When the dashboard can't run it, it says why and copying becomes the main action.
  (#290)
- **See what the agent is doing.** While a run goes, the Next box shows how long it has been going
  and the step it is on ("Step 7 · Reading `context/…/note.md`"), with **Stop analysis**. **Show
  details** lists the last 50 steps. A step names only the tool and an existing file or folder in
  your workspace: never file contents, search terms, commands or tool output, and nothing is
  saved once the run ends. (#292)
- **Know whose move it is.** Next to the title of the updates list, **ready for you** (proposals to
  review, approved updates to apply) and **to analyze** each take you to their group. The dot on
  **Context** and the count on **Import & review** now count only what is ready for you, so they go up
  exactly when an analysis finishes. (#289)
- **Get told when a run finishes.** When an analysis or apply you started from the dashboard is done
  while you are in another app or tab, you get a notification: a system one in the desktop app, a
  browser one once you allow it. A click opens the update. Turn it off in **Settings >
  Notifications**. (#289)

#### Recognize known voices

- **"Sounds like Kim Park".** Once you name a speaker with a stakeholder, **Remember voice** asks for
  that person's consent, then remembers their voice on this computer. Later transcripts, and
  Transcribe again, suggest the name next to the speaker: **Use** names them, **Not them** hides the
  hint. It only suggests; nobody is named without your click. Off by default, in **Settings >
  Transcription > Recognize known voices**. (#293)
- **Your voices stay yours.** Voices are kept outside the workspace, in `~/.gtd/voiceprints/`, never
  in git, and only for the workspace they were recorded in. A stakeholder's page shows the consent
  (who recorded it and when) and every sample with the meeting it came from; remove one, or **Forget
  voice**. Deleting a stakeholder forgets their voice too. Details and privacy notes:
  [Recognize known voices](docs/voiceprints.md). (#293, #294)

#### Updates

- **Know when a new version is out.** **Settings > Updates** shows your version, whether a newer one
  is out, and exactly how to update this install (with a Copy button for the npm commands). A notice
  at the top says so once per version, never while a recording, a transcription or an AI tool run is
  going; **Later** hides it for that version. It asks the npm registry (or GitHub, in the desktop
  app) once a day, and nothing from your workspace goes with it; turn it off in the same place. The
  desktop app that updates itself keeps its own updater. (#288)

### Fixed

- **The GPU model says up front why it can't be chosen yet.** In Settings > Transcription, Whisper
  Turbo (GPU) shows a badge and the reason under its description ("Test speed to use it"), and the
  next step is the main button, instead of a radio that looked choosable and did nothing. (#285)

## [0.9.0] - 2026-11-03

Get Things Done now **keeps your meetings as a memory you can search, correct and build on**. Every
meeting, recorded or imported, has a page of its own: read and search what was said, play the
recording from any line, and see the record you confirmed. When the record or the transcript got
something wrong, suggest a correction and review it like any other change; the version before always
stays. Tasks can use one or several meetings as sources, and keep exactly the text they were given.

Meeting text is kept only if you choose to keep it, stays on your computer, and is left out of git.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.9.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.9.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.9.0-unsigned-preview.exe`

The Mac apps installed from 0.8.0 update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.9.0`.

### Added

#### Meeting history

- **Every meeting in one list.** The Meetings page lists queued and reviewed meetings together, newest
  first, with filters for what needs you, what is in progress and what is reviewed. Each meeting opens
  in its own dialog with **Transcript**, **Record**, **Tasks** and **Files** tabs and the steps it
  went through, from recorded to reviewed. A record still under review is shown as provisional. (#244)
- **Keep meeting transcripts and notes.** Until now a meeting's text was deleted once its review was
  done. You now choose: keep it, and System cleanup's new **Meetings** rule moves each meeting to the
  trash 180 days after it took place (change it in Routines > System cleanup). **Keep this meeting**
  keeps one longer, and you can delete one yourself at any time. The trash holds it 30 more days, so
  it can be restored. Confirmed records stay even when the text goes, and each record keeps the id of
  its meeting once its update is done, so links never move later. (#244, #247)
- **Find a meeting by what was said in it.** The Meetings search also looks inside transcripts and
  notes: every word, any case, full-width and half-width alike, Japanese included. Results show the
  best place with the words marked, and opening one goes straight to that line. (#253)
- **Play a recording from its transcript.** With **Keep recordings after transcription** on, the
  Transcript tab has a player: click a time to play from there, and the line being heard is marked.
  (#250)
- **Transcribe again.** A reviewed meeting whose recording is kept can be transcribed again with
  another downloaded model, from its **Files** tab. The result is added as a new version: the
  transcript you reviewed stays in use until you choose **Use this version**, and the confirmed record
  does not change by itself. Queued recordings always go first. (#269, #271)
- **Numbered turns.** Transcripts made from now on number each turn
  (`#12 [00:14:03 → 00:14:21] Speaker 2`), so a correction can point at exactly where a word changes.
  Older transcripts are read the same way. (#270)

#### Correcting what a meeting says

- **The analysis says what it is not sure of.** A meeting record can list its doubts: a name that
  sounds like a stakeholder's but is spelled differently, a term that may be in your glossary. The
  review shows a **Not sure** badge next to each, with the reason and a suggestion, before you
  confirm. (#248)
- **Suggest corrections** on a confirmed meeting record. It opens a correction for your AI tool to
  analyze, from the meeting's own pinned files, your stakeholders and glossary. You review it like any
  context update; approving it makes the corrected record the current one, and the original stays.
  (#249, #252)
- **Use a suggestion, or take it back.** Changes the analysis was not sure of are no longer only
  listed: use the right ones with **Use suggestion**, and **Undo** puts the old value back. (#266)
- **Fix misheard words in the transcript too.** A correction can also change words in the meeting's
  transcript (never a speaker or a time). Its Transcript section shows each change in its line,
  before and after. Approving writes the fixed text as a new version; the version before stays one
  click away. (#270, #273, #275)
- **Check the context for old values.** After a correction, **Check the context** opens a follow-up
  for your AI tool to find notes in `context/` and `stakeholders/` that still use the old name or
  term, and propose fixes you review as usual. (#265)

#### Tasks that use meetings

- **Make a task from meetings.** Mention a meeting in a task with `@` (a new **Meetings** tab), or
  tick several meetings in the list and choose **Create deliverable**. When the task is saved, the
  dashboard pins which transcripts and notes the agent may read, with their SHA-256, and the record
  as it was. The task page shows when a source or the record changed since; **Refresh sources** pins
  again and keeps the earlier selection. Each run reads its own sheet, so a later refresh never
  changes what an earlier run used. (#245)
- **A task from a meeting action knows where it came from**, and says when the meeting record has
  been corrected since, without changing the task. (#254)

### Changed

- **A reviewed meeting gets its own folder.** With meeting text kept, a meeting's transcripts and
  notes move out of `context-updates/` into `meetings/<id>/` once its review is done, listed with
  their SHA-256 in `meeting.json`. `meetings/` is left out of git. Meetings kept before stay where they
  are and still open, play and search as before. (#267)
- **Kept recordings live with their meeting.** With Keep recordings on, a recording moves into its
  meeting's folder with its transcript once the review is done, instead of keeping every material of
  the digest. The Meetings rule now covers recordings too, and deleting a meeting moves its whole
  folder to the trash. (#268)
- **Clear words about what agents can read.** Agents are told to read a meeting only when a task
  names it, and the sources sheet lists exactly which files. That is an instruction, not a lock: an
  agent can read any file in your workspace. The Meetings page and the docs now say so. (#280)
- **One look for controls and headings** across tasks, stakeholders, settings and meetings. (#251)
- **The README** now explains Get Things Done as work memory for your AI tools, with new screenshots
  and a full [user guide](docs/user-guide.md). (#274)
- Dependencies: Electron 45.2.0 (#258), electron-builder 26.18.0 (#257), electron-updater 6.8.11
  (#259), eslint 10.14.0, express-rate-limit 8.7.2, react-router-dom 7.18.5 (#263),
  @inquirer/prompts 8.7.5 (#264).

### Fixed

- **One task per action item, even from two dashboards at once.** Two dashboards could both see "no
  task yet" and each make one. (#249)
- **Deleting a meeting always leaves a way to restore it**, even when saving that it was deleted
  fails, or the app stops half way. (#276)
- **A task keeps its meeting text after a new version is chosen**, also when it was made while the
  meeting was still under review. (#277)
- **Versions of a meeting never share a file**, so editing one version's file leaves the others as
  they were, and every file kept is checked against the hash recorded for it. (#278)
- **A meeting folder holding a link to another folder is never read.** (#279)
- **Choosing a meeting's version updates every open dashboard**, not only the one you clicked in.
  (#281)
- **Transcribe again never mixes up two requests**, loses a running job, or drops a finished
  transcript it could not save at once. (#271)
- **A review choice saved just before an approval is never overtaken by it.** (#282)
- For contributors: steadier timing in the GPU helper test (#272); `actions/download-artifact` 8
  (#255).

## [0.8.0] - 2026-11-02

Get Things Done now **records your meetings and turns them into memory**. Click **Record**, follow
the live transcript, and the app transcribes the meeting on your computer, tells the speakers apart
and collects the day's meetings into one digest. Claude Code can then analyze that digest and apply
what you approved, right from the dashboard, on your own Claude plan. Audio and transcripts stay on
your computer: only an analysis you start (or switch on) uses Claude Code.

The dashboard also has a new, consistent look that works on a phone, and a sidebar you can arrange
yourself.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.8.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.8.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.8.0-unsigned-preview.exe` (see the note at the end)

The Mac apps installed from 0.7.0 update themselves to this release. With `npm`:
`npm install -g @bertonha/getthingsdone@0.8.0`.

### Added

#### Record and transcribe meetings

- **Record a meeting** from the microphone, in the browser and in the desktop app. Start it with
  one click: **Record** in the top bar of every page, ⌘K, the desktop menu-bar menu, or **Record
  this meeting** on a meeting-prep task. The dialog is named after when you clicked (for example
  `Meeting 2026-11-01 14:30`), takes who is expected and the spoken language for that meeting, and
  asks you to confirm everyone was told. Audio is saved to disk as it arrives, so a closed page or a
  crash keeps what was saved, and an interrupted recording can be finished later. A banner on every
  page shows what is saved and warns about gaps, silence or a microphone that went away. On macOS,
  **REC** shows in the menu bar while recording. (#176, #177, #178, #181, #186, #232, #238)
- **The computer's sound too, in the desktop app.** A recording can also take the sound of the
  computer, so the other people in a video call are recorded even when you wear headphones. Works
  on Windows and on macOS 14.2 or later (it asks once for *System Audio Recording*), with no extra
  driver. In a browser only the microphone is recorded. (#179)
- **A Meetings page** with the recording, its live transcript and the meeting queue in one place.
  The queue shows newest first, with times, five at a time and a search. **Read it** opens any
  meeting's transcript, and **Make digest now** sits beside the queue with the time of the next
  digest. (#184, #195, #197, #218)
- **Offline transcription.** Download a model in **Settings > Transcription** and recordings are
  transcribed on this computer, nothing sent anywhere:
  - **Whisper large-v3-turbo** (default): accurate, full punctuation, 100 languages.
  - **Whisper large-v3**: the most accurate, also of short remarks, but slow.
  - **SenseVoice**: very fast and light, five languages (English, Japanese, Chinese, Korean,
    Cantonese).

  Each model lists every language it has. Downloads show progress, can be cancelled, continue where
  they stopped, and a second one waits its turn. Besides recordings made in the app you can queue
  WAV files, and on a Mac also M4A, MP3, AAC, FLAC, AIFF and CAF. A transcription can be stopped and
  tried again, and a partial transcript can still be used. (#164, #165, #167, #168, #188, #189,
  #190, #192)
- **Test speed** on each downloaded model says how long an hour of meeting takes on this computer,
  and recommends a model for it. (#180)
- **A live transcript while you record.** Choose a live model in Settings. At Stop, when the live
  text covered the whole meeting it becomes the transcript; otherwise the chosen model transcribes
  the recording again and the live text stays as a draft you can use meanwhile. Transcripts keep
  more context around each part, and text a model repeated in a loop is marked. (#182, #183, #194)
- **The spoken language, during the meeting.** Change it from the recording banner or the desktop
  menu-bar menu, and both transcripts follow from that moment. When the meeting sounds like another
  language, the app suggests it ("This sounds like Japanese, but the language is set to English"),
  with **Switch** and **Keep**. (#193, #231)
- **Who spoke when.** An optional speaker model (41 MB) marks Speaker 1, Speaker 2 and so on in a
  transcript. Name them on the Meetings page with a stakeholder or any name; the meeting's expected
  participants are offered first, and the digest passes your names on. (#196, #217, #229)
- **Whisper Turbo on the GPU, in the Apple Silicon app.** A built-in engine on
  [whisper.cpp](https://github.com/ggml-org/whisper.cpp) runs Whisper on the graphics chip. It can
  be chosen once **Test speed** shows it really runs there, also as the live model. If the GPU fails,
  the recording is transcribed again on the CPU and the transcript says so. (#219, #234, #235, #236)
- **A recording comes first.** Starting a recording pauses the transcription of an earlier meeting,
  so the live transcript starts at once; the earlier one goes back in line. (#233)

#### Meeting digest and context updates

- **A meeting digest.** Import gets **Add to the meeting digest**, and a built-in **Meeting digest**
  routine (working days at 18:00 by default) turns the queued meetings into one context update.
  There is one open digest at a time, with a limit on meetings and on text per digest, so long
  meetings are analyzed one by one instead of all at once. A meeting leaves the queue only once the
  digest is checked to hold it. Opt-in: a digest right after each meeting, and analyzing each new
  digest automatically. A recording goes with the queue once its transcript is in a digest, unless
  **Keep recordings after transcription** is on. (#155, #157, #160, #161, #162, #173)
- **Meeting records in context updates.** The analysis can add one record per meeting (attendees,
  decisions, open questions, action items), which you confirm or reject on its own. Confirmed
  records are kept by System cleanup. **Create task** on an action item opens the New task form
  filled in from it. (#145, #147)
- **Readable transcripts from meeting exports.** A WebVTT file (Teams, Zoom, Meet) or a Word document,
  such as a Teams transcript, added to a context update gets a readable text copy next to it, with
  every word and speaker label kept as written. (#149, #153)
- **Run analysis and Apply from the dashboard with Claude Code.** A ready context update gets **Run
  analysis with Claude Code**, an approved one **Apply with Claude Code**. They run the workspace's
  own `/gtd-context-analyze` and `/gtd-context-apply` with the installed Claude Code and your Claude
  plan, never an API key. Apply can write only the files you accepted. You see progress, can stop a
  run, and can continue an apply that stopped half way. (#151, #152)
- **Context updates are easier to find.** Filter by type, search by title or ID, and page through
  the history. Updates waiting for your review are shown at the top. (#171, #204)
- **A Kaizen is a context update.** After a rework, the note the agent writes opens as a context
  update, shows its root cause first, and is reviewed and applied like any other update. (#174)

#### Dashboard

- **Customize the sidebar.** Right click the sidebar, use **Customize sidebar** (shown at its
  bottom edge when you point at the sidebar), or go to **Settings → Appearance → Sidebar**. Drag
  items, or use the arrow buttons, to change their order inside a group, and hide the ones you never
  use. Hidden items stay one click away under **More**, which also shows their dots, so a broken
  routine is never hidden with its item. Situation and Settings are always shown. **Reset to
  default** brings the standard sidebar back. The order is saved in the workspace
  (`.situation-board/ui-preferences.json`), so it follows you between the browser, the desktop app
  and other computers, and items from future releases show up in their default place. (#200)
- **A picture for each workspace**, so you can tell them apart in the sidebar and the workspace
  switcher. Pick an image in Settings and crop it; it stays on this computer, outside the workspace
  folder. (#156)

### Changed

- **One look across the dashboard.** Every page now uses the same width, spacing, cards, buttons,
  fields, dialogs and messages, and works on a phone: task details, templates, settings and Context
  no longer squeeze or run off the screen. Deleting something asks in the app instead of a browser
  pop-up, and errors say what to do next. Muted, warning, success and info text and the edges of
  fields have more contrast, to meet WCAG AA in light and dark. The Meetings page and the
  **Record a meeting** dialog follow the same layout as the rest. (#237, #240)
- **The sidebar is grouped by job and ordered by how often you use it.** Your daily work comes
  first (Situation, Board, Meetings, Insights), then **Memory**, what the agents read before
  they write (Context, Stakeholders, Output templates), then **Automation**, what you set up
  once (Agents & Skills, Routines, Agent Floor when it is on). Profile and Settings stay at
  the bottom. In the collapsed sidebar the group headings become thin dividers. "Outputs" is
  now called "Output templates", like its page. (#199)
- **Workspaces keep their agent files up to date.** Each time a workspace opens in the dashboard or
  the desktop app, it gets this version's agent instructions and commands, as `gtd upgrade` does.
  Files you edited yourself are kept. (#198)
- **The Claude Code agents use the latest Opus.** The four agents in a workspace now use `opus`,
  which Claude Code resolves to the newest Opus model (Opus 5.5 today). (#237)
- **Deleting a context update moves it to the trash** (`.situation-board/trash/`) instead of erasing
  it, so a digest's recordings, transcripts and speaker names can still be got back. The confirmation
  says when a digest holds the only copy. (#220)

### Removed

- **The separate Kaizen screen, its API and `/gtd-kaizen`.** Kaizen notes now open as context
  updates (see above), and `/kaizen` redirects to Context updates. Notes finished before this release
  stay in `kaizen/` and still count in Insights. `gtd upgrade` now removes files the app no longer
  ships, but only when they are still exactly as installed; a copy you changed is kept and listed.
  (#175)

### Fixed

- **Mac automatic updates.** Release files are uploaded under the names the update manifests use,
  and a release now fails if a manifest points to a file that is missing, so installed apps can
  always download the next version. (#148)
- **Uploaded files keep Japanese, Portuguese and other non-English names**, instead of turning them
  into underscores. (#223)
- **Errors show the server's message** instead of a bare "Error" or "Bad Request". (#221)
- **Settings > About shows the app's real version**, not "1.0.0". (#225)
- **A deleted context update's ID is never given out again**, so receipts and run history never
  describe a different update. (#226)
- **The meeting queue never stalls:** a live transcript that gets no audio for a minute lets go of
  the engine, a recording waiting for a missing model offers the model chosen now, and the next
  recording starts as soon as the engine is free. (#227)
- **A transcript without words is partial**, not "Complete", and Settings says when the chosen model
  lacks the chosen language. (#228)
- **Clearer wording** across Meetings, Transcription and Import, for example model names instead of
  IDs, seconds for short recordings, and a disabled **Delete** that says why. (#159, #222, #230)
- **The Context dot no longer stays after you delete an update.** Deleting, closing, approving or
  reopening a context update now refreshes the sidebar dot and "Waiting on you" at once, instead of
  waiting for the file watcher. When the live connection to the server drops and comes back, the
  dashboard reads everything again, so nothing that changed meanwhile stays out of date. (#202)
- **Stage and commit wait for a git lock that goes away** instead of failing with a 500. (#185)
- **System cleanup keeps your unsaved changes** when the Routines page refreshes, so a new schedule
  chosen before Preview is the one saved. (#241)
- For contributors: steadier timing in tests (#158, #163, #166, #172), the git lock test passes with
  commit signing on (#224), the packaged smoke test prints the server log when a check fails (#170),
  unsigned Mac builds on `main` pass again (#154), and the real-model CI job records a meeting
  offline all the way to one digest (#187). New checks: `npm run test:design` (in `npm test`) and
  `npm run test:visual`, see `docs/design-system.md` (#237). New dependency:
  `sherpa-onnx-node` 2.0.1 for offline transcription (#165).

## [0.7.0] - 2026-10-29

Get Things Done now comes as a **desktop app for Mac and Windows**: download it, open it, and a
short setup creates your workspace. Nothing else to install, no terminal. The browser version
(`gtd start`) works exactly as before and shares the same workspaces.

**Download** (below, under Assets):
- **Mac with Apple Silicon** (M1 and newer): `Get-Things-Done-0.7.0-arm64.dmg`
- **Mac with Intel**: `Get-Things-Done-0.7.0.dmg`
- **Windows 10/11**: `Get-Things-Done-Setup-0.7.0-unsigned-preview.exe` (see the note at the end)

The Mac apps are signed and notarized by Apple and update themselves from new releases.

### Added

- **Desktop app for Mac and Windows (preview).** The same server, dashboard and templates as
  `gtd start`, in an app that needs nothing else installed: no Node, no git, no terminal. It
  keeps running in the tray so routines run on schedule, opens web links in your browser and
  blocks everything else, and asks where to save downloads. Folder choices and "open the
  workspace folder" use the system dialogs. A portable git ships inside the app. (#128, #136, #137)
- **Installers built and tested in CI.** Mac (Apple Silicon and Intel: DMG and ZIP) and Windows
  (one-click, no admin rights). Each packaged app is started as a new user would, with an empty
  home folder and no git installed, and must set up a workspace, create a task and use its
  bundled git. (#139, #141)
- **Signed releases and automatic updates for the desktop app.** Version tags build signed and
  notarized Mac installers and attach them to the GitHub release; installed apps update
  themselves from GitHub Releases. Windows installers are attached as an unsigned preview, without
  auto-update, until Windows signing is set up. (#142)
- **First-run setup screen.** Until a workspace is open, the dashboard shows a short setup:
  create a new workspace or open an existing one, your name and role, and which AI assistants to
  prepare it for (installed ones are found and preselected). It works in the browser and in the
  desktop app, so `gtd init` is no longer the only way to start. Before, the dashboard only said
  "check that the backend is running". (#138)

### Changed

- **Search uses Node's built-in SQLite** (`node:sqlite`, Node 22.13 and newer) instead of the
  native `better-sqlite3` module, so there is nothing native to install or rebuild and the
  desktop app gets full-text search. On Node 20 search uses the in-memory scan, as before. (#140)
- **Git is optional on every computer.** Without a git program, git features are hidden, git
  routes answer `503` with a clear message, and Settings says git is not installed instead of
  showing it as active. New `git_installed` field in the workspace and git responses. (#126)
- Releases publish to npm only after the signed desktop installers are built, checked and attached
  to the release, so an npm version never appears without its installers. (#144)
- For contributors: `server/src/server.ts` exports `startServer()`, so any host (the CLI entry,
  the desktop app) runs the same server in-process; `gtd start` starts it with the Node that runs
  the CLI instead of the first `node` on PATH. (#125) Dependencies: Electron 45 (#129),
  TypeScript 7 for the desktop shell (#130), `@vitejs/plugin-react` 6 (#133), `@types/uuid` 11 (#135).

### Fixed

- **Security headers:** the dashboard is served with a Content Security Policy, and the local
  API has a generous rate limit. (#127)
- **Names with quotes** no longer break `workspace.yaml` or the profile (also from `gtd init`),
  and renaming a workspace keeps `$` characters as typed. (#138)
- **Windows:** the file watcher ignores `.git` folders, and "Open Claude Code" works for
  workspace folders with `&` or `%` in their name. (#124)

## [0.6.0] - 2026-10-28

### Added

- **System cleanup, a built-in routine.** It sits at the top of the Routines page and
  runs on the same triggers and lock as your routines (dashboard, `gtd routines run`).
  By default it runs every Monday at 09:00 and only suggests; it moves no file. (#116)
  - **Memory review:** scans context notes and stakeholders for likely duplicates,
    empty notes and notes not updated in 180 days, and opens a context update tagged
    `origin: system-cleanup`, `kind: memory-review`, shown with a **System cleanup**
    badge. `/gtd-context-analyze` then proposes merges, moves and removals. One review
    at a time; none in an empty workspace.
  - **File cleanup, opt-in per type:** finished tasks, archived tasks, finished context
    updates, closed kaizen proposals and the trash, each with its own age and action
    (archive, move to trash, delete permanently). Only finished items, counted from
    their own date; items without a trustworthy date, symlinks, tasks tagged `keep`
    and updates whose materials you kept are skipped. At most 200 items per run.
  - A preview in the settings dialog shows what a run would do, and turning on
    permanent deletion asks once with the count. Settings also has a "Cleanup and
    retention" summary that links here.
- **Context update proposals can remove a file.** The dashboard moves the target (a
  context note with its folder) to the trash after approval; agents never delete. When
  removals are all you accepted, approving finishes the update straight away. A removal
  is held back when another accepted change of the same update failed. (#116)
- **Prepare a meeting from a stakeholder's page.** A **Prepare meeting** button on a
  stakeholder's page (and in the org chart profile dialog) opens the New task form
  already filled in: a "Prepare: meeting with <name>" title, an objective to complete,
  the person as stakeholder, a Meeting brief output and the `meeting-prep` agent.
  Everything stays editable and nothing runs until you save. (#113)
- **Keep a context update's original files.** A "Keep the original files after this
  update finishes" option keeps the imported materials through apply, close and
  cleanup until you release them. Drafts in `proposals/` are still deleted. Backed by
  `PUT /api/context-updates/:id/keep-materials`. (#104)
- **Encrypted Office files are flagged up front.** Word, Excel and PowerPoint files
  protected by a sensitivity label or a password are detected on upload, in file
  lists, in the execution package and as a validation warning, instead of failing
  when an agent tries to read them. Nothing is decrypted; legacy `.doc/.xls/.ppt` and
  PDFs are not checked. (#106)

### Changed

- Dependencies: qs 6.17 (#114).
- For contributors: ESLint and Prettier with `npm run lint` in CI (#120), a reference
  for the local HTTP API in `docs/api.md` (#119), unit tests for task status and
  validation (#118). The README explains how Get Things Done differs from other AI
  memory tools and links the demo video (#105, #115).

### Fixed

- **The Claude Code write limits now apply.** The workspace settings used
  `Write(path)` rules, which Claude Code never matches, so agents could write to
  `.claude/`, `profile/` and `.schemas/` and edit stakeholders, context and outputs
  without asking. The rules are now `Edit(/folder/**)`. Run `gtd upgrade` to get
  them; an edited settings file gets the new version as `.new`. (#112)
- **A task whose file cannot be read is reported.** A `task.md` with broken
  frontmatter (for example a duplicated YAML key) was silently hidden from the board.
  Workspace validation now lists it as an error with the parser's message. (#103)
- `gtd init` and `gtd upgrade` no longer replace the `{{date}}` routine placeholder
  in scaffolded instructions with the current date. Workspaces already upgraded to
  0.5.0 are repaired by the next `gtd upgrade`. (#101)
- `gtd upgrade` no longer reports a JSON file as edited, or writes a `.new` copy, when
  it only differs in key order or layout. (#102)
- `npm run build` works on Windows without WSL. (#117)
- Cleanup rejects symlinks in parent directories and trash destinations, rechecks
  eligibility before removal, and preserves manually named trash entries. Unreadable
  settings and corrupt ID reservations stop destructive work. (#121)
- Context removals wait until every accepted merge or create is confirmed as applied
  or merged. (#121)
- Rejected kaizen retention starts at rejection, and status changes preserve quoted
  titles and extra frontmatter through the shared Markdown writer. (#121)
- Task dialogs trap keyboard focus. Stakeholder tabs survive browser Back, review
  status labels are consistent, and narrow windows keep navigation and content usable.
  (#121)
- Dashboard routes load on demand, and large memory comparisons yield to HTTP/SSE
  processing instead of blocking the server for the whole comparison. (#121)
- The workspace `.gitignore` now excludes `.situation-board/trash/`, as the README
  already said. `gtd upgrade` updates it unless you edited it. (#116)
- Ids of tasks and context updates removed by the cleanup stay reserved
  (`.situation-board/reserved-ids.json`), so a new task never reuses an id that old
  links, routine receipts or the run history still point at. (#116)
- The file watcher ignores the trash folder, so moving many files there does not
  flood the dashboard with refreshes. (#116)

## [0.5.0] - 2026-10-27

### Added

- **Routines put recurring tasks on the backlog.** A routine is a schedule plus a
  task template (`routines/RT-NNNN.md`). When it comes due, a task lands on the
  backlog with its title, objective, priority, stakeholders, outputs, type, context
  notes, preferred agent and a due date counted from the scheduled run. Schedules
  cover daily, weekly, monthly by date or by "first/last weekday", and every N days,
  weeks or months. Routines can be paused, or paused until a date. (#93)
  - Routines catch up when the computer was asleep or off: they are checked when the
    server starts, every minute while the dashboard runs, and on
    `gtd routines run` from a terminal or a system scheduler. Each routine decides
    what to do with missed runs: create only the latest (default), create all (at
    most 12), or skip. Late runs are marked "caught up" in the history.
  - No duplicates on one machine: a deleted task is not recreated, and the server
    and the CLI never run routines at the same time. With a workspace synced
    between machines, run the scheduler on one of them.
  - New **Routines** page with Run now, pause, edit, delete and run history, an
    editor with schedule presets and a preview of the next 5 runs, and a repeat
    icon on board cards for tasks a routine created.
  - New `gtd routines run` and `gtd routines list` commands.
- **Switch between recent workspaces from the sidebar.** The current workspace sits
  at the top of the sidebar with its name, a colored initial and the end of its
  path. Click it to switch to another workspace opened on this machine in one
  click, remove one from the list (the folder is never touched), or open another
  folder. The browser tab title names the workspace. Backed by
  `GET /api/workspace/recent` and `POST /api/workspace/recent/forget`. (#95)
- **"Waiting on you".** Nav items show a dot with a count when something needs you
  (tasks in Needs Review, context updates waiting on you, open kaizen proposals,
  failing routines, workspace validation errors): amber when it is your move, red
  when something is broken. Situation lists them in a "Waiting on you" panel. (#97)
- **Attach files when creating a task.** The New Task dialog has a Files drop zone.
  If an upload fails, the task is still created and a warning lists the files. (#94)
- **Kaizen commands are easy to copy.** Every open proposal shows its
  `/gtd-kaizen ID` command with a Copy button, and with two or more open proposals
  an **Apply all** box copies one command with every open ID. (#98)

### Changed

- **Context updates make the next command hard to miss.** After approving, the
  page scrolls to the apply command and focuses its Copy button. While an update
  waits on a command, a bar at the bottom shows the step with a **Copy command**
  button, and the status labels name the action ("Run the analyze command",
  "Approved: run the apply command"). (#96)
- **The task objective saves with the task.** The Objective section no longer has
  its own Save: "Save changes" in the header saves everything, and the inline links
  are now Done and Discard. (#94)
- **Agent instructions** (Claude Code, Codex, Copilot) and workspace scaffolding
  cover routines: a new `routines/` folder, a `routine.schema.json` schema, and
  `routine_ref` / `routine_occurrence` in the task schema. `/gtd-kaizen` in Claude
  Code now takes several IDs, applies them in order and stops to ask when two
  proposals clash. Run `gtd upgrade` in an existing workspace to get them; an
  edited file gets the new version as `.new`. (#93, #98)
- Search and task filtering include the task objective (the Markdown body). (#99)
- On Node 20, search uses the built-in JavaScript fallback instead of the native
  SQLite module, which needs Node 22 or newer and could crash. (#99)
- Dependencies: Vite 8 (#92), react-markdown 10 (#91), uuid 14 (#88),
  concurrently 10 (#90), `@types/better-sqlite3` 9 (#89).

### Fixed

- **Creating a task keeps all its fields.** Contexts, task type, confidentiality,
  preferred agent, review date, estimated hours and slug were dropped on create
  (they were kept on update). (#78)
- **Tasks created at the same moment no longer overwrite each other**, for example
  a routine and a manual create getting the same task ID. (#99)
- **Switching workspace mid-operation stays safe.** A task, routine run or search
  in progress finishes in the workspace it started in, instead of writing to or
  reading from the new one. After a switch, the dashboard opens Situation instead
  of a detail page that does not exist in the new workspace. (#99)
- A routine with invalid markers no longer leaves an empty task folder behind. (#99)
- The Kaizen page updates when an agent changes a proposal, and shows an error
  when a rejection fails. (#99)

## [0.4.0] - 2026-10-25

### Added

- **Context updates.** Import meeting transcripts, decks, photos, spreadsheets or any
  file under Context > Import & review. `/gtd-context-analyze` proposes only the
  context and stakeholder changes that matter, each with a reason, evidence and
  confidence, plus what it left out and why. Review each proposal as a diff, accept
  or reject it individually, approve, and `/gtd-context-apply` writes only what you
  accepted. Finished updates keep their record and delete the materials. Codex and
  Copilot get the same steps in their workspace instructions. Updates live in a new
  `context-updates/` folder that task agents do not read as context. (#73, #74)
- **Activity calendar on Insights.** A heatmap of how busy each day was, following
  the 7 / 30 / 90 days / All time filter: an hour-by-day grid for 7 days, a month
  grid for 30, small month calendars for 90 and one strip per year for all time.
  Switch between activity, completed, created and agent runs, hover a day for the
  breakdown, click it for the tasks and stakeholders involved. Callouts name the
  busiest day, weekday and month and the longest streak. Fully keyboard
  accessible. Backed by new `GET /api/insights/calendar` and
  `GET /api/insights/calendar/day/:date` endpoints. (#70, #71, #72)
- **Open a person's profile from the org chart.** Clicking a name or avatar on a card
  opens their profile in a dialog over the chart, with "Open full page". (#67)
- Subfolders in a template's or note's file list start collapsed, showing their file
  count. (#63)

### Changed

- **Agent instructions** (Claude Code, Codex, Copilot) and workspace scaffolding
  cover context updates: new `/gtd-context-analyze` and `/gtd-context-apply`
  commands, a `context-update.schema.json` schema, and Claude Code may write to
  `context-updates/**`. Run `gtd upgrade` in an existing workspace to get them; an
  edited `CLAUDE.md` or `settings.json` gets the new version as `.new`. (#74)
- Dialogs keep focus inside while open, return it on close, and only the topmost
  dialog closes on Escape. Org chart card shortcuts act only when the card itself
  has focus. (#67)
- Dependencies: multer 2.x (#64), React Router 7 (#69), body-parser 1.20.9 with a
  security fix (#68).

### Fixed

- **Insights now counts archived tasks**, so numbers go up for workspaces with
  archived work, and "All time" no longer starts in 1970 because of run logs
  without a timestamp. (#71)
- The stakeholder page lists only that person's tasks (it listed every task), and
  its task links open the task instead of "Task not found". (#66)
- Org chart card menus: Enter opens the menu and Delete inside it no longer removes
  the person. (#67)
- A cancelled upload is no longer logged as a server error, and a file of exactly
  the size limit is accepted. (#64)
- The Codex `AGENTS.md` no longer adds a second full stop after an organization
  name that ends with one (for example "Example Inc."). (#65)
- Context updates: concurrent uploads with the same name no longer replace each
  other, concurrent review saves no longer overwrite each other's decisions, and
  impossible dates such as `2026-02-30` are rejected. (#75)

## [0.3.0] - 2026-10-23

### Security

- Disable executable Markdown frontmatter and enforce a shared data-only parser. (#59)
- Reject untrusted local HTTP hosts/origins and request-derived path traversal;
  confine file downloads by real path and sandbox workspace document previews. (#59)
- Protect entity metadata from attachment uploads and case-insensitive deletion. (#59)

### Added

- **Bigger org charts are easier to work with.** Expand to a chosen level or
  collapse all (charts with more than 15 people open at two levels), full screen,
  zoom, fit and pan, and **Find in chart** by name, role, unit or id. The Add people
  panel is hidden by default and a "+" on the selected card adds a direct report.
  The chart list can collapse to a thin rail. These choices are remembered per
  chart. (#40, #41, #42, #43)
- **Org chart titles.** A person can have a title that applies to one chart only,
  without changing their profile role. (#44)
- **Org chart units.** Optional departments and teams, with a Units view to create,
  nest and assign people by drag and drop. Units are membership only: people still
  report to people. (#45)
- **Org chart placeholders** for vacant roles or people who are not stakeholders
  yet. A placeholder can later become a new stakeholder or be linked to an
  existing one. (#46)
- **Files attached to templates and context notes** can be opened in the browser
  or downloaded, files in subfolders are listed, and **Download all (.zip)**
  downloads the whole folder. The template section "Example Files" is now
  "Files". (#47, #48, #49)
- **Recent activity** shows the item's title and its folder, instead of a list of
  identical `task.md` / `note.md` names. The API adds `path` and `title`; `filename`
  is kept. (#58)
- The Situation screen and the header adapt to narrow windows, and Upcoming
  commitments can be opened with the keyboard. (#51, #55)
- Server boundary regressions, a parser import check, blocking high/critical
  dependency audits, and architecture/contributor guidance for future changes. (#59)

### Changed

- **Org chart schema and agent instructions** (Claude Code, Codex, Copilot) cover
  chart titles, units and placeholders. Charts that use them are saved as
  `schema_version` 1.1; other charts stay 1.0. Run `gtd upgrade` in an existing
  workspace to get the new instructions and schema. (#44, #45, #46)
- Org chart saves reject a stakeholder id that is new to the chart and does not
  exist (400). Ids already in a chart stay editable. (#44)

### Fixed

- Saving an org chart no longer drops member fields, and deleting a stakeholder
  keeps the other members' fields. (#44)
- Removing an attached file named with a folder (such as `assets/logo.png`) is
  refused instead of removing a top-level file with the same name. (#48)
- **Download all** never leaves files out silently: the ZIP covers the whole folder
  or is refused with a clear message. (#60)
- Files the app cannot remove no longer show a Remove button, and upload and
  remove errors are readable instead of raw JSON. (#61)
- Content no longer runs off the screen on narrow windows: the Situation side
  column, Skills table actions, a long workspace path in Settings, Agents cards and
  the Context toolbar. (#50, #52, #53, #54)
- Prevent concurrent writes from sharing temporary files, clean up failed writes,
  and avoid backup/trash filename collisions. (#59)
- Preserve malformed/oversized request status codes and hide unexpected error
  details. (#59)
- Prevent cancelled UI requests from changing the active request's loading
  state. (#59)

### Project

- Contributor and AI agent guidance for keeping pull requests independent
  (`AGENTS.md`, `CLAUDE.md`). (#56)

## [0.2.0] - 2026-10-22

### Added

- **Org charts.** A new **Stakeholders → Org charts** tab maps who reports to whom,
  one chart per company or organization. Drag a card onto someone to make them the
  manager, or use the card menu. Charts have a chart view and an outline view, a
  panel to add people (the chart's organization first), and can start with everyone
  from an organization. Reporting loops are blocked. Charts are stored in
  `stakeholders/org-charts/` with a new `org-chart.schema.json`. A stakeholder's page
  shows who they report to, their direct reports and their peers. (#35, #36)
- **@ mentions in tasks.** Typing `@` in a task's Objective opens a picker across
  stakeholders, output templates, context notes and tasks (including archived ones),
  with tabs per type. The choice is saved as a plain Markdown link and shown as a chip.
  Mentioned files are always added to the execution package, on top of the normal
  context loading, which is unchanged for tasks without mentions. Works with Japanese,
  Chinese and Korean input. Validation warns about mentions of files that no longer
  exist. (#31, #32, #34, #37)
- **Change the workspace folder from Settings.** The Change button opens a folder
  picker, offers to initialize a folder that is not a workspace yet, and switches
  without restarting the server. (#29, #30)
- Markdown fields render as Markdown, and edit boxes get Write / Preview tabs. (#25)
- Board cards and the list view show the task ID, and board search matches it. (#33)
- Hovering a stakeholder's avatar shows their role. (#28)

### Changed

- **Agent instructions** (Claude Code, Codex, Copilot): agents always read files
  mentioned with `@`, and read the org charts of every task stakeholder to decide who
  approves, what level to pitch at, the escalation path and who to keep informed. The
  execution package also includes those org charts. Run `gtd upgrade` in an existing
  workspace to get the new instructions and schema.
- **Server upgraded to Express 5.** `express-async-errors` is no longer needed and was
  removed. (#18)
- Dependencies: better-sqlite3 13 (#22), Vite 6 (#27).

### Fixed

- Stakeholder groups (`GRP-NNNN`) no longer fail workspace validation, and a stale
  `done_date` is cleared when a task leaves Done. (#26)
- Workspace files under dot-folders (such as `.claude/`) and the dashboard installed
  under a dot-folder (such as `~/.nvm/`) are served correctly. (#18)

## [0.1.2] - 2026-10-21

### Fixed

- Workspace validation no longer flags tasks the app itself edited: `in_review` and
  `approved` statuses and full timestamps in `start_date` / `done_date` are accepted,
  and a task is no longer "overdue" on its own due date. (#1)
- Board cards show the stakeholder's real initials and name instead of "S" for every
  person. (#1)
- Dropping a card into a column sets that column's own status (In Progress no longer
  becomes Blocked, Done no longer becomes Approved), and dropping within the same
  column keeps the status. (#1)
- Workspace schemas match what the app writes; added a kaizen schema. (#1)
- The context-researcher agent can write context notes; file paths are
  workspace-relative. (#1)
- Situation view shows stakeholder names on avatars and the real task type in
  Upcoming commitments (it always said `ad_hoc`).
- The page header shows "Agent Floor" and "Kaizen" instead of "App".
- Two-letter initials fit inside small avatars and stay readable when stacked.
- Unknown `/api/*` paths return a JSON 404 instead of the dashboard HTML.

### Changed

- **Dependencies upgraded:** simple-git 4, chokidar 5, helmet 8, tsx, and GitHub
  Actions checkout and setup-node v7 (Dependabot #10, #11, #12, #13, #14, #16),
  ora 9 (#19) and open 11 (#20).
  Clears every critical and high advisory in production dependencies. The file
  watcher was ported to chokidar 5, which no longer supports glob patterns; without
  that change live updates in the dashboard would have stopped silently.
- **Minimum Node.js is now 20.19.** The CLI loads ESM-only packages (chalk, ora,
  open), which older versions cannot `require()`, so `gtd` already failed on Node 18
  and Node 20 before 20.19 even though `engines` said `>=18`. The `engines` field and
  docs now state the real requirement.
- The stakeholder-communication skill template uses generic wording for Japanese
  business conventions.
- Dependencies refreshed with non-breaking security updates.

### Project

- Smoke test now also covers live updates over SSE and the git integration
  (status, stage, commit, log).
- CI fixed: the tarball check failed because `npm pack` re-ran the build and its
  output corrupted the JSON. CI now tests on Node 20.19 (the minimum), 22 and 24, runs unit and
  end-to-end smoke tests, and reports dependency advisories.
- Release workflow: protected `npm` environment, npm provenance, trusted publishing
  support, skips versions already on npm, and creates the GitHub release from this
  changelog.
- Added README screenshots from a fictional demo workspace, `npm run seed:demo`,
  CONTRIBUTING, Code of Conduct, Security policy, issue and PR templates, Dependabot.
- Removed the `prepare` script so `npm install` no longer runs a full build.

## [0.1.1] - 2026-10-16

First public release on npm as
[`@bertonha/getthingsdone`](https://www.npmjs.com/package/@bertonha/getthingsdone).

### Added

- `gtd` CLI: `init`, `start`, `stop`, `open`, `status`, `upgrade`, `use`. The old
  `esb` command still works as an alias.
- Local dashboard on `127.0.0.1`: Situation, Board (kanban, list, archive),
  Stakeholders, Outputs, Context, Agents & Skills, Insights, Kaizen, optional Agent
  Floor, Profile and Settings with light and dark themes.
- Workspace as plain Markdown with YAML frontmatter: profile, stakeholders, context
  library, output templates and tasks, with JSON schemas.
- AI agent setup for Claude Code (agents, skills, `/gtd-task` and `/gtd-kaizen`
  commands), GitHub Copilot and OpenAI Codex.
- Full-text search, live updates from a file watcher, optional git integration.

[Unreleased]: https://github.com/geovanneb/get-things-done/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/geovanneb/get-things-done/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/geovanneb/get-things-done/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/geovanneb/get-things-done/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/geovanneb/get-things-done/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/geovanneb/get-things-done/compare/v0.19.0...v1.0.0
[0.19.0]: https://github.com/geovanneb/get-things-done/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/geovanneb/get-things-done/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/geovanneb/get-things-done/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/geovanneb/get-things-done/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/geovanneb/get-things-done/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/geovanneb/get-things-done/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/geovanneb/get-things-done/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/geovanneb/get-things-done/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/geovanneb/get-things-done/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/geovanneb/get-things-done/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/geovanneb/get-things-done/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/geovanneb/get-things-done/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/geovanneb/get-things-done/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/geovanneb/get-things-done/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/geovanneb/get-things-done/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/geovanneb/get-things-done/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/geovanneb/get-things-done/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/geovanneb/get-things-done/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/geovanneb/get-things-done/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/geovanneb/get-things-done/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/geovanneb/get-things-done/releases/tag/v0.1.1
