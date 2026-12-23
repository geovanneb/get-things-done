# Contributing to Get Things Done

Thanks for taking the time to help. Bug reports, docs fixes, new templates and code
are all welcome. You do not need to be an expert: if something confused you, that is
worth an issue.

## Ground rules

- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Never paste real workspace content into an issue, PR, screenshot or test. A
  workspace holds stakeholder names and private notes. Use made-up data, like the
  demo workspace in `scripts/seed-demo.mjs`.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## How we work (GitHub Flow)

`main` is always releasable. All work happens on short-lived branches and lands
through pull requests.

1. **Open or pick an issue** for anything bigger than a small fix, so we can agree on
   the approach before you write code. Issues labelled `good first issue` are a
   good place to start.
2. **Fork the repo** and create a branch from `main`:
   - `fix/<short-description>` for bug fixes
   - `feat/<short-description>` for new features
   - `docs/<short-description>` for documentation
   - `chore/<short-description>` for tooling and dependencies
3. **Make your change** with tests where it makes sense.
4. **Open a pull request** against `main`. Fill in the template and link the issue
   (`Fixes #123`).
5. **CI must pass** and a maintainer reviews. We squash-merge, so the PR title becomes
   the commit message.

Releases are cut from `main` by a maintainer pushing a version tag. You do not need
to bump the version in your PR.

## Keeping pull requests independent

We squash-merge: the commits on your branch become one new commit on `main`, and the
original commits are not on `main`. A branch that still carries them can show changes
that are already merged, or conflict. These habits keep each PR easy to merge.

### Set up your fork once

```bash
git remote -v          # origin = your fork
git remote add upstream https://github.com/geovanneb/get-things-done.git
```

`origin` is your fork (you push there). `upstream` is this repository (you start new
branches from it).

### Start every PR from the latest main

Even while your other PRs are still open, start each new one from `upstream/main`, next
to the others rather than on top of them:

```bash
git fetch upstream
git checkout -b feat/my-change upstream/main
```

- **One logical change per PR**, so it can be reviewed and merged on its own.
- **Don't add to the same spot as your other open PRs.** If two PRs both append to the
  end of `ui/src/index.css`, or both add smoke checks in the same place in
  `scripts/smoke-test.mjs`, they are likely to conflict once one is merged. Put each
  change next to the code it belongs to. This lowers the risk; it does not remove it.

### When a change needs another PR that isn't merged yet

A depends on nothing; B needs A's code or behaviour. Two options:

- **Wait (easiest).** Finish A, open its PR and work on something else. When A is
  merged, fetch `upstream` and start B from the new `main`.
- **Build on A, and move B onto main after A is merged.**
  1. Create B from A's branch and **note the commit you started from**:

     ```bash
     git checkout -b feat/b feat/a
     git rev-parse feat/a      # write this down, e.g. in a comment on B's PR
     ```

  2. Open B as a **draft** and write in its description:
     **"Depends on #A, please merge that first."**
  3. When A is merged, replay only B's own commits onto the new `main`, using the commit
     you noted (not the branch name, which may have moved or been deleted):

     ```bash
     git fetch upstream
     git rebase --onto upstream/main <noted-commit> feat/b
     git range-diff <noted-commit>..origin/feat/b upstream/main..feat/b   # B's changes only?
     npm run build && npm test
     git push --force-with-lease origin feat/b
     ```

     If the maintainer changed A before merging it, check B against what actually landed.
  4. Remove the "Depends on" line. When CI has passed on this push and GitHub shows no
     conflicts with `main`, mark B as ready for review.

**Chains (A, then B, then C).** When A is merged, move B onto `main` as above, and move C
onto the new B straight away (`git rebase --onto feat/b <B's old tip> feat/c`, noting B's
old tip first). C stays a draft until B is merged. Keep the old branches until every PR
that depends on them has been moved.

### Before you mark a PR as ready

- GitHub shows no conflicts with the current `main`.
- CI passed on your latest push. Marking a draft as ready does not run CI again, and a
  green check from an older push says nothing about today's `main`.
- The diff contains only this change, and any dependency on another PR is stated.

## Commit and PR titles

