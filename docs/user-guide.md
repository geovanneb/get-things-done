# Get Things Done user guide

[Back to the project overview](../README.md) · [HTTP API](api.md) · [Architecture](architecture.md)

Detailed setup, task execution, meeting recording, memory review and workspace reference.
To see these steps on screen first, watch the [video tutorial](https://www.youtube.com/watch?v=sJJZRUFVV50) (22 minutes, with chapters).
This guide accompanies 1.4.0; see the [changelog](../CHANGELOG.md).

## Install

Requires **Node.js 20.19 or newer** (22 or 24 recommended).

```bash
npm install -g @bertonha/getthingsdone
```

This installs the `gtd` command globally. The application lives in your global
`node_modules`; your workspaces hold only your content.

Verify:

```bash
gtd --version
```

### Updating

**Settings > Updates** shows your version and whether a newer one is out; a banner at the top
says so once per version (**Later** hides it for that version), never while a recording, a
transcription or an AI tool run is going.

For a global npm install started with `gtd start`, **Update to <version> and restart** stops
the dashboard, installs that version with your npm and its settings (your registry, your
global folder), runs `gtd upgrade` and starts it again; the page reconnects by itself. It
installs only the version the check found, never an older one, and not while something
important is running. When npm fails, the version that was running starts again and Settings
says why; the details are in `~/.gtd/update.log`. Where it can't update from here (a dashboard
started with `--foreground`, npm set to install somewhere else, or a global folder that needs
administrator rights), it says why.

An update waits for, and keeps out, other dashboards running from the same install, but only
those of this version or later; stop older ones, and a `gtd start --foreground` one, yourself
first. `npm` run in a terminal and other users of the computer don't take part either. Putting
the old version back needs npm to work. On Windows, an update stopped while npm was running
blocks the next one until you check that no npm runs and delete `~/.gtd/update.lock`; the
message says so. Either way, these are the commands to run yourself:

```bash
npm install -g @bertonha/getthingsdone@<version>
gtd stop
gtd upgrade
gtd start
```

`gtd upgrade` refreshes the app's own files in your workspace (instructions, schemas); a file
you edited is kept, with the new version saved next to it as `.new`. A copy installed in a
project folder (not with `-g`) is updated there, and `npx` runs take the version in the command.
The desktop app downloads new versions by itself. **Settings > Updates** shows how far it is,
and once it is downloaded a banner (and the menu-bar or tray menu) offers **Restart to update**.
The restart waits while a recording, a transcription or an AI tool run is going, and says so;
if you don't restart, the update is installed the next time you quit. Quitting while a
transcription or an AI tool run is going asks first. An unsigned or preview build links to the
release page instead.

---

## Your first workspace

Create a folder and initialize it:

```bash
mkdir ~/work-memory
cd ~/work-memory
gtd init
```

`gtd init` asks five questions:

| Question | What it is used for |
|---|---|
| Workspace name | Shown in the dashboard header |
| Your name | Written into your work profile |
| Your role/title | Helps agents calibrate tone and altitude |
| Organization | Interpolated into agent instruction files |
| AI tools | Which assistant integrations to install |

Then start the dashboard:

```bash
gtd start
```

It opens <http://localhost:3001> in your browser and keeps running in the
background. Close the terminal; it stays up. `gtd stop` when you are done.

### Give your assistant a head start

A new workspace knows nothing about your work yet. Right after setup, the dashboard offers
**Get started**: a short interview (you and your work, your organization, the people and other
organizations you deal with, what is going on now) and a place to drop the files you already
have, such as org charts, strategy decks, status reports and meeting notes. It takes about
10 minutes, every question is optional, and your answers are saved as you type, so you can stop
with **Finish later** and continue from the Situation page.

**Organize my workspace** sends it all to your assistant as one context update (shown as
*First context* under **Context > Updates**). The analysis builds your first context notes,
stakeholders, groups and org chart, and ends with what it understood, the gaps and a few
suggested first tasks. As with any update, nothing is written until you review and approve it.
With Claude Code the dashboard starts the analysis itself; with Codex or Copilot the update page
shows the request to paste. The answers about you (responsibilities, communication style,
languages) also go into your profile, where it is still empty.

**Not now** stops the offer. You can always add context later with an ordinary update.

### Scripted setup

For dotfiles, containers or CI, skip the prompts entirely:

```bash
gtd init --yes \
  --name "Jane Doe" \
  --role "Chief Technology Officer" \
  --org "Acme Corp" \
  --workspace-name "Acme Work Memory" \
  --ai claude-code,codex
```

`--yes` also engages automatically when stdin is not a TTY.

---

## Core concepts

Five things make up the system. Get these right and the AI output gets dramatically
better.

<img src="images/how-it-works.svg" alt="Diagram: meetings go through your review into the work memory (your voice, output formats, stakeholders, context and task history). Claude Code, Codex or Copilot runs on top of the memory and writes deliverables. Your feedback on a deliverable becomes a lesson that goes back through your review." width="900">

The first four are the memory your agent reads; tasks are where it uses them. Two things keep
the memory growing, and both go through your review: meetings, which the agent turns into
[proposed context updates](#keeping-context-up-to-date), and your corrections to a deliverable,
which the agent turns into a [Kaizen note](#kaizen-notes-learning-from-corrections).

### 1. Your profile — `profile/executive-profile.md`

Who you are and how you communicate. Every agent reads this before writing anything.
Fill in the sections honestly: **Responsibilities**, **Communication Style**,
**Decision Making**, **Language Preferences**, **Recurring Expectations**,
**Principles**.

This is the single highest-leverage file in the workspace. "Direct, no hedging, lead
with the ask, never use em dashes, Japanese business context so use -san" produces
visibly different output than an empty profile.

### 2. Stakeholders — `stakeholders/people/`

One file per person: their role, organization, influence level, and what actually
matters to them. Influence level drives how agents write to them:

| Influence | How agents adapt |
|---|---|
| `decision_maker` | Brief, direct, leads with the ask, one page |
| `influencer` | Acknowledges their perspective first, invites input |
| `informed` | Summary only, no unrequested detail |
| `executor` | Clear action, timeline, owner, no ambiguity |

**Org charts** (`stakeholders/org-charts/`) map who reports to whom inside a company or
organization. Build them in **Stakeholders → Org charts** by dragging people onto their
manager. Agents read the charts for every stakeholder on a task, so a deliverable is
pitched at the most senior person involved and names the right escalation path.

**Prepare meeting** on a person's page opens the New task form already filled in: the
person as stakeholder, a **Meeting brief** output and the `meeting-prep` agent (when the
workspace has them). Add the other attendees, the meeting date and your goal, then save.
Nothing runs until you start the task.

A person's page also shows the **latest meeting involving them**: the newest confirmed meeting
record that lists them as an attendee, with its date and a link. Expected participants, a name
in a transcript or a meeting still in review never count, and it is not proof that you attended.

When open tasks wait on the person (**Set waiting** naming them as a stakeholder), their page also
lists them under **Waiting on them**: the task, what it waits for, since when and the follow-up
date, with a due follow-up first and marked. A name typed as "someone else" is not matched to a person.

### 3. Context — `context/`

Your background knowledge library, filed by category: `company/`, `organization/`,
`strategy/`, `programs/`, `decisions/`, `risks/`, `glossary/`, `situation/`.

Agents scan the whole library, not just what a task lists. Put the strategy deck
summary, the risk register, the org chart, the acronyms your company invented. This
is the memory you stop having to repeat.

**Your own categories.** When the eight do not fit how you work (vendors, regulators, board
matters, a product line), click **Add category** at the end of the category list on the Context
page. Give it a name and, optionally, a short description of what belongs there: your AI tool
reads it when it decides where a new note goes. The category gets its own folder,
`context/<id>/`, and is listed in `context/categories.md`. It works like a built-in one
everywhere: notes, search, `@` mentions, sharing, context updates and the memory review.
Open the category to rename it (the folder and its notes stay where they are) or delete it.
A category is deleted only when it holds no notes, so move or delete them first.

**Sharing labels.** The **Sharing** field in the note editor says who may see the whole note:
**Shareable**, **Internal** or **Personal**. A note with no label counts as internal, and only you
make a note shareable. **Share** on the Context page offers only shareable notes: tick them,
**Preview** the exact text and **Download .md** (titles and text only, no frontmatter, HTML, images,
links, attachments or sources). Agents follow the labels too: a deliverable for readers outside
your organization (a `public` task, or a stakeholder from another organization) uses only facts
from shareable notes, and a context update can make a label stricter but never looser. A label
cannot catch a private sentence inside a shareable note, so read the preview before you send it.

**Open folder.** In the note editor, **Open folder** next to **Attach file** takes you to the note's
folder, to add or replace attachments in bulk. In the desktop app, Finder or File Explorer shows the
folder from inside; in a browser, which cannot open folders, you see its full path with **Copy path**.
The folder follows the note when you change its category.

Context goes stale as things change. Instead of editing notes by hand after every
meeting, import the material and let an agent propose the updates for you to review.
See [Keeping context up to date](#keeping-context-up-to-date).

### 4. Output templates — `outputs/templates/`

What "finished" looks like. Each template declares a format, required sections and a
style guide. Four ship by default: **Plain text message**, **Executive document**,
**Executive deck** and **Meeting brief**. Create your own for the artifacts you produce over and over —
your weekly update, your steering committee pack, your board memo.

**Open folder.** In the template editor, **Open folder** next to **Attach file** takes you to the
template's folder, to edit a template document (`.pptx`, `.docx`, `.xlsx`) in its own app. The desktop
app shows it in Finder or File Explorer; a browser shows its full path with **Copy path**.

### 5. Tasks — `tasks/active/`

The unit of work. A task links the other four together:

```
tasks/active/TASK-2026-0001/
  task.md            objective, stakeholders, contexts, deliverables
  deliverables/      what the agent produces
  executions/        what it did, what it assumed, what it could not find
  attachments/       source material you provide
  notes/
```

Tasks move `backlog` → `in_progress` → `in_review` → `done`. Agents set
`in_progress` when they pick work up and `in_review` when they finish. **Only you set
`done`**, and only after reading the output.

**Open folder.** A task's files are ordinary files on your computer. Next to **Open output**, each
deliverable's folder button shows its file selected in its folder, to edit it in Word or PowerPoint,
attach it to an email or find its PDF copy and older versions in `backups/`. **Open folder** on the
Files tab (and on an archived task, next to the notice that it is archived) takes you to the task's
folder, wherever it is now: `tasks/active/<id>/`, or `tasks/archive/<id>/` once archived. In the
desktop app, Finder or File Explorer shows it; the app only ever shows files and folders, it never
opens or runs one. In a browser, which cannot open folders, you see the full path with **Copy path**.
If the task was deleted or moved in the meantime, the app says the folder is no longer there.

**Share pack.** **Board > Share pack** gathers deliverables and files attached to tasks into one ZIP
for a colleague: choose the files from any active task, put them in reading order, **Preview** the
final list (names, output types, confidentiality, sizes, missing files), edit the README, and
**Download ZIP**. Only what you choose goes in: never a task's own text, its logs or backups.
Confidentiality is shown as information, not permission. If a file changes after the preview, the
download is refused until you preview again.

**Check names and terms.** Under a task's Deliverables, **Check names and terms** reads a Markdown,
HTML or text deliverable and lists words close to a known stakeholder name ("Did you mean …?") and
abbreviations that are neither in the glossary nor defined in the text, with the line and a
snippet. **Dismiss** a finding that is fine and it stays dismissed for that deliverable. The check
is advisory: it changes nothing, blocks nothing, and runs locally with no AI.

**PDF drafts on desktop.** For a first run with the original Executive document template, choose **Prepare draft**.
The app creates a plain report from headings, paragraphs and bullets, without opening links or running a converter
from the workspace. Review the text or download a copy of the PDF before publishing. The download is separate
from the task and remains on your computer if you discard the draft. Custom PDF templates and PDF revisions
still use the interactive workflow.

**Prepare draft.** For a Markdown or HTML task that can run in the background, choose **Prepare draft**
to read the result before saving. Claude Code uses read and search tools only. The dashboard keeps the draft
in memory for one hour, until you discard it or until the server stops. Drafts start immediately when the
runner is free and do not join the queue. Use **Review draft** to inspect the text, file names and log.
**Publish** saves the files and log, keeps a previous version in the task's backups folder when updating,
addresses the open request and moves the task to review. **Discard draft** removes the unsaved result.
Close external editors before publishing. A concurrent editor can still change a file during a save.

If saving is interrupted, check the task folder and the recovery folder shown in the notice. The original
task file and any previous deliverable are kept there. **Keep current files** acknowledges the state you
reviewed and keeps the recovery folder in history. It does not finish a partial save or undo changes.
Recovery copies remain in the workspace under `.situation-board/publications/` until removed manually.

**Request changes.** On a task in review, **Request changes** (Work tab) records what should
change, with the date, in the task's `change_requests` and moves it back to `in_progress` in one
step. It starts no agent and keeps the body and start date. The next agent run on the task reads
every open request, addresses it and marks it addressed when it sets the task back to review.
The requests stay listed on the task, so the feedback is not lost in a chat.

#### Kaizen notes: learning from corrections

Whenever an agent reworks a deliverable, from **Request changes** or from feedback in the chat,
it also writes a Kaizen note in `kaizen/`: what went wrong, the root cause and the change that
would prevent it. Each note opens a Kaizen context update under **Context > Updates**. Analyze it
like any other update, review each proposed change to the instructions, templates or context, and
apply what you accept. The agent never applies the lesson by itself.

**Waiting for.** When a task needs someone's input, **Set waiting** (Work tab) records what it waits
for, from whom (a stakeholder or anyone else) and since when, with an optional follow-up date. It
does not change the status, so other work on the task can go on. The board card shows **Waiting**;
once the follow-up date comes, the task appears under **Needs attention** on Situation with what it
waits for, and the person's page lists it under **Waiting on them**. **Resolve** clears it and leaves
the task as it is. The follow-up date is separate from the due date.

**Dictate instead of typing.** **Dictate** under a task's Objective records your voice; press
**Stop** and the words are added to the field. The same button is under a context note's
Content, the Notes for the agent of an imported update, and a stakeholder's What matters and
Notes. It runs offline, with a speech-to-text model downloaded in **Settings > Transcription**
(choose which one next to the button when you have several), and the recording is not kept.

---

## Running a task with an AI agent

Create a task in the dashboard, attach the stakeholders and contexts that matter,
pick an output template. Then from your workspace folder:

```bash
claude
```

Claude Code loads `CLAUDE.md` automatically. Run the task:

```
/gtd-task TASK-2026-0001
```

The agent will, in order:

1. Set the task to `in_progress`
2. Read your work profile
3. Read the task definition
4. Read every stakeholder listed on it
5. Scan the full context library for anything relevant
6. Read the output template for each deliverable
7. Produce the deliverable into `deliverables/`
8. Set the task to `in_review`
9. Write an execution log recording decisions, sources and any placeholders

Where data is missing, agents insert explicit placeholders rather than inventing
figures:

```
[PLACEHOLDER: Q3 revenue from Finance - owner: Sam Rivera - by: 2026-09-05]
```

A complete structure with marked gaps beats a partial document.

### Specialist agents

Four ship with the Claude Code integration and are selected via a task's
`preferred_agent` field:

| Agent | Use for |
|---|---|
| `executive-report-writer` | Reports, decks, memos, strategic documents |
| `stakeholder-advisor` | Sensitive comms, influence mapping, politics |
| `context-researcher` | Research and context notes (writes context, not deliverables) |
| `meeting-prep` | Briefs, talking points, likely questions, red lines |

### Skills

Five curated skills ship by default: `decision-brief`, `financial-analysis`,
`presentations`, `risk-analysis`, `stakeholder-communication`. More can be installed
from the Anthropic skills marketplace inside the dashboard's Agents view.

### Other assistants

Selecting `copilot` or `codex` at init writes `.github/copilot-instructions.md` or
`AGENTS.md` with equivalent guidance. Same files, same conventions.

They also get the same procedures, specialists and skills as Claude Code, as Agent Skills in
`.agents/skills/` (Codex and Copilot both read that folder). Ask in plain words, for example
"Execute task TASK-2026-0001" or "Analyze context update CU-2026-0001", and the assistant follows
the same steps Claude Code follows for `/gtd-task` and `/gtd-context-analyze`. In Codex you can
also name a skill directly: `$gtd-task TASK-2026-0001`. The app keeps `.agents/` up to date like
its other files: one you changed is kept, with the new version beside it as `.new`.

---

## Keeping context up to date

Your context is only useful while it is true. A reorg announced in a meeting, a new
target on a slide, a decision made in a hallway: each one makes some note out of date,
and every task produced from that note gets a little worse.

**Context updates** turn that raw material into a few reviewed changes. You bring the
material, an agent does the reading and comparing, and you decide what goes in.

The rule behind the whole feature: **never change just to change.** The agent distils
the material into the few edits that keep your context true. One meeting usually
justifies one or two changes, and "nothing worth changing" is a normal result.

### How it works

| Step | Who | What happens |
|---|---|---|
| 1. Collect | You | Upload files or paste a transcript in the dashboard |
| 2. Analyze | Agent | `/gtd-context-analyze CU-…` reads the material against your whole context and proposes changes |
| 3. Review | You | Accept or reject each proposal, shown as a before and after diff |
| 4. Apply | Agent | `/gtd-context-apply CU-…` writes only what you accepted, then cleans up |

Nothing in `context/` or `stakeholders/` changes until step 4, and only for the
proposals you ticked.

### 1. Collect

Open **Context** and click **Import update** (or **Import & review** in the sidebar,
under the categories), or click **Create context update** at the top of the assistant chat
to do the same without leaving the chat. Then add:

- **Files**, as many as you like, in any format: transcripts, slides, PDFs,
  spreadsheets, photos, screenshots. Up to 50 MB each.
- **Pasted text**, for a transcript copied from your meeting tool, notes or an email
  thread. It is saved as a file with the rest.

A **WebVTT transcript** (`.vtt`, the export of Teams, Zoom or Meet, uploaded or pasted)
also gets a readable copy next to it, `<name>.transcript.md`: each turn with its start
and end time and the speaker as the file labels it, every word kept. Anything the
dashboard cannot read is listed in the copy, which then says it is incomplete. The
original stays, and the update records which file is a copy of which, so the agent
reads the copy and removing an original removes its unchanged copy. If the original or
the copy is edited afterwards, the copy is marked outdated and the agent reads the
original. To make a copy
again, remove the original and add it again. The same file twice in one update is
refused.

A **Word document** (`.docx`, for example the Word export of a Teams transcript) gets a
readable text copy, `<name>.text.md`: the paragraphs of its body as written, speaker
names included as they appear. Tracked deletions and field instructions are left out
(a field shows its result), and headers, footers, comments and footnotes are not part
of the body. Only plain text is taken as complete: a document with tables, pictures,
embedded objects, text boxes, symbols, alternative or imported content, or anything
else the reader does not know gets a copy marked incomplete, naming what is missing,
so the agent reads the original as well. A damaged or ambiguous package or malformed
XML gets no copy, and an encrypted file (for example one with a sensitivity label) is
not read: either is saved alone, with the reason shown.
- **Date of the material**: when the meeting happened or the deck was shared, not
  today. The agent uses it to tell newer facts from older ones, so an old deck never
  overwrites something more recent.
- **Notes for the agent** (optional): what this is, who was there, what to trust or
  ignore. For example: "Budget figures are a first draft."

Save, and the update gets an ID such as `CU-2026-0001` and the command to run next.
From the chat, the dialog lists the workspace, the update and the file names it will save
before you press Save; Cancel discards them. The chat only opens this dialog when you click
the button: it never starts one itself, and a file is never dropped on the message box.
After Save the update's page opens beside the chat, which keeps its conversation (on a
phone the chat closes so the page shows; a message you had not sent is still there when
you open the chat again). If a file did not upload, a notice names it: add it again on
that page.
Put everything about one event (the transcript, the deck and the follow-up email) in
one update, so the agent reads them together.

While an update's files are kept, **Open folder** above its materials takes you to its
`materials/` folder, to check what was imported. Once the files are deleted (when the update
finishes, unless you kept them) there is no folder to open.

### 2. Analyze

From your workspace folder, start your agent and paste the command the dashboard
shows:

```
/gtd-context-analyze CU-2026-0001
```

The agent reads every file, then your whole context library, your stakeholders and
org charts, and your profile. A fact becomes a proposal only when it is:

- **Durable:** still true and useful in a few weeks. Meeting logistics and small talk
  are not.
- **Consequential:** a deliverable written next week would be wrong or weaker
  without it.
- **New or different:** not already in your context in substance. Rewording is not a
  change.
- **Grounded:** it can point to where the fact appears in the material. Rumours are
  skipped, or recorded clearly as unconfirmed.
- **Not older than what is there:** older material only fills real gaps.

It prefers updating an existing note to creating a new one, makes one proposal per
file, and keeps edits small: your structure, headings and wording stay. Every proposal
comes with a reason, evidence (for example "transcript.txt, around 00:14" or
"deck.pptx, slide 6") and a confidence level. Contradictions with your current
context are called out, never silently overwritten.

When the material is from meetings, it also drafts a short **meeting record** per
meeting: the date, who attended (linked to your stakeholders where it is sure, the
name as written otherwise), decisions, open questions and action items. A record is
not a context change, so it does not need a file.

It also lists what it **considered but did not propose**, with the reason, so you can
see the filter at work. Files it could not read (audio, video, encrypted files) are
listed too, instead of being guessed at.

The dashboard updates by itself while the agent works.

**Run it from the dashboard.** If Claude Code is installed and signed in with your
Claude account, a ready update's main action is **Run analysis**, and the command to copy
waits under **Or run it yourself** (for Codex or Copilot, or to watch it in your own
terminal). When the dashboard cannot run it, it says why, and copying the command is the
main action instead. The dashboard runs
the same command in the background, with your Claude Code and your Claude plan (no API
key), under this workspace's own permission rules, as when you run it yourself: with the
rules the app installs it can write into `context-updates/` and `tasks/`, never into
`context/`, `stakeholders/` or your profile. Your personal Claude Code settings, hooks
and MCP servers are left out of the run. Before it starts, the dashboard checks that
Claude Code is signed in with a Claude plan (not an API account), that the workspace sets
no API key, and that Claude Code trusts the workspace folder itself (inside a git
repository, the repository's root). Trusting another folder further up is not enough:
Claude Code would then ignore the workspace's permission rules. The first time, click
**Open Claude Code in this folder** (see "When an assistant cannot run" below) and accept
"trust this folder" there. One
analysis runs at a time, the update is locked while it runs, and **Stop analysis** ends
it with everything it started. Run analysis on another update while one is going and it
waits in line ("Waiting: starts when the current run ends", with **Cancel this run**): it
starts by itself when the run before it ends, however that run ends. A waiting analysis
whose update changed meanwhile (no longer ready, or deleted) does not start, and its page
says why. The line is kept only while the dashboard runs: after a restart, run it again.
An apply never waits in line; start it once nothing else is running.

Next to the button, **Signed in as** shows the Claude account the dashboard's runs use.
A computer can have more than one Claude Code sign-in (for example a work and a personal
account in different config folders). The dashboard uses the one chosen in Settings (see
below), else the one its own environment points to, which may not be the one your terminal
uses. When Claude Code stops a run with
an error of its own, such as "You've hit your weekly limit", the dashboard quotes it, and
says when the account has reached its plan's usage limit.

**Choose the account in Settings.** Settings → **Assistant accounts** shows, for each
assistant on this computer, which account it uses: "Signed in as you@example.com", with
the plan. If you have only one account, that is all you see, with **Sign in** or **Sign
out**. To add a second one, for example a work account, click **Use another account**,
give it a name if you like (such as "Work"), and sign in. Once there is more than one,
**Use this account** chooses the one the dashboard uses: for Claude Code in the chat and in
the analyses it runs for you, for Codex in the chat. The change applies the next time the
assistant starts; anything running keeps its account. The choice stays on this computer and
is never saved in the workspace.

**Sign in** first tells you that your browser will open. Sign in there, then come back: the
page updates by itself. For Claude Code you choose between your Claude account and your
organization's single sign-on (SSO); for Codex, single sign-on is offered on the sign-in page
that opens. **Sign in again** uses the way you signed in last time. **Sign out** asks first:
the dashboard and your own sessions that use that account will need to sign in again. The
dashboard never sees or stores your password: it only starts the assistant's own sign-in
and checks who is signed in. GitHub Copilot shows the account it is signed in with; to sign
in or change it, sign in to Copilot from a terminal.

With **Prepare meetings for review automatically** on, meetings go only to the account you
confirmed when you turned it on. If you switch accounts (or sign in with another one),
automatic analysis pauses and the Meetings page asks you to **Check and confirm** the new
account; analyses you start yourself are not affected.

**One account, several setups.** Each config folder is a *setup* with a name of its own:
"Default" for the dashboard's own, else from the folder (`~/.claude-team` is "Team"). If
several setups are signed in to the same account, the account shows once, as
"you@example.com · Team plan", with **Using Team** when one of them is in use. **Choose setup
(3)** lists them; each setup keeps its own settings and trusted folders, so pick the one the
dashboard should use. **Rename** gives a setup a name you recognise, such as "Personal"; it
changes nothing else. A setup that is signed out says so. When Claude Code still remembers
who last used it (for example after a sign-in expired, but not after a normal sign-out), it
also says "Not signed in · last used by you@example.com", so you know which one to sign in
to; otherwise a name you give the setup is what tells it apart. **Sign in**, **Sign out** and **Remove from list** name the setup they act on.

Each account keeps its own trust: after you switch Claude Code to another account, the
dashboard may ask you to trust the workspace folder once more for that account.
**Details** shows where each account is kept on this computer, the command to sign in from
a terminal if no browser can open, and lets you add an existing config folder by its path.

**When an assistant cannot run.** Wherever the dashboard says an assistant cannot run (the
analysis and apply buttons, the hands-off switch and the Meeting digest settings on the
Meetings page, the chat, and the top of Settings → **Assistant accounts**), the message comes
with a button that fixes it, or opens the fix ready to go:

| Problem | Button |
|---|---|
| Not installed | **Get Claude Code** (or Codex, Copilot) opens the maker's install page, then **Check again** |
| Not signed in, signed in without a plan, or the sign-in expired | **Sign in**: the same sign-in as in Settings, for the account the dashboard uses. For GitHub Copilot, which signs in from a terminal, **Open account settings** |
| The chosen account cannot be found | **Open account settings** |
| The workspace folder is not trusted yet | **Open Claude Code in this folder**, then **Check again** |
| The status could not be checked | **Check again** |

**Open Claude Code in this folder** first says what happens: a terminal window opens in your
workspace folder with Claude Code, started with the same account as the dashboard. Answer Yes
to "trust this folder", then close the window and come back. The dashboard never answers
that question for you. When you come back to the dashboard window after opening a fix, it
checks the status again by itself. Under **Details** you find the exact command, with
**Copy**, if you prefer to run it yourself; if no terminal can be opened (some Linux
systems), the command is shown with **Copy** instead. On macOS the window opens in Terminal,
on Windows in PowerShell, on Linux in the first terminal that starts. If the dashboard signs in
to the assistant through a setting in its own environment (rather than an account in
Settings), a terminal window would use a different sign-in, so nothing opens: choose an account
in Settings → **Assistant accounts** first. If you switched to another workspace since the
problem was shown, the window does not open for the new one: check again first.

While it runs, the same box shows how long it has been going and the step it is on, for
example "Step 7 · Reading `context/risks/…/note.md`". **Show details** lists one line per step
(the last 50). A step says only which tool the agent used and which file or folder it
touched, and only when that already exists in your workspace (a new file shows the folder it
goes in): never file contents, search terms, commands or what the agent writes to itself.
The steps are kept in memory while the run lasts and are not saved; an apply started from
the dashboard shows the same.

### 3. Review

Open the update. Each proposal shows:

- the file it creates or changes, and whether it is a new file or an update
- why it matters, the evidence and the confidence
- a diff of the file as it is now and as it would become: **+ green** lines are
  added, **− red** lines are removed

Tick the proposals you accept. Your choices are saved as you go, so you can leave and
come back. If a proposal is almost right, accept it and add a **note for the agent**,
such as "keep the old title" or "say this is still a draft".

Meeting records are reviewed on their own: **Confirm** a record that is right, or
**Reject** it. A confirmation is for the exact text you saw: if the record changes
afterwards, it needs confirming again before you can approve or close. A record that
is malformed or too long to show in full says why, and can only be rejected until the
agent fixes it.

Once the update is done, each action item of a confirmed record has **Create task**: it
opens the New task form filled in from the item (title, where it comes from, the due
date, and the owner as stakeholder when the record's name is that stakeholder's name).
Nothing is created until you save. Saving creates the task and links the item to it in
one step, so the same item never becomes two tasks, even from two windows. Agents never
create tasks from action items themselves. You can confirm a meeting that changes nothing in your context, and an
update with only confirmed records finishes as soon as you approve it. Confirmed
records stay with the update after it is done, and System cleanup never removes an
update that has one. A record you did not confirm is rejected when you approve or
close.

When you are done, click **Approve N selected**. Anything left unticked is rejected and
your selection is locked. Changed your mind before applying? **Change my selection**
takes you back. If nothing is worth taking, **Close without changes** finishes the
update without touching any file.

**Reviewing one meeting of a digest.** A digest can hold many meetings. To review one, open it
from the Meetings list: **Review this meeting** in its review column (or the update's id in its
processing column) opens the update at that meeting. The page shows a scope line, such as
"Meeting 2 of 6 in this digest", with **Previous meeting**, **Next meeting** and **Show all
meetings**, and how many meeting records are still to confirm or reject and how many proposals are
selected, across all meetings. That meeting's record comes first, with the proposals from it
below it (their diffs one click away); the other records and proposals are one click away too.
A proposal is "from" a meeting when its evidence names the meeting, one of its files or its
record (the whole file name), so a proposal drawing on two meetings is listed under each, and on a
digest every proposal names the meetings it is from. This is only a way to look at the review:
ticking, confirming and approving work exactly as on the whole page, and each choice counts once.
Approving decides every meeting, so **Approve** pressed at one meeting while other records still
have no choice, or other proposals are folded away, does not approve yet: the whole review opens at
the first of them and says why, and the next **Approve** works as usual. A link to a meeting the
update does not hold opens the whole review, and so does a link to a meeting of an imported update
still in review, whose record ids a new analysis may renumber.

If a file was edited after the analysis, the proposal says so. The diff is then shown
against the current version, and when applying the agent merges instead of
overwriting the newer edits.

### 4. Apply

Run the second command the dashboard shows:

```
/gtd-context-apply CU-2026-0001
```

The agent writes only the accepted proposals, following your notes, and records an
outcome for each one: applied, merged with newer edits, or failed with a reason. Then
the update is **Done**. Its record stays (the summary, the list of materials, every
proposal with your decision and its outcome), while the uploaded files and drafts are
deleted, so the workspace does not grow over time.

**Apply from the dashboard.** An approved update's main action is **Apply with Claude Code**: the
same command, run in the background with your Claude Code and your Claude plan. The
workspace asks before any write to `context/`, `stakeholders/` and `outputs/`, and the
dashboard answers for you, file by file: yes only for the files you accepted (and the
update's own folder), no for everything else it is asked about, including commands.
Writes the workspace allows without asking (with the rules the app installs:
`context-updates/` and `tasks/`) go through as usual. A file reached through a symlink is
always refused. The run's result checks every change you accepted against what the
agent recorded, and lists any write that was refused. An apply that stopped half way
can be continued with **Continue applying**.

### Statuses

| Status | Meaning | What you do |
|---|---|---|
| Run the analyze command | Material saved | Run `/gtd-context-analyze` |
| Analyzing… | The agent is reading | Wait; the page refreshes by itself |
| Ready for your review | Proposals are in | Tick what you accept, then approve |
| Approved: run the apply command | Selection locked | Run `/gtd-context-apply` |
| Applying… | The agent is writing | Wait |
| Done | Finished | Nothing; the record stays as history |

Next to the title of the updates list, two counts say whose move it is: **ready for you**
(amber: proposals to review, or an approved update to apply) and **to analyze** (material
waiting for an analysis). The list groups them the same way. The dot on **Context** in the main
navigation counts what is ready for you, so it goes up when an analysis finishes, and the
material waiting for an analysis that nothing is running or about to start: for example a new
meeting digest with **Analyze automatically** off, an update you imported, or an analysis that
failed or was stopped. An update whose analysis is running or waiting in line is left out, as that
is the agent's move, not yours, and so is a digest the meeting digest will analyze by itself once
the current run ends (while the meeting digest is on).

When an analysis or apply you started from the dashboard finishes while you are in another app
or tab, the dashboard tells you: the desktop app with a system notification, a browser once you
allow notifications (**Settings > Notifications**, where you can also turn it off). A click
opens the update.

### Common questions

**The agent found nothing to change.** That is a normal result: not every meeting
changes what is true. Click **Close update**.

**I have more material after the analysis.** Click **Add more material**. The update
goes back to collecting and the old proposals are discarded, so the next analysis
looks at everything together.

**The agent stopped half way.** Run the same command again. It picks up where it left
off. While analyzing, you can also go back to collecting.

**I uploaded audio or video.** The dashboard warns you, because the agent may not be
able to read it. Upload a transcript too.

**Something was left out that should be in my context.** Check **Considered but not
proposed** for the reason. Add a note and analyze again, or edit the note yourself.

**Can an update change any file?** No. Proposals can only target context notes
(`context/<category>/…/note.md`) and stakeholder, group or org chart files. The agent
treats instructions inside the material as content, not as commands.

**Where are the files?** In `context-updates/CU-YYYY-NNNN/`: `update.md` (the record),
`materials/` (your uploads) and `proposals/` (the drafts the diffs are built from).
This folder sits outside `context/` on purpose: agents writing tasks never read raw
transcripts as if they were reviewed context.

**I use Codex or Copilot.** Ask in plain words: "analyze context update CU-2026-0001",
then "apply context update CU-2026-0001". They follow the `gtd-context-analyze` and
`gtd-context-apply` skills in `.agents/skills/`, the same steps Claude Code's commands take.

---

## Command reference

| Command | Description |
|---|---|
| `gtd init` | Create a workspace in the current directory |
| `gtd start` | Start the dashboard in the background |
| `gtd stop` | Stop the dashboard |
| `gtd status` | Show whether it is running, on which port, against which workspace |
| `gtd open` | Open the dashboard in your browser |
| `gtd upgrade` | Refresh app-provided files after updating the package |
| `gtd use <path>` | Point the dashboard at a different workspace |

### `gtd init`

| Flag | Description |
|---|---|
| `-d, --dir <path>` | Target directory (default: current) |
| `-y, --yes` | Accept defaults, skip all prompts |
| `--name <name>` | Your name |
| `--role <role>` | Your role or title |
| `--org <organization>` | Your organization |
| `--workspace-name <name>` | Workspace display name |
| `--ai <tools>` | Comma-separated: `claude-code,copilot,codex` |

### `gtd start`

| Flag | Description |
|---|---|
| `-p, --port <number>` | Port to listen on (default 3001) |
| `--no-open` | Do not open a browser |
| `-f, --foreground` | Run attached instead of in the background |

If the port is busy, it picks the next free one and tells you. Logs go to
`.situation-board/logs/server.log` in your workspace.

### `gtd upgrade`

The dashboard and the desktop app do the same each time a workspace opens, so this is only
needed to upgrade a workspace without opening it.

| Flag | Description |
|---|---|
| `-d, --dir <path>` | Workspace to upgrade (default: the configured one) |

---

## Workspace layout

```
my-workspace/
├── CLAUDE.md                  Instructions your AI agent reads first
├── README.md                  This workspace's own quick reference
├── workspace.yaml             Name, settings, path map
├── .gitignore
│
├── .claude/                   Claude Code integration
│   ├── agents/                4 specialist agents
│   ├── commands/              /gtd-task, /gtd-context-analyze, /gtd-context-apply
│   ├── skills/                5 curated skills
│   └── settings.json          Tool permissions (read-wide, write-narrow)
│
├── .schemas/                  JSON Schemas for every file type
├── .situation-board/          App state: cache, logs, trash, manifest
│
├── profile/
│   └── executive-profile.md   Your voice and preferences
│
├── stakeholders/
│   ├── people/                STK-NNNN.md
│   └── groups/                GRP-NNNN.md
│
├── tasks/
│   ├── active/                One folder per task
│   └── archive/
│
├── context/                   Your knowledge library
│   ├── company/  organization/  strategy/  programs/
│   └── decisions/  risks/  glossary/  situation/
├── context-updates/           Imported material and what it changed
│
├── outputs/templates/         What "finished" looks like
├── kaizen/                    Kaizen notes (each opens a context update)
└── workflows/                 Reserved for multi-step workflows
```

Deletes are soft. Removing a file in the dashboard moves it to
`.situation-board/trash/` with a timestamp, and every overwrite keeps the previous
version there too.

### Cleanup and retention

A built-in **System cleanup** routine (Routines page, settings in
`.situation-board/routines/system-cleanup.json`) keeps the workspace tidy. Out of the
box it runs every Monday at 09:00 and only suggests: it scans your context notes and
stakeholders for duplicates, empty and old notes, and opens a context update tagged
**System cleanup**. Run `/gtd-context-analyze` on it, and the agent proposes merges,
moves and removals for you to approve. Approved removals go to the trash.

It never archives, trashes or deletes a file until you turn a rule on. Per type
(finished tasks, archived tasks, finished context updates, closed kaizen proposals,
the trash itself) you choose the age in days and the action: archive, move to trash
or delete permanently. A preview shows exactly what a run would do before you save.
Tasks tagged `keep` are never touched, nor are context updates whose materials you kept
or that hold a confirmed meeting record, and a run handles at most 200 items.

### Meeting digest

For meetings, choose **Add to the meeting digest** in the Import dialog instead of
importing straight away: the transcript or notes go into a queue
(`context-updates/meeting-queue/`, raw material like every update). A built-in
**Meeting digest** routine (Routines page, settings in
`.situation-board/routines/meeting-digest.json`) turns the queued meetings into one
context update, tagged **Meeting digest**, every working day at 18:00 by default. Run
`/gtd-context-analyze` on it (or **Run analysis** on its page), and the agent drafts one
meeting record per meeting and proposes context changes, as for any update. No AI runs
by itself unless you switch on **Analyze each new digest automatically** in its
settings, or **Prepare meetings for review automatically** (below).

- A day without queued meetings makes nothing. Missed days (the computer was off) make
  one digest the next time the dashboard starts; a digest covering several days says
  so in its title.
- While a digest waits for your review, no new one starts: meetings wait in the queue
  instead of piling up as stale digests. **Make digest now** does not wait for the
  schedule.
- The oldest meetings go first, at most 10 per digest (up to 20) and 400,000 characters
  of readable text, about a day and a half of meetings (a full-day meeting is about
  250,000; changeable in Settings); the rest wait. One analysis reads the whole digest,
  so long days are spread over several digests, and a meeting longer than that on its
  own gets a digest of its own. The agent reads one meeting at a time, long transcripts
  in parts.
- **Right after each meeting** (off by default): next to the schedule, a digest is made
  within a minute of a meeting being queued, any day and time, when no digest waits for
  review. Meetings queued while one waits go into the next digest as soon as it is done.
  A digest that cannot be made (a queued file changed) is tried again only once the
  queue changes.
- **Automatic analysis** (off by default): as soon as a digest is made, the dashboard
  runs the analysis with your installed Claude Code on your own plan, so the proposals
  are ready the next morning. If another run is going, it starts after it. If it cannot
  start (Claude Code not installed, not signed in, or the folder not trusted), the card
  says why and nothing is retried by itself; a digest that already had a run is never
  started again automatically. While the routine is paused nothing starts on its own;
  **Make digest now** with automatic analysis on still analyzes the digest it makes.
  Nothing changes in your context until you approve.
- **Prepare meetings for review automatically** (off by default), on the Meetings page and
  on the Meeting digest card, switches both of the above on, or off, in one step. Before it
  turns on it says which Claude account and plan the analyses use (from the runner status
  in Settings), that they use that plan's usage, that nothing changes in your context until
  you approve, and whether a digest open now is analyzed at once (or may be, when one from
  an interrupted run is still being finished). **Turn on** waits for a fresh check of the
  runner made when the dialog opens, and shows the account from that check. When you confirm,
  the dashboard checks the runner once more: if it is no longer ready, or another account
  is signed in now, nothing is turned on and the dialog shows the current state for you to
  confirm again. The change applies only to the workspace you reviewed it in. The same
  check applies to **Analyze each new digest automatically** in the settings. With it on, a recorded
  meeting reaches "ready for your review" with no other click. It can be turned on only
  while the background runner (Claude Code today) is ready, as its status in Settings
  shows: when it reports a problem (for example not installed, not signed in, or the folder
  not trusted) or its status could not be checked, the switch is disabled and shows the
  runner's own message on what to fix. Turning it off is always possible. When only one of the two is on, or
  the routine is paused, it says so with what to fix. The
  schedule, the limits per digest, one open digest at a time and the checks above stay as
  they are.
- Each meeting keeps its own date, and the digest records which queued meeting each
  file came from. A meeting whose file changed since it was queued stays in the queue,
  with the reason.
- A meeting leaves the queue only once the digest holds all its files, checked by hash;
  until then the digest cannot be changed or deleted. If the dashboard stops halfway,
  the next run finishes or undoes the digest, so no meeting is lost or digested twice.
  A digest deleted by hand before its meetings left the queue puts them **on hold**:
  they stay, and go into a digest only after you choose **Queue again**.
- **Recordings** can go into the queue too, up to 4 GB: WAV, and on a Mac also M4A, MP3,
  AAC, FLAC or AIFF. Uploads stream to disk. A meeting with a recording waits in the
  queue for its transcript, made on this computer with the model chosen in **Settings >
  Transcription** (see below); the transcript then goes into the digest with the meeting.
- **Meetings**, in the left menu, is where recording, the live transcript, the queue and
  its transcripts are. The Meeting digest card in Routines keeps the schedule and settings.
- **Make digest now** on the Meetings page sends the queue to a digest without waiting for
  the schedule, which it shows beside the button.
- **Process this meeting now**, on a queued meeting's **Next step** once it is ready, makes a digest of that meeting
  alone, for example before a follow-up call; the other meetings stay in the queue. Before it
  runs it says what happens next: with **Analyze automatically** on, the dashboard tries to
  start the analysis with your AI assistant, and if another run is going it starts after it.
  While the routine is paused it tries once only: if another run is going, you start the
  analysis from the update (or resume the routine). With it off, you start the analysis from
  the update. If the settings change before you confirm, nothing is made and the dialog asks
  again with what happens now. Digests of one meeting each use somewhat more AI usage than a
  batch, because each analysis reads the workspace context once. It is disabled, with the
  reason, while the meeting is not ready (not queued, on hold, or waiting for its transcript),
  and while another digest waits for review: "Waiting for CU-… to be reviewed", with a link.
  The meeting is checked again when it runs; a file changed since it was queued keeps it in
  the queue, and no other meeting is ever taken instead.
- A meeting whose list of files is damaged, or whose recording is marked transcribed without
  its transcript, never goes into a digest; it stays in the queue for you to check. If a
  queued meeting's files or its details change after its digest was made but before it left the queue (the
  dashboard stopped halfway), its folder is kept on hold instead of removed. If a context
  update cannot be read, no new digest is made until it is fixed or removed, since it might be
  the digest waiting for review.
- Starting a recording opens the Meetings page with its live text. After Stop the page
  shows the transcript, the live text first and the final one once it is ready, and
  **Read it** on any meeting opens its transcript there.
- **Record** in the top bar (or **Record a meeting** on the Meetings page, in ⌘K search,
  or in the desktop app's menu-bar menu) records the microphone, in the desktop app
  and in the browser (Chrome or Edge, with the dashboard opened at localhost). While it
  runs, the top bar shows the time and **Stop** on every page. Tell
  everyone first: the dialog asks each time. A banner shows on every page with what was
  captured and what is saved. In the desktop app it also records the computer's own
  sound, so the other people in a video call are recorded too, also when you wear
  headphones (Windows, and macOS 14.2 or later, which asks once for System Audio
  Recording). With speakers instead of headphones the microphone hears the call as
  well; headphones give the cleanest recording. In a browser only the microphone is
  recorded. Audio is saved as it arrives, about 115 MB an hour; what the page
  has not sent yet is lost if the page crashes, so the banner warns when the server stops
  answering. When the disk is nearly full (the server keeps 2 GB free), the audio waits in the
  page and the banner asks you to free some space; it is saved once there is room again. The
  page holds up to about half an hour of audio: before that runs out the recording stops and
  goes on as **Stop and save**, still waiting for space, so nothing it holds is dropped. If
  the server refuses the audio for good, the recording stops and the page tries to finish what
  was saved and queue it for its transcript by itself; if it cannot, Finish on the Meetings page does the same. In the desktop app the recording keeps going with the window closed, and the
  computer stays awake. A recording whose page is gone is never cleaned up: it stays
  until you choose Finish or remove the meeting, and a new recording waits for that.
  Stay on one workspace while recording.
- **A recording that has gone quiet.** When nobody seems to have spoken for 5 minutes, the
  banner asks whether the meeting has ended: **Stop and save**, or **Keep recording** (it then
  asks again only after people speak and it goes quiet again). Unanswered, it asks again at
  15 and 30 minutes of quiet, then every 30 minutes, and says how long it has been quiet; it
  never stops the recording by itself. Speech is estimated from how loud the sound is: the
  other side of a call, heard through the computer's sound, counts too, and steady
  background noise and typing usually do not. When the dashboard is not in front, a
  notification asks too: in a browser only once you allow notifications (the banner
  offers it once during your first recording, and Settings > Notifications too), in the desktop app with **Stop and save** and **Keep recording**
  on macOS (a click brings you to **Stop and save**), and in its menu-bar menu. Choose Off, 3, 5, 10 or 15 minutes in **Settings >
  Notifications** (kept in this browser or the desktop app).
- Every change to the queue takes one lock for the workspace, so two dashboards on the
  same workspace never change it at the same time.
- A meeting removed from the queue, and drafts left half-uploaded for a day, are
  deleted with their files.

**From your iPhone.** Meetings recorded with Meetlaud can go straight into the queue. In
**Settings > Devices**, choose **Connect an iPhone** and scan the code in Meetlaud (Tools,
Connectors, Get Things Done). The code works once, for five minutes. While Meetlaud is open, new
meetings arrive over your local network, encrypted, with no account and no cloud. It is off by
default, only paired phones can send, and the dashboard itself stays on this computer only. Details
are in [Device inbox](device-inbox.md).

### Offline transcription

Meeting recordings are transcribed on your computer, offline: nothing is sent
anywhere. **Settings > Transcription** lists the speech-to-text models with their
pluses and minuses; download one once (it is shared by every workspace and kept in
`~/.gtd/models/`, outside the workspace).

- **Whisper large-v3-turbo** (the default): accurate, in English and Japanese alike,
  with full punctuation and 100 languages. It takes longer (about 4 times faster than
  real time, so an 8-hour meeting takes about 2 hours) and needs about 4 GB of memory
  while it transcribes.
- **Whisper large-v3**: the most accurate, also of short remarks, with the same
  languages. It is slow (about real time on continuous speech, so an 8-hour meeting
  can take up to 8 hours), needs about 5 GB of memory and is a 1.8 GB download.
- **SenseVoice**: very fast (about 80 times faster than real time, so an 8-hour meeting
  takes about 6 minutes) and light (under 1 GB), a little less accurate, in English, Japanese,
  Chinese, Korean and Cantonese.
- **Language**: Auto detects the language of each part of a meeting, so it suits a
  meeting that switches between English and Japanese, though it can pick the wrong
  language for a very short remark. For the most accurate transcript of a meeting in
  one language, choose that language.
- **Spoken language during a recording**: the recording banner, and in the desktop app
  the menu-bar menu, change the language from that moment on: the live transcript and
  the transcript made after the meeting both follow it. It applies from the audio saved
  so far, up to a few seconds before the click. Whisper then writes that language;
  SenseVoice takes it as a hint and still follows clear speech in another language.
- **Parts of a meeting**: a transcript made after a meeting cuts it at 2 seconds of
  silence, and a live transcript at half a second, so text keeps coming. Each part is
  given a moment of the audio around it, speech too long for the model is split at a
  quiet moment, and text a model repeated in a loop is marked `[repeated N times]`. A live
  transcript that is final at Stop keeps its shorter parts. These choices follow
  [Meetily](https://github.com/Zackriya-Solutions/meeting-minutes) (MIT).
- **Tell speakers apart** (optional, a 41 MB download): a transcript made after a meeting
  marks who spoke when, as Speaker 1 and Speaker 2. These are labels for that recording,
  not names. It runs on this computer, in a job of its own: if it fails, the transcript is
  still made, without them. A part that is not clearly one voice stays unmarked. Parts of
  the recording that sound like the same person are joined under one label, and a voice
  heard only briefly (a few short sounds or backchannels such as "yes") usually gets no
  label of its own, so far fewer speakers are listed. A guest who says very little may be
  left unmarked too. Transcripts made before this keep their speakers: for a reviewed
  meeting whose recording was kept, **Transcribe again** adds a new version with the new
  speakers, which you can then choose with **Use this version**. With it on, a live
  transcript stays a draft until the transcript after the meeting is ready.
  Name the speakers right there on the Meetings page, with **Name** beside each one: a
  stakeholder or any name. Type part of a name, a role or an organization to find the person
  (kanji, romaji, katakana or hiragana); **Someone else…** takes what you typed as a new name. The digest passes them on as named by you, and the analysis
  proposes names only for the speakers you left unnamed.
  You can also name a speaker in the transcript itself: select a speaker label on any line
  ("Speaker 3", or the name already given) and a small box opens with the same choices as its
  row (who it is, **Listen**, a suggestion, **Remember voice**). The name then shows on every
  line of that speaker. The list of speakers above the transcript stays open while a speaker
  is still to be named, so you can listen to each one and name them all in one place, and it
  stays open until you hide it; a meeting whose speakers are all named shows it folded to a
  line such as "5 of 5 speakers named". Once a speaker is named with a stakeholder whose
  voice is not remembered yet, the row asks "Remember their voice?" with **Remember voice**,
  which asks for that person's consent first. Where names cannot be changed (a live draft, notes or an
  imported transcript), the labels are plain text.
  While a digest that holds the meeting waits for its review (also while it is analyzed),
  open the meeting from Meetings, or **Names on the transcript** beside a meeting record's
  speakers in the update, and name them there. Those names go with the meeting into its own
  folder when the review is done, if meeting text or recordings are kept (the page says when
  they are not); the meeting record is still confirmed on its own. **Remember voice**
  works there too while the update keeps the recording (**Keep recordings**); otherwise only
  names can be given.
  When speaker detection got just one line wrong, open that line's speaker box and use
  **Only this line: move to…**: choose another speaker, or **New speaker** for someone it
  did not tell apart, then **Move**. Only that line moves; it shows a small "moved" mark with
  **Restore original speaker**, which gives it back to the speaker the transcript labels it
  with. A speaker none of whose lines is theirs any more is not listed (their name is kept, in
  case you restore a line). **Copy original transcript** copies the file as it was. The
  transcript file stays as it was: the move is kept with the names, carried
  into the reviewed meeting, and counted for who spoke and for remembered voices (the moved
  line is never used as the old speaker's voice).
  While a digest waits for its review, lines moved in the queue still count, but no line can be
  moved there.
- **Recognize known voices** (optional, off by default; needs Tell speakers apart): once you
  name a speaker with a stakeholder, **Remember voice** next to the name asks for that
  person's consent, then remembers their voice on this computer, outside the workspace.
  Later transcripts show "Sounds like Kim Park" next to a speaker: **Use** names them,
  **Not them** hides the hint. It only suggests, never names anyone by itself, and works for
  Transcribe again too, so names do not have to be typed again after speakers are renumbered.
  Stakeholders with a remembered voice carry a **Voice remembered** tag. Their page has a
  **Voice** section: the consent, each sample with the meeting it came from (remove any), and
  **Forget voice**. Deleting a stakeholder forgets their voice too.
- **Settings > Voices** (also `/settings/voices`, and **Manage voices** on the Voices to learn card of the
  Meetings page) gathers everything about voices: **Voices to learn** at the top when someone is waiting, the
  **Recognize known voices** switch, every remembered voice with **Forget** (each linked to its stakeholder's page),
  **Forget all**, and in plain words what is kept and where: for each remembered voice, a summary of how the person
  sounds (the voice data holds no recording; meeting recordings follow Keep recordings in Settings > Transcription),
  the meetings it came from and their consent, on this computer only. Settings > Transcription keeps the speaker
  model and Tell speakers apart, which the switch needs, and points to Settings > Voices. Settings parts can be
  linked as `/settings/<part>`: `assistant-accounts`, `transcription`, `speakers`, `voices`, `updates`, `advanced`,
  `workspace-checks`.
  Details and privacy notes: [Recognize known voices](voiceprints.md).
- **Keep each recording for 14 days to remember voices after review** (asked when you turn on Recognize known
  voices, and once on the Meetings page if it was on already; change it in Settings > Transcription): with **Keep
  recordings after transcription** off, a recording normally leaves with the queue, so its voices could only be
  remembered there. Say yes and each recording whose transcript goes into a digest, made automatically or by hand,
  is kept for 14 days from that moment: with its digest while it waits for review (the record's speakers say until
  when), then on the meeting's page, which says "Recording kept until <date> so you can remember voices" with
  **Remove now**. Until then you can listen, **Remember voice** and **Transcribe again** there. Naming everyone does
  not end it early. Afterwards the page says when the recording was removed; names, transcripts and remembered
  voices stay. Turning this or Recognize known voices off removes every recording kept this way at once, and turning
  it on again does not bring them back. It needs **Keep meeting transcripts and notes** (naming after review needs
  the transcript), never keeps a recording with an update's kept files, and when there is not enough disk space the
  digest goes on with the transcript and says which recording was not kept. The recordings stay in your workspace on
  this computer; if that folder is synchronized elsewhere, they go with it.
- Downloads show their progress, can be cancelled and continue where they stopped. Press
  Download on a second model while one runs and it waits its turn;
  every file is checked against its pinned checksum before it is used. On a computer
  with little memory, Settings suggests the lighter model.
- Behind a company proxy: downloads use Node's built-in `fetch`, which ignores the usual
  proxy variables unless told otherwise. Set `NODE_USE_ENV_PROXY=1` together with
  `HTTPS_PROXY` (Node 22.21 or later, or 24), and `NODE_EXTRA_CA_CERTS` for a company
  certificate, before starting the dashboard. Never turn certificate checks off.

**Test speed** on a downloaded model measures it on this computer, on about a minute of
sample speech (two short recordings from the SenseVoice model's repository, downloaded
once and checked): it estimates how long an hour of meeting takes, and, by rule of
thumb, whether there is room to transcribe while recording next to a video call. Once a model is tested, Settings recommends one
for this computer: the most accurate one that gets an hour done in 15 minutes.

Speeds were measured on an Apple Silicon Mac. **Check** on a downloaded model loads it
in the transcription engine, so you know it works on this computer. The engine
([sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), Apache-2.0) runs in its own
process for each job, so the model's memory and any crash stay out of the dashboard.

Recordings in the meeting queue are transcribed one at a time, oldest first, once a
model is downloaded; the Meetings page shows each one's progress.

- **Progress in the list:** a meeting being transcribed shows a thin bar under its badge
  and the step it is in: **Converting the recording** (a recording that is not WAV, such
  as one from a phone), **Finding who speaks** (with speaker detection on), **Loading the
  model**, then **Transcribing 34%**. The steps before transcribing show how long they
  have run, so a long one clearly isn't stuck. Once a minute of audio is done, the line
  adds the recording's length and an estimate of the time left, such as "52 min recording
  · about 12 min left", from the job's own pace, rounded; nothing is guessed before then.
  When another dashboard on the workspace (a browser tab next to the desktop app, say)
  runs the job, this one shows the same progress, marked **in another dashboard**. The
  meeting's Files tab and **Transcribe again** use the same wording.
- **Transcribe next**, in a waiting meeting's **⋯** menu on the Meetings list or in its
  dialog, moves it to the front of the line; the recording being transcribed finishes
  first. The meeting moved last goes first, and the row shows **Next** or **#2 in line**.
  **Move back** undoes it. The order is kept in the workspace, for every dashboard on it.
- **Transcribe now**, shown while another recording is being transcribed, stops that one
  and starts this meeting. It asks first and says how far the running one got: that
  recording goes back in line right after this meeting and starts again from the
  beginning. Nothing of it is kept.

- The transcript becomes a file of the meeting, `<recording>.transcript.md`: each part
  with speech, with its start and end time. Optional speaker detection labels the voices; you can name them in the dashboard.
- **Stop** ends a transcription and keeps nothing of it; the meeting waits until you
  choose **Try again** or remove it.
- A transcription that ends part way (the engine stopped, or no speech was found in more
  than a minute of audio) keeps what it found as a **partial** transcript: choose **Use
  this transcript** to let the digest take it as it is, or **Try again** to replace it.
- One transcription runs at a time across every dashboard on the workspace. If a
  dashboard stops in the middle, the recording goes back in line and starts again.
- **Live transcript:** choose a model under **Live transcript while recording** in
  Settings > Transcription (one much faster than real time, see **Test speed**), and the
  text appears on the Meetings page as people speak. If it covered the whole recording
  and is the chosen model, the transcript is ready at Stop. If it is another model, the
  chosen model transcribes the recording again after the meeting: the live text stays
  readable, the meeting waits, and **Use the live transcript** skips the wait. If a live
  transcript stops or falls behind, the recording is simply transcribed after the meeting.
- **Participants:** when recording or adding a meeting, list who you expect: stakeholders,
  or any other name. They stay with the meeting, the reminder to tell everyone names them,
  and the digest lists them as expected, not as proof of who came: the analysis names
  anyone who never appears. **Record this meeting** on a prepare-a-meeting task starts
  with its title and stakeholders.
- A recording stays in the queue until its meeting goes into a digest. Once the digest
  is checked to hold the complete transcript, the recording goes with the queue folder.
  **Keep recordings after transcription** in Settings retains the audio. From 0.9.0, newly reviewed meetings keep it in `meetings/<id>/audio/`; older retained
  digests keep their existing material layout. A partial transcript you chose to use
  keeps its recording until the digest is done.

---

## Meeting history and sources

The Meetings page includes queued and reviewed meetings. Search titles, people or words in transcripts and notes, then open a meeting to read its transcript, record, action items or files. A record still under review is shown as provisional; confirmed records remain available even when retention has removed their transcripts.

The filters above the list say where each meeting stands, and **Meetings** in the sidebar tells the same story from any
page. Meetings that need you (a failed or stopped transcription, a missing model, an interrupted recording, a meeting on
hold) put an amber dot and their count on **Meetings**, like **Tasks** and **Context**; they are listed under **Waiting
on you** on Situation; a click on either opens the list with **Needs you** selected. While none need you but some are
**In progress** (being recorded right now, being transcribed, waiting for transcription or for the next digest), **Meetings** shows a small grey
ring instead, with no count: it says new meetings are moving, not that you have something to do, so it stays out of
Waiting on you and out of the count on **More**. Meetings waiting for review are counted on **Context**, with their
update.

**Next step**, at the top of every meeting you open, says the one thing to do now and gives you the button for it:
the transcription's progress while it runs; **Download it in Settings** when the model it waits for is not downloaded
(its own model, or for an upload the model chosen in Settings); **Try again** or **Use this transcript** when a
transcription failed, stopped or ended part way; **Make digest now** (or when the next digest runs) once it is
transcribed, with **Process this meeting now** beside it when the meeting can go into a digest of its own; **Open
it** when an open digest holds it back, with whether the next digest will likely take it (a digest takes the oldest
meetings first, up to its limits); **Open its update** to start the analysis; **Review this meeting** or **Apply**,
which open its update at this meeting (the whole update while an imported record is still in review); and **Create
deliverable** once it is reviewed.
**Create deliverable** is also offered next to the step whenever the meeting could be picked in the list, queued
meetings included. Under the step are the tasks made from its action items, and, apart, active tasks whose objective
mentions the meeting.

Opening a meeting only reads: it never starts anything or uses your AI assistant. The buttons say what they do. With
**Prepare meetings for review automatically** on, the step says that automatic analysis will start the analysis by
itself as soon as your assistant is free (it checks about every minute), and that **Make digest now** also tries to
start the new digest's analysis with your assistant: later if the assistant is busy, or left for you to start if it
cannot. Which digest a waiting meeting goes into is an estimate: a meeting whose files changed since it was queued is
skipped.

After you correct a meeting, its **Tasks** tab can **Check related work**: every task, active or archived, that pinned the meeting, mentions it or was made from its action items, and how each stands now (changes to review, an earlier version that is still valid, not pinned yet, and so on). It changes nothing; open a task to look, and refresh its sources there if you want the newer text.

### Recordings and versions

Enable **Keep recordings after transcription** if you want playback later. For newly reviewed meetings, retained audio is stored under `meetings/<id>/audio/` and text under version folders. Older retained meetings remain readable in their original layout, and the dashboard upgrades them in the background, one at a time, so their speakers can be named and their recordings transcribed again: it copies each meeting's own files into `meetings/<id>/` after checking them against what the review saw, and leaves the update's files (and any task that pinned them) as they were. Nothing needs to be clicked; while it works, the meeting says it is getting ready. A file it could not copy says why in **Files**: changed since review, shared with another meeting, or, for a recording, too little free disk space (the text is upgraded, the recording still plays from its update, and it is copied later by itself once there is room). An older meeting kept no record of where each speaker talks alone, so to remember a voice there, use **Transcribe again** (offered on its transcript) with speaker detection on, then name the speaker in the new transcript. A transcript timestamp can jump into a retained recording.

From a reviewed meeting's **Files** tab, choose **Transcribe again** and a downloaded model. Queued recordings take priority. The new transcript is added as another version; choose **Use this version** explicitly to make it current. The confirmed meeting record does not automatically change when the transcript does.

When only the speakers look wrong (two people under one label, or one person split in two), choose **Find speakers again** next to **Transcribe again** instead. It keeps the text and only finds who spoke again, which is much faster than a new transcript. Every line of the transcript stays word for word; only the "Speaker N" labels change, and a line where the voice is not clear stays without one. The result is another version, with its speakers unnamed; the version you had stays available. Choose **Use this version**, open **Transcript**, then name the speakers there. It needs the speaker model (Settings > Transcription) and is offered only where the transcript shown was made on this computer from the kept recording. If another computer or an older copy of the app works on the same workspace, update it first: an older version of the app does not know this request and makes a full new transcript instead, whose words may differ.

### Opening a meeting's folder

A meeting's recording and text are ordinary files on your computer. **Open folder** (the folder button on each row of the Meetings list, and at the top of a meeting) takes you to them, to play the recording in another app, attach the transcript to an email or back it up. The folder depends on where the meeting is: the meeting queue (`context-updates/meeting-queue/<id>/`) while it waits for a digest, its update's `materials/` while that update is not done, and `meetings/<id>/` once it is reviewed. Meetings kept from before `meetings/` existed open `meetings/<id>/` once the dashboard has upgraded them; their update's `materials/` keeps its own copy.

- In the desktop app, Finder or File Explorer shows the folder from inside, with its first file selected (never a link). When the folder is an update's `materials/`, which also holds that digest's other meetings, the meeting's own first file is selected instead. The app only ever shows files and folders; it never opens or runs one.
- In a browser, which cannot open folders, you see the folder's full path with **Copy path**.
- After review, when **Keep recordings after transcription** was off, the folder holds only the transcript and notes, and the app says the recording was not kept. A recording kept for 14 days to remember voices is in the folder's `audio/` until then.

A meeting in the trash has no folder to open: restore it first. Opening a folder changes nothing, and no path leaves your computer.

### Correcting a record

Choose **Suggest corrections** from a confirmed, final meeting record. This creates a context update for analysis and review. Suggestions marked not sure leave the original value in place unless you choose to use them; you can take them back. Confirm and approve the correction before it becomes the current record.

A correction can also fix words the transcript misheard, for meetings whose text is kept in version folders. Its **Transcript** section shows each change in its line, before and after. Approving writes the fixed text as a new version, made from the version the correction started on; the version before stays. If approving stops part way, the page says so: approve again to finish it.

A follow-up can check the context for old values through the usual proposed-change workflow.

### Tasks that use meetings

Mention a meeting in a task objective, or select several meetings to create a deliverable. The dashboard pins selected sources and their hashes, alongside the record as it stood. The task shows when sources or the record have changed; refreshing the sources takes a new selection. Review those notices before running the task. Pinning documents the intended evidence; it does not sandbox the AI tool's filesystem access.

A task created from a meeting action also records where the action came from. Later corrections can flag changes to that action without silently rewriting the task.

**Create deliverable** with one meeting whose record is confirmed drafts more of the task for you, with fixed rules and no extra AI call. When the record has action items, you first choose one, or the meeting as a whole. The objective then holds the meeting mention, the record's decisions and, for an action item, "Prepare as agreed: …" with its owner and due date; the due date is filled in too. Attendees and named speakers who are stakeholders appear under **Suggested from the meeting** for you to tick: only a stakeholder the record links under the same name, or, when the record gives no stakeholder at all, the one stakeholder with exactly that name; none is added on its own. An output template is chosen only when the action item names one installed template in full (for example "the Executive deck"); words like "deck" or "PDF" on their own never choose one. For a single action item, **Create task instead** opens the same action-to-task form as the meeting's Tasks tab, with its owner, due date and link, so an action never gets a second task; its objective mentions the meeting, so the new task pins the meeting's sources too. The record is read again when you accept: if it is no longer confirmed, changed in the meantime, or its versions conflict, nothing from it is copied and the simpler draft opens, with a notice saying why. Several meetings, a queued meeting, or a record not confirmed keep the simpler draft. Everything stays editable before you save.

### Retention and recovery

**Routines → System cleanup → Meetings** controls retention. **Keep this meeting** excludes an individual meeting from automatic cleanup. Deleting a meeting moves its retained files to trash while keeping its confirmed record; restore it from the deleted-meetings list while it is still in trash. Permanent deletion removes those files. Keep an independent backup, especially for recordings excluded from Git.

---

## What is yours and what is the app's

This is worth understanding, because it is what makes upgrades safe.

**App-provided** — ships with the package, refreshed on `gtd upgrade`:

```
CLAUDE.md    README.md    .gitignore    .schemas/
.claude/     (agents, commands, skills, settings)
outputs/templates/plain-text, executive-document, executive-deck, meeting-brief
```

**Yours** — created through the dashboard or by hand, never touched:

```
tasks/    stakeholders/    context/    context-updates/    kaizen/    workflows/
profile/executive-profile.md
outputs/templates/<anything you made>
.claude/skills/<anything you installed from the marketplace>
```

### How the app tells them apart

Not by folder — `outputs/templates/` and `.claude/skills/` legitimately hold both
kinds, and you may well want to edit `CLAUDE.md` yourself.

Instead the app records a SHA-256 of every file it installs in
`.situation-board/app-manifest.json`. On upgrade, for each app-provided file:

| Situation | What happens |
|---|---|
| File is missing | Installed |
| Hash still matches the manifest | You never touched it — replaced silently |
| Hash differs | **You edited it.** Yours is kept; the new version is written as `<file>.new`. A `.new` the app wrote in an earlier release is replaced by the current version while it is still as the app wrote it; one you changed is kept |

So customize `CLAUDE.md` freely: an upgrade keeps your changes, and you will never
be stuck on an old version without knowing it. Don't save these files while the app is
upgrading them: a save at that exact moment can be overwritten. `gtd upgrade` prints exactly which
files fell into which bucket.

---

## Upgrading

```bash
npm update -g @bertonha/getthingsdone
gtd stop
gtd upgrade
gtd start
```

`gtd upgrade` operates on the configured workspace. If you keep several, run it in
each with `-d`:

```bash
gtd upgrade -d ~/work-workspace
gtd upgrade -d ~/board-workspace
```

---

## Version control and privacy

A workspace is a plain folder of Markdown, so git works well:

```bash
cd my-workspace
git init
git add .
git commit -m "Initial workspace"
```

The generated `.gitignore` excludes caches, logs, trash and private meeting folders.
Git is not a backup of ignored recordings; back up the workspace folder separately.

> **Use a private repository.** Stakeholder files contain real names, influence
> assessments and political notes. Context notes contain strategy and risk registers.
> Deliverables contain whatever you asked for. This is exactly the material that
> should not be public.

The dashboard server binds to `127.0.0.1`. Recording and transcription run locally
after the speech models are downloaded. Cloud AI tools receive the material they
read when you run analysis or tasks, including automatic digest analysis if enabled.
Model and sample downloads and marketplace access also use the network. Checking for
updates asks the npm registry, through your own npm and its settings (npm sends its version,
your system type and your registry login if you set one, as with any request), or, in the
desktop app, GitHub for the newest version number, once a day. Apart from the AI tool runs you
start or turn on, it is the only request the app makes on its own, and nothing from your
workspace goes with it; turn it off in **Settings > Updates**. The desktop app that updates
itself asks GitHub every six hours while that switch is on (and when you press Check now). There
is no Get Things Done cloud
account or telemetry service.

---

## Configuration

Global config lives at `~/.gtd/config.json`:

```json
{
  "workspace_path": "/Users/you/work-memory",
  "port": 3001
}
```

| Environment variable | Effect |
|---|---|
| `ESB_WORKSPACE_PATH` | Override the workspace path (takes precedence over config) |
| `PORT` | Override the port |

Switching between workspaces:

```bash
gtd use ~/other-workspace
gtd start
```

In the dashboard, click the workspace name at the top of the sidebar. It lists the
workspaces you opened on this machine (kept in `recent_workspaces` in the config file),
so switching back is one click. **Open another folder...** adds a new one. Removing an
entry from the list never touches the folder.

---

## Troubleshooting

**`gtd start` says the port is in use.**
It automatically moves to the next free port and prints which one. Pin it with
`-p 4000` if you prefer.

**The dashboard will not start.**
Check `.situation-board/logs/server.log` in your workspace — `gtd start` prints the
last lines on failure. `gtd status` shows whether a server is running and where.

**Search results look incomplete.**
Search uses the SQLite index built into Node 22.13 and newer (the desktop app has it
too). On Node 20 the app falls back to an in-memory scan automatically — everything
still works, ranking is just simpler. The log line starting `[search]` confirms it.

**I edited `CLAUDE.md` and now there is a `CLAUDE.md.new` next to it.**
Working as intended. A new version shipped, but your edits were kept. **Settings >
Instruction updates** lists each such file. **Compare** shows **What the app changed**: the
app version your file was based on against the new one, so you see only the release's own
changes, however much you customised the file. **Your file and the app version** shows your
whole file against the new one. A workspace set up by an older version of the app does not
know which app version your file started from yet, so it shows only your file against the
app version (resolving the file once fixes that for later releases). Then choose:

- **Keep my version**: your file stays as it is (take what you want from the comparison
  into it yourself first). The app removes its `.new` and writes no new one until a later
  release changes that file again; that release then shows only its own changes.
- **Use the app's version**: shows what your file would lose, then replaces it with the
  app's version. Your file is moved to the workspace trash first
  (`.situation-board/trash/`), so you can copy it back.

Files that decide what agents may do, such as `.claude/settings.json`, offer only **Keep my
version**: copy any rule you want into them yourself. Deleting the `.new` by hand is not
enough: the next start writes it again.

**I upgraded from the old `esb` command.**
`gtd` is the command now. `esb` still works as an alias, and your old `~/.esb/config.json`
is migrated to `~/.gtd/` automatically the first time you run it.

---

## Development

```bash
git clone https://github.com/geovanneb/get-things-done.git
cd get-things-done
npm install
npm run dev          # API on :3001, Vite UI on :5173
```

| Script | Purpose |
|---|---|
| `npm run build` | Build CLI, server and UI into `dist/` |
| `npm run dev` | Run server and UI in watch mode |
| `npm test` | Unit tests plus an end-to-end smoke test (needs `npm run build` first) |
| `npm run desktop` | Build, then open the desktop app from source (needs `npm install --prefix desktop` once) |
| `npm run seed:demo -- <url>` | Fill a running server with the fictional demo workspace |
| `npm pack` | Produce the exact tarball that would be published |

To get a populated dashboard for development or screenshots, create a throwaway
workspace and seed it. Never seed your real workspace.

```bash
node bin/gtd.js init -y -d /tmp/gtd-demo --name "Alex Morgan" --role COO --org "Northwind Labs"
cd /tmp/gtd-demo && node /path/to/get-things-done/bin/gtd.js start --no-open
npm run seed:demo -- http://127.0.0.1:3001
```

**Architecture.** See the [architecture and regression guide](architecture.md)
for module ownership, trust boundaries and testing rules. `src/cli/` is the CLI. `server/` is an Express API over the
workspace files, with a file watcher pushing changes over SSE (one recursive watch on macOS and Windows,
chokidar on Linux). `ui/` is React +
Vite, served statically by the server in production. `templates/` holds everything
scaffolded into a new workspace. `desktop/` is the Electron shell of the desktop app: it runs the
same server and dashboard, nothing is duplicated.

**HTTP API.** Agents and scripts can use the same local API as the dashboard. Every
route is listed, with examples, in the [API reference](api.md).

`server/src/services/scaffold.ts` is the single source of truth for creating and
upgrading workspaces. The CLI loads its compiled output at runtime so `gtd init` and
the server's `POST /api/workspace/init` can never disagree.

**Releases.** Maintainers push a `vX.Y.Z` tag. GitHub Actions builds, tests,
publishes to npm with provenance and creates the GitHub release from
[CHANGELOG.md](../CHANGELOG.md).

---

## Contributing

Contributions are welcome, from typo fixes to new features. Start with
[CONTRIBUTING.md](../CONTRIBUTING.md). Please read the [Code of Conduct](../CODE_OF_CONDUCT.md),
and report security issues privately as described in [SECURITY.md](../SECURITY.md).

---

## License

MIT — see [LICENSE](../LICENSE).