We use [Conventional Commits](https://www.conventionalcommits.org/) for PR titles,
because they become the commit on `main` and feed the release notes:

```
fix(board): keep blocked status when dropping in the same column
feat(cli): add --port to gtd open
docs: explain workspace upgrades
```

Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`.

## Development setup

You need Node.js 20.19 or newer (22 recommended, see `.nvmrc`) and npm.

```bash
git clone https://github.com/<you>/get-things-done.git
cd get-things-done
npm install
npm run dev          # API on :3001, Vite UI on :5173
```

Before you push:

```bash
npm run lint         # ESLint; CI fails on errors, warnings are allowed for now
npm run build        # type-checks and builds CLI, server and UI
npm test             # unit tests + end-to-end smoke test
```

Prettier is set up too. Most of the code has not been formatted with it yet, so format only
the files you changed (`npx prettier --write <files>`) rather than running `npm run format`
on everything, to keep your PR free of unrelated changes.

The smoke test creates a throwaway workspace in a temp folder with its own HOME,
starts the built server, seeds fictional data and checks the API. It never touches
your own config or workspaces.

### Seeing a populated dashboard

```bash
node bin/gtd.js init -y -d /tmp/gtd-demo --name "Alex Morgan" --role COO --org "Northwind Labs"
cd /tmp/gtd-demo && node /path/to/get-things-done/bin/gtd.js start --no-open
npm run seed:demo -- http://127.0.0.1:3001
```

### Where things live

| Path | What it is |
|---|---|
| `src/cli/` | The `gtd` command |
| `server/` | Express API over the workspace files, file watcher, SSE |
| `ui/` | React + Vite dashboard |
| `desktop/` | Electron shell for the Mac and Windows app (own `package.json` and lockfile, see `desktop/README.md`) |
| `templates/` | Everything scaffolded into a new workspace (AI agent setup, schemas, output templates) |
| `scripts/` | Demo seed, smoke test and repository checks |

`server/src/services/scaffold.ts` is the single source of truth for creating and
upgrading workspaces. Change workspace structure there, not in the CLI.

## Private names

This repository is public, and so is its history: a real name that is merged cannot be fully taken back.
Every name in code, tests, comments, commits and PR text must be invented. That includes client acronyms
and glossary terms.

- Run `npm run hooks:install` once per clone. Before each commit, `scripts/check-private-names.mjs` compares
  the staged files and the message with the stakeholders (people and organizations) of the workspaces the app
  knows on your computer. Nothing leaves your computer.
- Put anything else that must not appear, such as a surname alone or a project name, in
  `~/.gtd/private-names.txt`, one per line. `!Some Name` allows a name that is reported by mistake.
- `npm test` and CI reject a Japanese full name that is not on the fictional list in the script. Add a name there
  only if you invented it.
- On every pull request, CI also compares the files, title, description and commit messages with the
  maintainer's private list (the `PRIVATE_NAMES` secret). It reports the line, never the name.

The check finds names it has been told about, and Japanese full names. It cannot recognize an unknown name in
Latin letters or text in an image, so still read your diff.

## Architecture and regression rules

Read [the architecture guide](docs/architecture.md) before changing persistence or
HTTP boundaries. Keep route handlers focused on HTTP, domain operations in services,
and shared parsing, file access and writes in the existing utilities.

- Parse and serialize Markdown through `server/src/utils/markdown.ts`. Workspace and
  marketplace content is data; executable frontmatter is forbidden. `test:harness`
  rejects direct parser imports outside this boundary.
- Validate request-derived path components before joining them. Use `fileInside` for
  file responses and mention resolution, `sendFile` for sandboxed previews, and
  `saveAttachment` for uploads. Cover traversal, symlinks and protected metadata.
- Use `atomicWrite` for replacement writes; never share a fixed temporary filename.
  Atomic replacement is not a transaction for a read-modify-write operation.
- Keep local request checks before body parsers and routes. Test rejected requests
  for absence of side effects as well as their status code.
- Async UI requests must not publish state after cancellation. Keep large feature
  changes independently reviewable and measure performance before adding caches.
- Every security or persistence fix needs a failing-before regression in
  `server/tests/` and API behaviour changes need smoke coverage. Tests must use
  temporary directories and fictional fixtures, never the configured workspace.

`npm test` runs the parser boundary check, server regressions, UI unit tests and
built-package smoke tests. CI runs them on Node 20, 22 and 24 and rejects high or
critical production dependency advisories. Run `npm run build` before `npm test`.

## UI changes and the design system

The dashboard has a small design system: tokens, shared components and a showcase at
`/design-system`. Read [docs/design-system.md](docs/design-system.md) before changing UI. In short:
reuse the shared components, use tokens rather than literal values, cover loading, empty, error and
disabled states, and check your screens at phone, tablet and desktop widths, in both themes and
with the keyboard.

- `npm test` includes `test:design`, a static check of the rules. A justified exception takes a
  `// design-exception: <reason>` comment.
- Behaviour a person triggers (clicks, focus, keys, dialogs) is tested in a DOM in plain Node:
  `*.dom.test.tsx` files run by `npm run test:dom --workspace=ui`. See "Testing behaviour in a
  DOM" in [docs/design-system.md](docs/design-system.md).
- `npm run test:visual` checks every page in a browser (no sideways scroll, labelled fields, named
  buttons, colour contrast, dialog keyboard behaviour) and compares screenshots of stable screens.
  It needs `npm run build` and Playwright (`npm i --no-save playwright && npx playwright install chromium`).

## Changes to workspace templates

Files under `templates/` end up in users' workspaces. If you change them:

- Keep them generic. No company names, people or internal jargon.
- Think about `gtd upgrade`: existing users get the new version of app-owned files.
- Mention the change in the PR so it lands in the changelog.

## Updating screenshots

Screenshots in `docs/screenshots/` come from the demo workspace. If your change
alters the UI noticeably, regenerate the affected ones from seeded data only, at
1440x900, and keep them under about 500 KB each.

## Questions

Open a [discussion](https://github.com/geovanneb/get-things-done/discussions) or an
issue. There are no silly questions.
