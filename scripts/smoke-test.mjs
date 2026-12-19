#!/usr/bin/env node
/**
 * End-to-end smoke test against the built package (run `npm run build` first).
 *
 * Creates a throwaway workspace with the real CLI, starts the bundled server,
 * fills it with the demo data and checks the main API surfaces. Everything runs
 * in a temp directory with its own HOME, so it never touches your config.
 */
import { closeTestWorkspace } from './close-test-workspace.mjs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-smoke-'));
const home = path.join(tmp, 'home');
const ws = path.join(tmp, 'workspace');
fs.mkdirSync(home);
const port = 3900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: home, USERPROFILE: home };

// Node 20's fetch can reuse a keep-alive socket the server has just closed:
// the demo seed runs in its own process for longer than the server's 5-second
// idle timeout, so the connection this script opened earlier is gone by the
// time it asks again. Newer Node versions retry this themselves. Retry a GET
// once in that case; anything else still fails as it should.
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  try {
    return await nativeFetch(url, init);
  } catch (err) {
    const closed = ['UND_ERR_SOCKET', 'ECONNRESET'].includes(err?.cause?.code);
    if (!closed || (init.method ?? 'GET').toUpperCase() !== 'GET') throw err;
    return nativeFetch(url, init);
  }
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures++;
}

execFileSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'init', '-y', '-d', ws,
  '--name', 'Alex Morgan', '--role', 'COO', '--org', 'Northwind Labs', '--ai', 'claude-code,copilot,codex'],
  { env, stdio: 'pipe' });
check('gtd init creates a workspace', fs.existsSync(path.join(ws, 'workspace.yaml')));
check('gtd init writes the Claude Code setup', fs.existsSync(path.join(ws, 'CLAUDE.md')));
check('gtd init gives Codex and Copilot the workspace procedures as skills',
  ['gtd-task', 'gtd-context-analyze', 'gtd-context-apply', 'executive-report-writer', 'risk-analysis']
    .every((name) => fs.existsSync(path.join(ws, '.agents', 'skills', name, 'SKILL.md'))));
{
  // A file given as the folder used to end in a raw ENOTDIR after part of the setup had started.
  const notAFolder = path.join(tmp, 'notes.txt');
  fs.writeFileSync(notAFolder, 'Board pack notes\n');
  const r = spawnSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'init', '-y', '-d', notAFolder], { env, encoding: 'utf8' });
  check('gtd init refuses a file as the workspace folder with a clear message',
    r.status === 1 && /is a file, not a folder/.test(r.stderr) && !/ENOTDIR/.test(r.stdout + r.stderr) && fs.readFileSync(notAFolder, 'utf8') === 'Board pack notes\n',
    `status ${r.status}: ${(r.stdout + r.stderr).trim().slice(-160)}`);
}

// `gtd upgrade` used to say "run gtd stop first" and then refresh the files under a running dashboard anyway.
{
  const { createHash } = await import('node:crypto');
  const pidFile = path.join(home, '.gtd', 'gtd.pid');
  const manifest = path.join(ws, '.situation-board', 'app-manifest.json');
  // Leave the workspace behind the app, so that an upgrade that runs has something to change: one app-owned file
  // is an older app version the user never edited (the manifest lists its hash), and another one is missing.
  const outdated = path.join(ws, '.schemas', 'context.schema.json');
  const missing = path.join(ws, '.schemas', 'task.schema.json');
  const oldContent = '{ "title": "an older app version" }\n';
  fs.writeFileSync(outdated, oldContent);
  const listed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  listed.files.find((f) => f.path === '.schemas/context.schema.json').sha256 = createHash('sha256').update(oldContent).digest('hex');
  fs.writeFileSync(manifest, JSON.stringify(listed, null, 2));
  fs.rmSync(missing);
  const snapshot = () => JSON.stringify([fs.readFileSync(manifest, 'utf8'), fs.readFileSync(outdated, 'utf8'), fs.existsSync(missing)]);
  const before = snapshot();

  const upgrade = () => {
    const r = spawnSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'upgrade', '-d', ws], { env, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const record = (pid, recordPort) => {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, JSON.stringify({ pid, port: recordPort, workspace: ws, startedAt: new Date().toISOString() }));
  };
  const fake = spawn(process.execPath, ['-e', `
    const server = require('http').createServer((req, res) => res.end(JSON.stringify({ status: 'ok', pid: process.pid })));
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
    setTimeout(() => process.exit(), 60000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const fakePort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fake dashboard did not start')), 10_000);
      fake.stdout.once('data', (d) => { clearTimeout(timer); resolve(Number(String(d).trim())); });
    });

    record(fake.pid, fakePort);
    const running = upgrade();
    const refused = running.status === 1 && /dashboard is running.*Nothing was changed/.test(running.out)
      && !/Workspace up to date/.test(running.out) && snapshot() === before;
    check('gtd upgrade does not refresh files under a running dashboard', refused, refused ? '' : `status=${running.status} ${running.out}`);

    // Nothing answers on the recorded port: it may be a hung or older dashboard, or another program.
    const silent = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
    });
    record(fake.pid, silent);
    const unknown = upgrade();
    const explained = unknown.status === 1 && /could not be confirmed as the dashboard.*Nothing was changed/.test(unknown.out)
      && unknown.out.includes(`delete ${pidFile}`) && !/--force|Workspace up to date/.test(unknown.out)
      && snapshot() === before && fs.existsSync(pidFile);
    check('gtd upgrade explains a process it cannot confirm and changes nothing', explained,
      explained ? '' : `status=${unknown.status} ${unknown.out}`);
  } finally {
    fake.kill();
  }

  // The old dashboard has exited (as after `gtd stop`, or the update helper waiting for it): its PID file is stale.
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => gone.once('exit', resolve));
  record(gone.pid, port);
  const stale = upgrade();
  const ran = stale.status === 0 && /Workspace up to date/.test(stale.out) && !fs.existsSync(pidFile)
    && fs.readFileSync(outdated, 'utf8') !== oldContent && fs.existsSync(missing);
  check('gtd upgrade runs once the recorded dashboard is gone, and refreshes the files', ran,
    ran ? '' : `status=${stale.status} ${stale.out}`);
  fs.rmSync(pidFile, { force: true });
}

const server = spawn(process.execPath, [path.join(root, 'dist/server/index.js')], {
  env: { ...env, ESB_WORKSPACE_PATH: ws, ESB_UI_PATH: path.join(root, 'dist/ui'), PORT: String(port), NODE_ENV: 'production', GTD_DISABLE_UPDATES: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

try {
  let healthy = false;
  // A busy CI runner can take well over ten seconds to load the server for the first time.
  const startDeadline = Date.now() + 60_000;
  while (!healthy && Date.now() < startDeadline) {
    try { healthy = (await fetch(`${base}/health`)).ok; } catch { /* not listening yet */ }
    if (!healthy) await new Promise((r) => setTimeout(r, 200));
  }
  check('server answers /health', healthy);
  if (!healthy) throw new Error('server did not start');

  const forbidden = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { Origin: 'https://untrusted.example' } });
  check('untrusted origins are rejected before routes run', forbidden.status === 403);
  // An installed dashboard (NODE_ENV=production, as `gtd start` sets it) trusts its own origin only, not the dev ports.
  const devOrigin = await fetch(`${base}/api/tasks`, { headers: { Origin: 'http://localhost:5173' } });
  const ownOrigin = await fetch(`${base}/api/tasks`, { headers: { Origin: base } });
  check('a page on a development port cannot call an installed dashboard', devOrigin.status === 403 && ownOrigin.status === 200,
    `dev=${devOrigin.status} own=${ownOrigin.status}`);
  // Chrome's headers for a link to the dashboard clicked on another site (and for reloading that tab). Sent with
  // node:http, because fetch always replaces Sec-Fetch-Mode with "cors".
  const { request } = await import('node:http');
  const linked = (p) => new Promise((resolve, reject) => {
    const req = request(`${base}${p}`, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const linkedPage = await linked('/situation');
  check('a link from another site opens the dashboard', linkedPage.status === 200 && linkedPage.body.includes('<div id="root"'), linkedPage.status);
  const linkedApi = await linked('/api/tasks');
  check('a link from another site never reaches the API', linkedApi.status === 403, linkedApi.status);
  const page = await fetch(`${base}/`);
  const pageCsp = page.headers.get('content-security-policy') ?? '';
  check('the dashboard is served with a restrictive CSP',
    pageCsp.includes("script-src 'self'") && pageCsp.includes("frame-ancestors 'none'"), pageCsp);
  const setupResponse = await fetch(`${base}/api/setup`);
  check('API requests are rate limited, and the page itself is not',
    Boolean(setupResponse.headers.get('ratelimit-policy')) && page.headers.get('ratelimit-policy') === null);
  const setupStatus = await setupResponse.json();
  check('setup reports the open workspace, so the dashboard skips the setup screen',
    setupStatus.configured === true && setupStatus.ai_tools?.length === 3);
  const firstContext = await (await fetch(`${base}/api/first-context`)).json();
  check('a new workspace, with an empty memory, is offered the get-started interview',
    firstContext.status === 'not_started' && firstContext.suggested === true && firstContext.update === null, JSON.stringify(firstContext).slice(0, 200));
  check('the workspace analyze command knows how to build a first context',
    fs.readFileSync(path.join(ws, '.claude', 'commands', 'gtd-context-analyze.md'), 'utf8').includes('kind: first-context'));
  // A profile read error after creating the interview update must leave it linked for a retry.
  const onboardingProfile = path.join(ws, 'profile', 'executive-profile.md');
  const onboardingProfileBytes = fs.readFileSync(onboardingProfile);
  fs.unlinkSync(onboardingProfile);
  fs.mkdirSync(onboardingProfile);
  const interviewRequest = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answers: { notes: 'Fictional onboarding retry.' } }) };
  let failedInterview;
  try {
    failedInterview = await fetch(`${base}/api/first-context/submit`, interviewRequest);
  } finally {
    fs.rmdirSync(onboardingProfile);
    fs.writeFileSync(onboardingProfile, onboardingProfileBytes);
  }
  const interruptedInterview = await (await fetch(`${base}/api/first-context`)).json();
  check('a failed first-context submission keeps its update linked',
    failedInterview.status === 500 && interruptedInterview.status === 'in_progress' && Boolean(interruptedInterview.update?.id));
  const retriedInterviewResponse = await fetch(`${base}/api/first-context/submit`, interviewRequest);
  const retriedInterview = await retriedInterviewResponse.json();
  check('retrying the first-context submission reuses the update and saves one interview',
    retriedInterviewResponse.ok && retriedInterview.status === 'submitted' &&
    retriedInterview.update?.id === interruptedInterview.update?.id && retriedInterview.update?.materials.length === 1 && retriedInterview.interview_file === 'first-context-interview.md');
  // Restore the empty onboarding fixture before the demo and later cleanup checks.
  fs.rmSync(path.join(ws, 'context-updates', retriedInterview.update.id), { recursive: true });
  fs.unlinkSync(path.join(ws, '.situation-board', 'first-context.json'));
  const malformed = await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  check('malformed JSON returns a client error', malformed.status === 400);
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'private fixture');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(ws, 'outside-link.txt'));
  const escaped = await fetch(`${base}/api/workspace/files/outside-link.txt`);
  check('workspace downloads reject symlinks outside the workspace', escaped.status === 400);
  fs.unlinkSync(path.join(ws, 'outside-link.txt'));
  fs.writeFileSync(path.join(ws, 'preview.html'), '<script>fetch("/api/tasks")</script>');
  const htmlPreview = await fetch(`${base}/api/workspace/files/preview.html`);
  check('workspace HTML is sandboxed without script or same-origin privileges',
    htmlPreview.ok && htmlPreview.headers.get('content-security-policy')?.includes('sandbox;') &&
    !htmlPreview.headers.get('content-security-policy')?.includes('allow-scripts') &&
    !htmlPreview.headers.get('content-security-policy')?.includes('allow-same-origin'));

  // The compiled catalog is the same artifact shipped by npm and staged into the desktop app.
  const require = createRequire(import.meta.url);
  const { loadCatalog, translator } = require(path.join(root, 'dist/server/i18n/messages.js'));
  const japanese = translator(await loadCatalog('ja'), 'ja');
  check('packaged catalog formats a Japanese plural', japanese('validationErrors', { count: 2 }) === 'エラー2件');

  // Interface language belongs to the person, never the workspace.
  const languageUrl = `${base}/api/app/language`;
  const saveLanguage = (language) => fetch(languageUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language }) });
  check('interface language defaults to Automatic', (await (await fetch(languageUrl)).json()).language === 'auto');
  for (const language of ['ja', 'pt-BR', 'es-419', 'en', 'auto']) {
    check(`interface language saves ${language}`, (await saveLanguage(language)).ok && (await (await fetch(languageUrl)).json()).language === language);
  }
  for (const language of ['fr', 'constructor', null, {}, 'ja-JP']) {
    check('invalid interface language has no side effect', (await saveLanguage(language)).status === 400 && (await (await fetch(languageUrl)).json()).language === 'auto');
  }

  // Sidebar order: saved in the workspace next to the scaffolded UI preferences, which it keeps.
  const sidebarPrefs = { order: { work: ['board', 'situation', 'meetings', 'insights'] }, hidden: ['routines'] };
  const sidebarSaved = await fetch(`${base}/api/workspace/sidebar`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sidebarPrefs),
  });
  const uiPrefs = JSON.parse(fs.readFileSync(path.join(ws, '.situation-board', 'ui-preferences.json'), 'utf-8'));
  check('the sidebar order is saved in the workspace and read back',
    sidebarSaved.ok && JSON.stringify(await (await fetch(`${base}/api/workspace/sidebar`)).json()) === JSON.stringify(sidebarPrefs) &&
    JSON.stringify(uiPrefs.sidebar) === JSON.stringify(sidebarPrefs) && uiPrefs.default_view === 'situation');
  const sidebarBad = await fetch(`${base}/api/workspace/sidebar`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: ['../escape'] }),
  });
  check('an invalid sidebar order is refused', sidebarBad.status === 400);

  // Board columns: saved under `board` in the same file, keeping the sidebar; an invalid board is refused; reset removes it.
  const boardColumns = { columns: [
    { id: 'backlog', label: 'Backlog', status: 'backlog' },
    { id: 'col-smoke1', label: 'Waiting on others', status: 'in_progress' },
    { id: 'in_progress', label: 'In Progress', status: 'in_progress' },
    { id: 'needs_review', label: 'Needs Review', status: 'in_review' },
  ] };
  const putBoard = (body) => fetch(`${base}/api/workspace/board`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const boardDefault = await (await fetch(`${base}/api/workspace/board`)).json();
  const boardSaved = await putBoard(boardColumns);
  const prefsWithBoard = JSON.parse(fs.readFileSync(path.join(ws, '.situation-board', 'ui-preferences.json'), 'utf-8'));
  check('the board columns are saved in the workspace next to the sidebar and read back',
    boardDefault.columns?.length === 4 && boardSaved.ok &&
    JSON.stringify(await (await fetch(`${base}/api/workspace/board`)).json()) === JSON.stringify(boardColumns) &&
    JSON.stringify(prefsWithBoard.board) === JSON.stringify(boardColumns) && JSON.stringify(prefsWithBoard.sidebar) === JSON.stringify(sidebarPrefs));
  check('an invalid board is refused', (await putBoard({ columns: [{ id: '../x', label: 'X', status: 'archived' }] })).status === 400);

  // Workspace picture: a cropped PNG kept in the home config, never in the workspace folder.
  const putIcon = (image) => fetch(`${base}/api/workspace/icon`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image }),
  });
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const wsFilesBefore = fs.readdirSync(ws).sort().join(',');
  const iconSaved = await (await putIcon(tinyPng)).json();
  const iconConfig = await (await fetch(`${base}/api/workspace`)).json();
  check('the workspace config names the running app version', iconConfig.app_version === JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
    `app_version=${iconConfig.app_version}`);
  check('the workspace config lists the assistants it was set up for, Claude Code first',
    JSON.stringify(iconConfig.ai_tools) === '["claude-code","codex","copilot"]', `ai_tools=${JSON.stringify(iconConfig.ai_tools)}`);
  const iconImage = await fetch(`${base}/api/workspace/icon`);
  check('a workspace picture is saved and served as a PNG',
    Boolean(iconSaved.icon_version) && iconConfig.icon_version === iconSaved.icon_version &&
    iconImage.headers.get('content-type') === 'image/png' && iconImage.headers.get('x-content-type-options') === 'nosniff');
  check('the workspace picture is stored outside the workspace folder',
    fs.readdirSync(ws).sort().join(',') === wsFilesBefore && fs.readdirSync(path.join(home, '.gtd', 'workspace-icons')).length === 1);
  const svgIcon = await putIcon(`data:image/png;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`);
  check('a workspace picture that is not a PNG is refused', svgIcon.status === 400);
  await fetch(`${base}/api/workspace/icon`, { method: 'DELETE' });
  check('removing the workspace picture brings back the letter',
    (await (await fetch(`${base}/api/workspace`)).json()).icon_version === null && (await fetch(`${base}/api/workspace/icon`)).status === 404);

  const ui = await fetch(`${base}/board`);
  check('UI is served for app routes', ui.ok && (await ui.text()).includes('<div id="root">'));

  const missing = await fetch(`${base}/api/does-not-exist`);
  check('unknown API paths return a JSON 404', missing.status === 404);

  execFileSync(process.execPath, [path.join(root, 'scripts/seed-demo.mjs'), base], { env, stdio: 'pipe' });

  const tasks = await (await fetch(`${base}/api/tasks`)).json();
  check('tasks are listed', tasks.length === 14, `count=${tasks.length}`);

  const people = await (await fetch(`${base}/api/stakeholders`)).json();
  check('stakeholders are listed', people.length === 6, `count=${people.length}`);
  const usedFirstContext = await (await fetch(`${base}/api/first-context`)).json();
  check('a workspace already in use is not offered the get-started interview', usedFirstContext.suggested === false && usedFirstContext.memory_empty === false);

  const search = await (await fetch(`${base}/api/search?q=carrier`)).json();
  check('search finds seeded content', (search.results ?? []).length > 0);
  // "Consolidates" is only in the text of a seeded context note, not in its title or tags.
  const noteText = await (await fetch(`${base}/api/search?q=consolidates&types=context`)).json();
  check('search finds words in a context note\'s text',
    (noteText.results ?? []).some((r) => r.id === 'CTX-moved-support-tooling-to-one-platform'),
    JSON.stringify(noteText.results?.map((r) => r.id)));

  const insights = await (await fetch(`${base}/api/insights`)).json();
  check('insights count work waiting on review', insights.summary?.awaiting_review === 1);

  const calendar = await (await fetch(`${base}/api/insights/calendar?days=90`)).json();
  const busiest = (calendar.days ?? []).reduce((best, d) => (d.activity > (best?.activity ?? 0) ? d : best), null);
  check('activity calendar covers the same 90 days as the filter',
    calendar.days?.length === 90 && calendar.days?.at(-1)?.date === calendar.today && busiest !== null,
    `days=${calendar.days?.length} busiest=${busiest?.date}`);
  const history = await (await fetch(`${base}/api/insights/calendar?days=all`)).json();
  check('all-time calendar runs from the first activity to today',
    history.days?.[0]?.activity > 0 && history.days?.at(-1)?.date === history.today, `from=${history.from}`);
  const calendarDay = busiest ? await (await fetch(`${base}/api/insights/calendar/day/${busiest.date}`)).json() : {};
  check('calendar day lists the tasks behind the busiest day', (calendarDay.tasks ?? []).length > 0);
  const badCalendar = await fetch(`${base}/api/insights/calendar?days=14`);
  check('activity calendar rejects a window the filter does not offer', badCalendar.status === 400);

  // Live updates: an agent editing a task file on disk must reach the dashboard over SSE.
  const sse = await fetch(`${base}/api/events`);
  const reader = sse.body.getReader();
  let streamed = '';
  const sawChange = (async () => {
    const until = Date.now() + 8000;
    while (Date.now() < until && !streamed.includes('event: file_change')) {
      // Keep one read pending: polling with abandoned reads can consume and lose the change event.
      let timer;
      try {
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise((r) => { timer = setTimeout(() => r({ done: true }), Math.max(0, until - Date.now())); }),
        ]);
        if (done) break;
        if (value) streamed += new TextDecoder().decode(value);
      } finally {
        clearTimeout(timer);
      }
    }
    return streamed.includes('event: file_change');
  })();
  await new Promise((r) => setTimeout(r, 1000)); // let the watcher settle
  const edited = path.join(ws, 'tasks', 'active', tasks[0].id, 'task.md');
  fs.appendFileSync(edited, '\nEdited outside the app.\n');
  check('editing a task file on disk pushes a live update', await sawChange);
  await reader.cancel();

  const situation = await (await fetch(`${base}/api/situation`)).json();
  const editedRow = situation.recent_activity?.find((a) => a.path === `tasks/active/${tasks[0].id}/task.md`);
  check('recent activity names the changed task, not just task.md', editedRow?.title === tasks[0].title,
    JSON.stringify(editedRow ?? null));

  const task = tasks.find((t) => t.status === 'ready');
  const runView = await (await fetch(`${base}/api/tasks/${task.id}/run`)).json();
  check('the standalone server does not advertise desktop PDF drafts', runView.draftOnly === false);
  const draftUrl = `${base}/api/tasks/${task.id}/draft`;
  const draftPreview = await fetch(draftUrl);
  const unsolicited = await fetch(draftUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'publish' }),
  });
  check('draft reads are private and a missing draft cannot be published',
    draftPreview.headers.get('cache-control') === 'no-store' && await draftPreview.json() === null && unsolicited.status === 409);
  const moved = await (await fetch(`${base}/api/tasks/${task.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }),
  })).json();
  check('moving a task to done stamps done_date', Boolean(moved.done_date));

  // A task dropped in a column that shares its status remembers the column; a bad column id is refused.
  const dropped = await (await fetch(`${base}/api/tasks/${task.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'in_progress', board_column: 'col-smoke1' }),
  })).json();
  const badDrop = await fetch(`${base}/api/tasks/${task.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done', board_column: '../x' }),
  });
  const droppedValidation = await (await fetch(`${base}/api/workspace/validate`)).json();
  check('a task remembers the board column it was dropped in, and stays valid',
    dropped.board_column === 'col-smoke1' && /board_column: col-smoke1/.test(fs.readFileSync(path.join(ws, 'tasks', 'active', task.id, 'task.md'), 'utf8')) &&
    badDrop.status === 400 && !droppedValidation.some((r) => r.level === 'error' && JSON.stringify(r).includes('board_column')),
    JSON.stringify(droppedValidation.filter((r) => r.level === 'error')).slice(0, 300));
  // "Run in Claude Code" on a task: a request the assistant would start with is refused before anything opens unless
  // it is a known kind with an ID of the shape it takes (no free text reaches a command line).
  const openWith = (request) => fetch(`${base}/api/workspace/open-assistant`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: 'claude-code', request }) });
  const refusedStarts = await Promise.all([
    openWith({ request: 'task', id: `${task.id}; touch injected` }),
    openWith({ request: 'task', id: 'CU-2026-0001' }),
    openWith({ request: 'deploy', id: task.id }),
    openWith('task'),
  ]);
  const unknownTask = await openWith({ request: 'task', id: 'TASK-1999-9999' });
  check('opening an assistant with a request refuses anything but a known kind and the ID of an active task or update',
    refusedStarts.every((r) => r.status === 400) && unknownTask.status === 404 && !fs.existsSync(path.join(ws, 'injected')),
    [...refusedStarts, unknownTask].map((r) => r.status).join(','));
  const boardReset = await fetch(`${base}/api/workspace/board`, { method: 'DELETE' });
  check('resetting the board removes the saved columns',
    boardReset.ok && !('board' in JSON.parse(fs.readFileSync(path.join(ws, '.situation-board', 'ui-preferences.json'), 'utf-8'))));

  // A task reopened by editing task.md keeps a stale done_date on disk; the app
  // must not carry it over when the task is completed again.
  const reopened = tasks.find((t) => t.status === 'backlog' && t.id !== task.id);
  const reopenedFile = path.join(ws, 'tasks', 'active', reopened.id, 'task.md');
  const stale = '2020-01-01T00:00:00.000Z';
  fs.writeFileSync(reopenedFile, fs.readFileSync(reopenedFile, 'utf8').replace(/^status: .*$/m, (m) => `${m}\ndone_date: '${stale}'`));
  const recompleted = await (await fetch(`${base}/api/tasks/${reopened.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done' }),
  })).json();
  check('completing a task again replaces a stale done_date', Boolean(recompleted.done_date) && recompleted.done_date !== stale,
    `done_date=${recompleted.done_date}`);

  // Front-matter days: an unquoted review_date written by hand stays a day after a save through the API.
  {
    const dated = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Fictional review reminder' }) })).json();
    const datedFile = path.join(ws, 'tasks', 'active', dated.id, 'task.md');
    fs.writeFileSync(datedFile, fs.readFileSync(datedFile, 'utf8').replace(/^title: /m, 'review_date: 2026-11-20\ntitle: '));
    const savedDated = await (await fetch(`${base}/api/tasks/${dated.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priority: 'high' }),
    })).json();
    const datedLine = fs.readFileSync(datedFile, 'utf8').match(/^review_date: .*$/m)?.[0];
    check('an unquoted review_date stays a day after a save', savedDated.review_date === '2026-11-20' && datedLine === "review_date: '2026-11-20'",
      `review_date=${savedDated.review_date} line=${datedLine}`);
  }

  // Sharing labels on context notes (#107): only known labels, kept by an edit that does not mention them, removed by ''.
  {
    const post = (body) => fetch(`${base}/api/context`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const put = (id, body) => fetch(`${base}/api/context/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const bad = await post({ title: 'Smoke label bad', category: 'Company', sensitivity: 'public' });
    const created = await (await post({ title: 'Smoke label', category: 'Company', sensitivity: 'shareable' })).json();
    const kept = await (await put(created.id, { body: 'Edited.\n' })).json();
    const cleared = await (await put(created.id, { sensitivity: '' })).json();
    check('a context note keeps only a known sharing label, keeps it on edit and removes it on empty',
      bad.status === 400 && created.sensitivity === 'shareable' && kept.sensitivity === 'shareable' && cleared.sensitivity === undefined,
      JSON.stringify({ bad: bad.status, created: created.sensitivity, kept: kept.sensitivity, cleared: cleared.sensitivity }));
    await fetch(`${base}/api/context/${created.id}`, { method: 'DELETE' });
    const competing = await Promise.all(['Company', 'Risks'].map((category) => post({ title: 'Smoke concurrent note', category, body: 'Fictional note.' })));
    check('concurrent context creation reserves one id across categories', JSON.stringify(competing.map((r) => r.status).sort()) === '[201,409]');
    await fetch(`${base}/api/context/CTX-smoke-concurrent-note`, { method: 'DELETE' });
    const unknown = await post({ title: 'Smoke unknown category', category: 'Finance', body: 'Fictional note.' });
    check('a context note in an unknown category is refused, not saved where it cannot be read',
      unknown.status === 400 && (await fetch(`${base}/api/context/CTX-smoke-unknown-category`)).status === 404, `status=${unknown.status}`);
  }

  // The workspace's own context categories: added, used by a note, renamed, and removed only once empty.
  {
    const json = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const added = await json('POST', '/api/context/categories', { label: 'Smoke vendors', description: 'Fictional suppliers.' });
    const category = await added.json();
    const listed = await (await fetch(`${base}/api/context/categories`)).json();
    check('a context category can be added; it is listed after the built-in ones and gets its folder',
      added.status === 201 && category.id === 'smoke-vendors' && listed.length === 9 && listed[8]?.id === 'smoke-vendors' && listed[0]?.builtin === true
        && fs.existsSync(path.join(ws, 'context', 'smoke-vendors')) && fs.existsSync(path.join(ws, 'context', 'categories.md')),
      JSON.stringify({ status: added.status, category, count: listed.length }));
    const clash = await json('POST', '/api/context/categories', { label: 'risks' });
    const traversal = await json('DELETE', '/api/context/categories/..%2Ftasks');
    check('a category named like another, or a category id that is not a folder name, is refused',
      clash.status === 409 && traversal.status === 400 && fs.existsSync(path.join(ws, 'tasks')), `clash=${clash.status} traversal=${traversal.status}`);
    const note = await (await json('POST', '/api/context', { title: 'Smoke carrier terms', category: 'smoke-vendors', body: 'Fictional terms.\n' })).json();
    const inCategory = await (await fetch(`${base}/api/context?category=smoke-vendors`)).json();
    const renamed = await (await json('PUT', '/api/context/categories/smoke-vendors', { label: 'Smoke suppliers' })).json();
    const busy = await json('DELETE', '/api/context/categories/smoke-vendors');
    check('a note in a custom category is saved and listed there; renaming keeps it; a category with notes is not removed',
      note.category === 'smoke-vendors' && inCategory.map((n) => n.id).join() === note.id && renamed.id === 'smoke-vendors' && renamed.label === 'Smoke suppliers'
        && busy.status === 409 && (await fetch(`${base}/api/context/${note.id}`)).status === 200,
      JSON.stringify({ note: note.category, listed: inCategory.length, renamed, busy: busy.status }));
    await json('DELETE', `/api/context/${note.id}`);
    const removed = await json('DELETE', '/api/context/categories/smoke-vendors');
    check('an empty custom category is removed with its folder',
      removed.status === 204 && !fs.existsSync(path.join(ws, 'context', 'smoke-vendors'))
        && (await (await fetch(`${base}/api/context/categories`)).json()).length === 8, `status=${removed.status}`);
    // A categories.md that cannot be read completely is never rewritten: the change is refused and the file kept.
    const registry = path.join(ws, 'context', 'categories.md');
    const kept = fs.readFileSync(registry);
    fs.writeFileSync(registry, '---\ncategories: [unclosed\n---\nHand-written notes.\n');
    const broken = fs.readFileSync(registry);
    const refused = await json('POST', '/api/context/categories', { label: 'Smoke budgets' });
    const refusal = await refused.json();
    check('a change to an unreadable categories.md answers 409 with its code and leaves the file as it is',
      refused.status === 409 && refusal.details?.code === 'category_registry_unreadable' && fs.readFileSync(registry).equals(broken)
        && !fs.existsSync(path.join(ws, 'context', 'smoke-budgets')),
      JSON.stringify({ status: refused.status, refusal }));
    fs.writeFileSync(registry, kept);
  }

  // Share context notes as one Markdown file (#107): only shareable notes, the download is the preview, a change refuses it.
  {
    const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const open = await (await post('/api/context', { title: 'Smoke share open', category: 'Company', sensitivity: 'shareable', body: 'Public text. <!-- hidden -->\n' })).json();
    const closed = await (await post('/api/context', { title: 'Smoke share closed', category: 'Company', body: 'Internal text.\n' })).json();
    const preview = await (await post('/api/context/share/preview', { notes: [open.id] })).json();
    const refused = await (await post('/api/context/share/preview', { notes: [open.id, closed.id] })).json();
    const download = await post('/api/context/share/download', { notes: [open.id], token: preview.token });
    const text = await download.text();
    await fetch(`${base}/api/context/${open.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Changed.\n' }) });
    const stale = await post('/api/context/share/download', { notes: [open.id], token: preview.token });
    check('sharing notes: shareable only, the download is exactly the preview, a change after it is refused',
      preview.text?.includes('Public text.') && !preview.text.includes('hidden') && refused.token === null
        && download.status === 200 && text === preview.text && stale.status === 409,
      JSON.stringify({ preview: preview.text, refused: refused.rows, download: download.status, stale: stale.status }).slice(0, 300));
    for (const n of [open, closed]) await fetch(`${base}/api/context/${n.id}`, { method: 'DELETE' });
  }

  // Names and terms check (#85): a Markdown deliverable is checked, an Office file is not, and task.md is not touched.
  {
    const created = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Smoke name check', status: 'backlog', priority: 'low' }) })).json();
    const dir = path.join(ws, 'tasks', 'active', created.id, 'deliverables');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'DEL-01_smoke.md'), 'The ZQX figures are in.\n');
    fs.writeFileSync(path.join(dir, 'DEL-02_smoke.pptx'), 'x');
    const deliverables = [
      { id: 'DEL-01', status: 'complete', file_path: `tasks/active/${created.id}/deliverables/DEL-01_smoke.md` },
      { id: 'DEL-02', status: 'complete', file_path: `tasks/active/${created.id}/deliverables/DEL-02_smoke.pptx` },
    ];
    const saved = await (await fetch(`${base}/api/tasks/${created.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliverables, expected_updated_at: created.updated_at }) })).json();
    const taskFile = path.join(ws, 'tasks', 'active', created.id, 'task.md');
    const before = fs.readFileSync(taskFile, 'utf-8');
    const res = await fetch(`${base}/api/tasks/${created.id}/deliverables/DEL-01/name-check`, { method: 'POST' });
    const runBody = await res.json();
    const office = await fetch(`${base}/api/tasks/${created.id}/deliverables/DEL-02/name-check`, { method: 'POST' });
    const dismissRes = await fetch(`${base}/api/tasks/${created.id}/deliverables/DEL-01/name-check/dismissed`, { method: 'PUT',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'abbreviation:ZQX', dismissed: true }) });
    const again = await (await fetch(`${base}/api/tasks/${created.id}/deliverables/DEL-01/name-check`, { method: 'POST' })).json();
    check('a dismissed finding stays dismissed on the next check',
      dismissRes.status === 200 && again.findings?.find((f) => f.key === 'abbreviation:ZQX')?.dismissed === true, JSON.stringify(again).slice(0, 300));
    check('the names and terms check lists an unknown abbreviation, skips Office files and leaves task.md alone',
      Boolean(saved.id) && res.status === 200 && runBody.findings?.some((f) => f.key === 'abbreviation:ZQX') && office.status === 400
        && fs.readFileSync(taskFile, 'utf-8') === before,
      JSON.stringify({ status: res.status, office: office.status, findings: runBody.findings?.map((f) => f.key) }));
  }

  // Team review (#578): a finished deck is converted into its own folder; another workspace and an unfinished deck are
  // refused; task.md and the deck are never changed.
  {
    const { buildZip } = require(path.join(root, 'dist/server/utils/zip.js'));
    const NSX = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const rel = (items) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) =>
      `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join('')}</Relationships>`;
    const tree = (inner) => `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${inner}</p:spTree></p:cSld>`;
    const parts = {
      'ppt/presentation.xml': `<p:presentation ${NSX}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': rel([['rId2', 'slide', 'slides/slide1.xml']]),
      'ppt/slides/slide1.xml': `<p:sld ${NSX}>${tree('<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6350000" cy="635000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Smoke deck</a:t></a:r></a:p></p:txBody></p:sp>')}</p:sld>`,
      'ppt/slides/_rels/slide1.xml.rels': rel([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]),
      'ppt/slideLayouts/slideLayout1.xml': `<p:sldLayout ${NSX}>${tree('')}</p:sldLayout>`,
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rel([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
      'ppt/slideMasters/slideMaster1.xml': `<p:sldMaster ${NSX}>${tree('')}<p:clrMap bg1="lt1" tx1="dk1"/></p:sldMaster>`,
      'ppt/slideMasters/_rels/slideMaster1.xml.rels': rel([['rId1', 'theme', '../theme/theme1.xml']]),
      'ppt/theme/theme1.xml': `<a:theme ${NSX}><a:themeElements><a:clrScheme name="c"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1></a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
    };
    const pptx = buildZip(Object.entries(parts).map(([name, text]) => ({ name, data: Buffer.from(text), modified: new Date() })));
    const created = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Smoke team review', status: 'backlog', priority: 'low' }) })).json();
    const dir = path.join(ws, 'tasks', 'active', created.id, 'deliverables');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'smoke-deck-en_261217.pptx'), pptx);
    await fetch(`${base}/api/tasks/${created.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliverables: [
        { id: 'DEL-01', status: 'complete', file_path: `tasks/active/${created.id}/deliverables/smoke-deck-en_261217.pptx` },
        { id: 'DEL-02', status: 'pending' },
      ], expected_updated_at: created.updated_at }) });
    const taskFile = path.join(ws, 'tasks', 'active', created.id, 'task.md');
    const before = fs.readFileSync(taskFile, 'utf-8');
    const url = (del) => `${base}/api/tasks/${created.id}/deliverables/${del}/team-review`;
    const state = await (await fetch(url('DEL-01'))).json();
    const other = await fetch(url('DEL-01'), { method: 'POST', headers: { 'X-GTD-Workspace': encodeURIComponent(path.join(ws, 'elsewhere')) } });
    const pending = await fetch(url('DEL-02'), { method: 'POST' });
    const opened = await fetch(url('DEL-01'), { method: 'POST', headers: { 'X-GTD-Workspace': encodeURIComponent(ws) } });
    const body = await opened.json();
    const slide = body.review ? path.join(ws, body.review.folder, 'conv', 'project', 'slides', 's01.html') : '';
    check('team review: a finished deck is converted into its own folder, other workspaces and unfinished decks are refused, task.md and the deck are unchanged',
      state.review === null && !state.unavailable && other.status === 409 && pending.status === 409 && opened.status === 200
        && body.review?.status === 'converted' && fs.existsSync(slide) && fs.readFileSync(slide, 'utf-8').includes('Smoke deck')
        && fs.readFileSync(taskFile, 'utf-8') === before && fs.readFileSync(path.join(dir, 'smoke-deck-en_261217.pptx')).equals(pptx),
      JSON.stringify({ state, other: other.status, pending: pending.status, opened: opened.status, body }).slice(0, 400));

    // The launch gate (#578, PR 3): only refusals are tried here, so no terminal ever opens.
    const launch = (request, tool) => fetch(`${base}/api/workspace/open-assistant`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(tool ? { tool } : {}), request }) });
    const notReady = await launch({ request: 'review-pull', id: `${created.id} DEL-01` });
    const notReadyBody = await notReady.json();
    const unfinished = await launch({ request: 'review-open', id: `${created.id} DEL-02` });
    const unfinishedBody = await unfinished.json();
    const otherTool = await launch({ request: 'review-open', id: `${created.id} DEL-01` }, 'codex');
    const badId = await launch({ request: 'review-open', id: `${created.id} DEL-01; rm -rf x` });
    const board = await (await fetch(`${base}/api/tasks/team-reviews`)).json();
    const config = await (await fetch(`${base}/api/workspace`)).json();
    check('team review launches are refused in plain words when not ready, unfinished, for another assistant or a bad ID; the board lists the review',
      notReady.status === 409 && notReadyBody.message === 'This deck has no team review to bring feedback back from yet.'
        && unfinished.status === 409 && unfinishedBody.message === 'The deck is not finished yet.'
        && otherTool.status === 409 && badId.status === 400 && config.team_review === true
        && board.some((r) => r.task === created.id && r.deliverable === 'DEL-01' && r.status === 'converted'),
      JSON.stringify({ notReady: notReady.status, unfinished: unfinishedBody, otherTool: otherTool.status, badId: badId.status, board, team_review: config.team_review }).slice(0, 400));
  }

  // Creating a task through the API keeps the optional schema fields it is given (they used to be dropped).
  const contextRef = (await (await fetch(`${base}/api/context`)).json())[0]?.id;
  const fields = {
    title: 'Smoke task with optional fields', body: 'Fictional zephyrbrief objective.', slug: 'smoke-optional-fields', task_type: 'analysis',
    contexts: [{ ref: contextRef, relevance: 'required' }], confidentiality: 'confidential',
    review_date: '2026-12-01', estimated_hours: 0,
  };
  const createdTask = await (await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
  })).json();
  const readBack = await (await fetch(`${base}/api/tasks/${createdTask.id}`)).json();
  const kept = (t) => t.slug === fields.slug && t.task_type === 'analysis' && t.contexts?.[0]?.ref === contextRef
    && t.confidentiality === 'confidential' && t.review_date === '2026-12-01' && t.estimated_hours === 0;
  check('creating a task keeps its optional fields (type, contexts, confidentiality, ...)',
    Boolean(contextRef) && kept(createdTask) && kept(readBack), JSON.stringify({ ...readBack, body: undefined }).slice(0, 300));

  const objectiveSearch = await (await fetch(`${base}/api/search?q=zephyrbrief`)).json();
  const objectiveFilter = await (await fetch(`${base}/api/tasks?search=zephyrbrief`)).json();
  check('Markdown task objectives remain searchable',
    objectiveSearch.results.some((task) => task.id === createdTask.id)
    && objectiveFilter.some((task) => task.id === createdTask.id));

  // Share pack (#81): only files attached to a task go in, never task.md; the download holds exactly what was previewed.
  const packSend = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const packItems = [{ task: createdTask.id, kind: 'attachment', ref: 'task.md' }];
  const packPreview = await (await packSend('/api/share-pack/preview', { items: packItems })).json();
  const packDownload = await packSend('/api/share-pack/download', { items: packItems, readme: '', token: packPreview.token });
  check('a share pack never takes task.md, and nothing is downloaded that the preview did not clear',
    packPreview.ready === false && Boolean(packPreview.rows?.[0]?.problem) && packDownload.status === 409,
    `ready=${packPreview.ready} problem=${packPreview.rows?.[0]?.problem} download=${packDownload.status}`);

  const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  {
    const url = `/api/tasks/${createdTask.id}`;
    const before = fs.readFileSync(readBack.path);
    const invalid = await send('PUT', url, { expected_updated_at: 42, title: 'Not saved' });
    const empty = await fetch(base + url, { method: 'PUT' });
    const badCreate = await send('POST', '/api/tasks', []);
    check('invalid task bodies and version tokens leave the task unchanged',
      [invalid, empty, badCreate].every((r) => r.status === 400) && before.equals(fs.readFileSync(readBack.path)), [invalid, empty, badCreate].map((r) => r.status).join(','));
    const linked = await (await send('PUT', url, { stakeholders: [{ ref: 'STK-0001', role: 'reviewer' }] })).json();
    const cleared = await (await send('PUT', url, { ...linked, stakeholders: [] })).json();
    const saved = await (await fetch(base + url)).json();
    check('removing the last stakeholder clears the task references on disk',
      linked.stakeholder_refs?.[0] === 'STK-0001' && cleared.stakeholder_refs?.length === 0 && saved.stakeholder_refs?.length === 0);
  }

  // Request changes (#79): dated feedback on a task in review, back to rework in one step; sent twice, recorded once.
  const reviewTask = await (await send('PUT', `/api/tasks/${createdTask.id}`, { ...readBack, status: 'in_review' })).json();
  const changeBody = { feedback: 'Fictional: shorten the summary.', seen_updated_at: reviewTask.updated_at, request_id: 'smoke-request-0001' };
  const requested = await send('POST', `/api/tasks/${createdTask.id}/request-changes`, changeBody);
  const requestedAgain = await send('POST', `/api/tasks/${createdTask.id}/request-changes`, changeBody);
  const afterRequest = await (await fetch(`${base}/api/tasks/${createdTask.id}`)).json();
  check('Request changes records the feedback once and moves the task back to rework',
    requested.status === 201 && requestedAgain.status === 200 && afterRequest.status === 'in_progress'
    && afterRequest.change_requests?.length === 1 && afterRequest.change_requests[0].status === 'open',
    `first=${requested.status} again=${requestedAgain.status} status=${afterRequest.status} n=${afterRequest.change_requests?.length}`);

  // Damaged feedback is kept for repair rather than replaced by the next request.
  const damagedReview = await (await send('POST', '/api/tasks', { title: 'Fictional damaged feedback', status: 'in_review' })).json();
  const damagedFile = path.join(ws, 'tasks', 'active', damagedReview.id, 'task.md');
  const damagedText = fs.readFileSync(damagedFile, 'utf8').replace(/^---\r?\n/, '---\nchange_requests: { feedback: Fictional earlier feedback }\n');
  fs.writeFileSync(damagedFile, damagedText);
  const damagedRequest = await send('POST', `/api/tasks/${damagedReview.id}/request-changes`, {
    feedback: 'Fictional next feedback', seen_updated_at: damagedReview.updated_at, request_id: 'smoke-damaged-feedback',
  });
  check('Request changes refuses damaged feedback without losing it', damagedRequest.status === 409 && fs.readFileSync(damagedFile, 'utf8') === damagedText);
  await send('DELETE', `/api/tasks/${damagedReview.id}`);

  // Waiting for (#82): set with its own action, kept through a save, resolved without changing the status.
  const waitingSet = await send('PUT', `/api/tasks/${createdTask.id}/waiting`, { waiting: { for: 'Fictional pricing sheet', party: { name: 'A supplier' }, follow_up: '2020-01-01', since: '2020-01-01' }, seen_updated_at: afterRequest.updated_at });
  const waitingTask = await waitingSet.json();
  const staleWaiting = await send('PUT', `/api/tasks/${createdTask.id}/waiting`, { waiting: { for: 'Fictional stale replacement' }, seen_updated_at: afterRequest.updated_at });
  check('waiting rejects a stale version without replacing its record', staleWaiting.status === 409
    && (await (await fetch(`${base}/api/tasks/${createdTask.id}`)).json()).waiting?.for === 'Fictional pricing sheet');
  const situationNow = await (await fetch(`${base}/api/situation`)).json();
  const waitingResolved = await send('POST', `/api/tasks/${createdTask.id}/waiting/resolve`, { seen_updated_at: waitingTask.updated_at });
  const afterResolve = await waitingResolved.json();
  check('a task records what it waits for, shows a due follow-up on Situation, and resolving keeps the status',
    waitingSet.status === 200 && waitingTask.waiting?.for === 'Fictional pricing sheet' && waitingTask.status === 'in_progress'
    && situationNow.attention_queue?.some((a) => a.id === createdTask.id && a.reason === 'follow_up')
    && waitingResolved.status === 200 && !afterResolve.waiting && afterResolve.status === 'in_progress',
    `set=${waitingSet.status} resolved=${waitingResolved.status} follow=${JSON.stringify(situationNow.attention_queue?.map((a) => a.reason))}`);

  // "Prepare meeting" relies on the shipped meeting brief template and meeting-prep agent, and a task that keeps them.
  {
    const brief = (await (await fetch(`${base}/api/outputs/templates`)).json()).find((t) => t.slug === 'meeting-brief');
    const prepAgent = (await (await fetch(`${base}/api/agents`)).json()).some((a) => a.name === 'meeting-prep');
    const prep = await (await fetch(`${base}/api/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Prepare: meeting with Priya Natarajan', preferred_agent: 'meeting-prep',
        deliverables: [{ id: 'DEL-01', format: brief?.format, template_ref: brief?.id, status: 'pending' }] }),
    })).json();
    const back = await (await fetch(`${base}/api/tasks/${prep.id}`)).json();
    check('a meeting prep task keeps the meeting brief template and the meeting-prep agent',
      brief?.format === 'md' && prepAgent && back.preferred_agent === 'meeting-prep' && back.deliverables?.[0]?.template_ref === 'OUT-meeting-brief',
      JSON.stringify({ brief: brief?.id, prepAgent, agent: back.preferred_agent, deliverables: back.deliverables }));
  }

  // Scheduled and manual creates can arrive together; neither may overwrite the other.
  {
    const titles = Array.from({ length: 8 }, (_, i) => `Concurrent smoke task ${i}`);
    const created = await Promise.all(titles.map(async (title) => {
      const res = await fetch(`${base}/api/tasks`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
      });
      return { ok: res.status === 201, task: await res.json() };
    }));
    const saved = await (await fetch(`${base}/api/tasks`)).json();
    check('concurrent task creates keep distinct IDs and all task bodies',
      created.every((r) => r.ok) && new Set(created.map((r) => r.task.id)).size === titles.length
      && titles.every((title) => saved.some((task) => task.title === title)));
    const before = fs.readdirSync(path.join(ws, 'tasks', 'active'));
    const invalid = await fetch(`${base}/api/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Invalid routine marker', routine_ref: '../bad' }),
    });
    check('invalid routine markers return 400 without creating task folders', invalid.status === 400
      && JSON.stringify(fs.readdirSync(path.join(ws, 'tasks', 'active'))) === JSON.stringify(before));
  }

  // The New Task modal uploads the files picked before saving right after the task is created.
  {
    const form = new FormData();
    form.append('file', new Blob(['fictional brief']), 'brief.txt');
    const up = await fetch(`${base}/api/tasks/${createdTask.id}/files`, { method: 'POST', body: form });
    const listed = await (await fetch(`${base}/api/tasks/${createdTask.id}/files`)).json();
    check('a new task accepts files right after it is created',
      up.status === 201 && Array.isArray(listed) && listed.some((f) => f.name === 'brief.txt'), `${up.status} ${JSON.stringify(listed).slice(0, 200)}`);
  }

  // "Answer in an attached file": picked in the New Task modal before the upload renames it, the deliverable still
  // names the saved file, with the file's type as its format and no output template.
  {
    const res = await fetch(`${base}/api/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Fill the fictional form', deliverables: [{ id: 'DEL-01', fill_file: ' Fictional form (v1).docx', status: 'pending' }] }),
    });
    const task = await res.json();
    const form = new FormData();
    form.append('file', new Blob(['fictional form']), ' Fictional form (v1).docx');
    const saved = await (await fetch(`${base}/api/tasks/${task.id}/files`, { method: 'POST', body: form })).json();
    const deliverable = (await (await fetch(`${base}/api/tasks/${task.id}`)).json()).deliverables?.[0];
    const unpicked = await fetch(`${base}/api/tasks/${task.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deliverables: [{ id: 'DEL-01', fill_file: '', status: 'pending' }] }),
    });
    check('a deliverable answered in an attached file names the uploaded file, in its format',
      res.status === 201 && deliverable?.fill_file === saved.name && deliverable?.format === 'docx' && !('template_ref' in deliverable)
        && unpicked.status === 400,
      JSON.stringify({ status: res.status, saved: saved.name, deliverable, unpicked: unpicked.status }));
    const taskDir = path.join(ws, 'tasks', 'active', task.id);
    const linkedDir = path.join(tmp, 'linked-task-attachments');
    fs.mkdirSync(linkedDir);
    fs.writeFileSync(path.join(linkedDir, 'form.txt'), 'original');
    fs.renameSync(taskDir, `${taskDir}.held`);
    fs.symlinkSync(linkedDir, taskDir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const listing = await fetch(`${base}/api/tasks/${task.id}/files`);
      const upload = new FormData();
      upload.append('file', new Blob(['changed']), 'form.txt');
      const writing = await fetch(`${base}/api/tasks/${task.id}/files`, { method: 'POST', body: upload });
      const deleting = await fetch(`${base}/api/tasks/${task.id}/files/form.txt`, { method: 'DELETE' });
      check('task attachment operations refuse linked folders without changing their targets',
        listing.status === 400 && writing.status === 400 && deleting.status === 400
          && fs.readFileSync(path.join(linkedDir, 'form.txt'), 'utf8') === 'original');
    } finally {
      fs.unlinkSync(taskDir);
      fs.renameSync(`${taskDir}.held`, taskDir);
    }
    await fetch(`${base}/api/tasks/${task.id}`, { method: 'DELETE' });
  }

  // An Office file agents cannot read is reported on upload, in the list, by validation and in the execution package,
  // also when an agent wrote it straight into the task folder. (Encrypted packages are covered by the server tests.)
  {
    const form = new FormData();
    form.append('file', new Blob(['not an office file']), 'broken.docx');
    const saved = await (await fetch(`${base}/api/tasks/${createdTask.id}/files`, { method: 'POST', body: form })).json();
    fs.writeFileSync(path.join(ws, 'tasks', 'active', createdTask.id, 'deliverables', 'agent.xlsx'), '');
    const listed = await (await fetch(`${base}/api/tasks/${createdTask.id}/files`)).json();
    const issues = await (await fetch(`${base}/api/workspace/validate`)).json();
    const unreadable = (await (await fetch(`${base}/api/tasks/${createdTask.id}/execution-package/preview`)).json()).unreadable_files ?? [];
    const names = unreadable.map((f) => path.basename(f.path)).sort().join(',');
    check('an unreadable Office file is flagged on upload, in the file list, by validation and in the execution package',
      saved.officeCheck === 'unsupported_container' && listed.find((f) => f.name === 'broken.docx')?.officeCheck === 'unsupported_container'
        && listed.find((f) => f.name === 'brief.txt')?.officeCheck === undefined
        && issues.some((i) => i.rule === 'unreadable_office_file' && i.level === 'warning' && i.path.endsWith('agent.xlsx'))
        && names === 'agent.xlsx,broken.docx',
      JSON.stringify({ saved, names, issues: issues.filter((i) => i.rule === 'unreadable_office_file') }).slice(0, 400));
    fs.rmSync(path.join(ws, 'tasks', 'active', createdTask.id, 'broken.docx'));
    fs.rmSync(path.join(ws, 'tasks', 'active', createdTask.id, 'deliverables', 'agent.xlsx'));
  }

  // Routines: a schedule that puts a task on the backlog, from the dashboard and from the CLI.
  {
    const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    check('gtd init creates the routines folder and schema',
      fs.existsSync(path.join(ws, 'routines')) && fs.existsSync(path.join(ws, '.schemas', 'routine.schema.json')));
    const schedule = { frequency: 'weekly', interval: 2, weekdays: ['mon'], time: '08:00', starts_on: '2026-10-26' };
    const preview = await (await post('/api/routines/preview', { schedule, due_offset_days: 2 })).json();
    check('a routine schedule previews as a sentence with the next runs',
      preview.summary === 'Every 2 weeks on Monday at 08:00' && preview.next_runs?.length === 5, JSON.stringify(preview).slice(0, 200));
    const routineRes = await post('/api/routines', {
      schedule, task: { title: 'Prepare steering sync ({{due_date}})', priority: 'high', due_offset_days: 2, body: 'Fictional prep.' },
    });
    const routine = await routineRes.json();
    check('a routine is created with a summary and a next run', routineRes.status === 201 && routine.id === 'RT-0001' && Boolean(routine.next_run_at),
      `status=${routineRes.status}`);
    const run = await (await post(`/api/routines/${routine.id}/run`)).json();
    const created = run.created?.[0] ? await (await fetch(`${base}/api/tasks/${run.created[0]}`)).json() : {};
    check('run now puts the task on the backlog, linked to its routine',
      created.routine_ref === routine.id && created.status === 'backlog' && /^Prepare steering sync \(\d{4}-\d{2}-\d{2}\)$/.test(created.title ?? ''),
      JSON.stringify(run));
    const fieldsRoutine = await (await post('/api/routines', {
      schedule, paused_until: '2099-01-01',
      task: { title: 'Smoke routine fields', task_type: 'presentation', preferred_agent: 'meeting-prep', confidentiality: 'internal', body: 'See [@TASK-2026-0001](/tasks/active/TASK-2026-0001/task.md).' },
    })).json();
    const fieldsRun = await (await post(`/api/routines/${fieldsRoutine.id}/run`)).json();
    const fieldsTask = fieldsRun.created?.[0] ? await (await fetch(`${base}/api/tasks/${fieldsRun.created[0]}`)).json() : {};
    check('a routine task keeps its type, agent, confidentiality and mention links; a pause moves the next run',
      fieldsTask.task_type === 'presentation' && fieldsTask.preferred_agent === 'meeting-prep' && fieldsTask.confidentiality === 'internal'
        && String(fieldsTask.body).includes('[@TASK-2026-0001](/tasks/active/TASK-2026-0001/task.md)')
        && fieldsRoutine.next_run_at >= '2099-01-01', JSON.stringify({ ...fieldsTask, body: undefined }).slice(0, 300));
    const badId = await fetch(`${base}/api/routines/..%2Fworkspace`);
    const badSchedule = await post('/api/routines', { schedule: { frequency: 'hourly' }, task: { title: 'x' } });
    check('routine ids and schedules are validated', badId.status === 400 && badSchedule.status === 400, `${badId.status}/${badSchedule.status}`);
    const badOffset = await post('/api/routines/preview', { schedule, due_offset_days: 366 });
    check('routine previews reject invalid due offsets', badOffset.status === 400, String(badOffset.status));
    fs.writeFileSync(path.join(ws, 'routines', 'RT-0009.md'), '---\nschedule: broken\n---\n');
    const deletedBroken = await fetch(`${base}/api/routines/RT-0009`, { method: 'DELETE' });
    check('broken routines can be deleted through the API', deletedBroken.status === 204
      && !fs.existsSync(path.join(ws, 'routines', 'RT-0009.md')), String(deletedBroken.status));
    const history = await (await fetch(`${base}/api/routines/history`)).json();
    check('the run history lists the run', history.some((r) => r.routine_id === routine.id && r.trigger === 'manual'));
    const cli = execFileSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'routines', 'list'], { env, encoding: 'utf8' });
    const cliRun = execFileSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'routines', 'run'], { env, encoding: 'utf8' });
    check('gtd routines list and run work without the dashboard', cli.includes('RT-0001') && cliRun.includes('No routine is due'), cli + cliRun);
  }

  // System cleanup: the built-in routine. By default weekly, suggestions only.
  {
    const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const job = await (await fetch(`${base}/api/routines/system-cleanup`)).json();
    // Meetings is the one rule on from the start: it only removes meeting text the user chose to keep.
    check('system cleanup defaults to weekly, memory review on, and no file rule but Meetings',
      job.summary === 'Every Monday at 09:00' && job.settings?.enabled === true && job.settings.memory_review.enabled === true
        && Object.entries(job.settings.rules).every(([type, r]) => r.enabled === (type === 'meetings'))
        && job.settings.meetings?.keep_text === null, JSON.stringify(job).slice(0, 300));
    check('the workspace .gitignore keeps the trash out of git',
      fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').includes('.situation-board/trash/'));
    const badRule = await send('PUT', '/api/routines/system-cleanup', { rules: { kaizen: { enabled: true, action: 'archive' } } });
    check('system cleanup settings are validated', badRule.status === 400, String(badRule.status));
    check('the old Kaizen API and /gtd-kaizen are gone: Kaizen lives in context updates',
      (await fetch(`${base}/api/kaizen`)).status === 404 && !fs.existsSync(path.join(ws, '.claude', 'commands', 'gtd-kaizen.md')));


    const note = path.join(ws, 'context', 'glossary', 'smoke-term');
    fs.mkdirSync(note, { recursive: true });
    fs.writeFileSync(path.join(note, 'note.md'), '---\nid: CTX-smoke-term\ntype: context\ntitle: Smoke term\ncategory: glossary\n---\nA fictional term.\n');
    const tasksBefore = fs.readdirSync(path.join(ws, 'tasks', 'active')).sort().join(',');
    const preview = await (await send('POST', '/api/routines/system-cleanup/preview')).json();
    check('a system cleanup preview lists no file by default', preview.plan?.items?.length === 0 && preview.memory?.notes >= 1, JSON.stringify(preview).slice(0, 300));
    const runRes = await send('POST', '/api/routines/system-cleanup/run');
    const run = await runRes.json();
    const review = run.context_update ? await (await fetch(`${base}/api/context-updates/${run.context_update}`)).json() : {};
    check('run now opens a memory review tagged as coming from system cleanup, and touches no task',
      runRes.status === 201 && review.origin === 'system-cleanup' && review.kind === 'memory-review'
        && review.material_files?.some((f) => f.name === 'memory-scan.md')
        && fs.readdirSync(path.join(ws, 'tasks', 'active')).sort().join(',') === tasksBefore, JSON.stringify(run).slice(0, 300));
    const again = await (await send('POST', '/api/routines/system-cleanup/run')).json();
    check('a second run waits for the open review instead of opening another', !again.context_update && /still open/.test(again.message), again.message);
    const manualTrash = path.join(ws, '.situation-board/trash/2020-01-01T00-00-00-000Z-manual.md');
    fs.mkdirSync(path.dirname(manualTrash), { recursive: true });
    fs.writeFileSync(manualTrash, 'Fictional manually retained file');
    await send('PUT', '/api/routines/system-cleanup', { memory_review: { enabled: false }, rules: { trash: { enabled: true } } });
    const trashRun = await send('POST', '/api/routines/system-cleanup/run');
    check('cleanup preserves date-prefixed manual trash files', trashRun.status === 201 && fs.existsSync(manualTrash));
    await send('PUT', '/api/routines/system-cleanup', { memory_review: { enabled: true }, rules: { trash: { enabled: false } } });
    await fetch(`${base}/api/context-updates/${run.context_update}`, { method: 'DELETE' });
    fs.rmSync(note, { recursive: true, force: true });
  }

  // System cleanup, accepted tasks (#80): with the switch on, the memory review gathers what the user accepted.
  {
    const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const on = await (await send('PUT', '/api/routines/system-cleanup', { memory_review: { accepted_tasks: true } })).json();
    const made = await (await send('POST', '/api/tasks', { title: 'Smoke accepted task' })).json();
    const secret = await (await send('POST', '/api/tasks', { title: 'Smoke secret task', confidentiality: 'confidential' })).json();
    fs.mkdirSync(path.join(ws, 'tasks', 'active', made.id, 'deliverables'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'tasks', 'active', made.id, 'deliverables', 'smoke-report.md'), '# Fictional smoke report\n');
    const deliverables = [{ id: 'DEL-01', template_ref: 'memo', status: 'complete', file_path: `tasks/active/${made.id}/deliverables/smoke-report.md` }];
    const longName = `${'a'.repeat(190)}.md`;
    for (const part of ['first', 'second']) {
      const file = `tasks/active/${made.id}/deliverables/${part}/${longName}`;
      fs.mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
      fs.writeFileSync(path.join(ws, file), `Fictional ${part} report.`);
      deliverables.push({ id: `DEL-${part}`, template_ref: 'memo', status: 'complete', file_path: file });
    }
    await send('PUT', `/api/tasks/${made.id}`, { status: 'done', deliverables });
    await send('PUT', `/api/tasks/${secret.id}`, { status: 'done' });
    const gathered = await (await send('POST', '/api/routines/system-cleanup/run')).json();
    const review = gathered.context_update ? await (await fetch(`${base}/api/context-updates/${gathered.context_update}`)).json() : {};
    const listFile = path.join(ws, 'context-updates', String(gathered.context_update), 'materials', 'accepted-tasks.md');
    const list = fs.existsSync(listFile) ? fs.readFileSync(listFile, 'utf8') : '';
    check('with accepted tasks on, the memory review copies the accepted task and only counts the confidential one',
      on.settings?.memory_review?.accepted_tasks === true && review.kind === 'memory-review'
        && review.material_files?.some((f) => f.name === `${made.id}-smoke-report.md`)
        && list.includes(made.id) && !list.includes(secret.id) && !list.includes('Smoke secret task') && /1 accepted task was left out/.test(list),
      `${gathered.message} ${list.slice(0, 300)}`);
    const copies = (review.material_files ?? []).filter((f) => f.name.startsWith(`${made.id}-a`));
    const contents = copies.map((f) => fs.readFileSync(path.join(path.dirname(listFile), f.name), 'utf8')).sort();
    check('accepted deliverables with long duplicate names keep both copies',
      JSON.stringify(contents) === JSON.stringify(['Fictional first report.', 'Fictional second report.']), gathered.message);
    await fetch(`${base}/api/context-updates/${gathered.context_update}`, { method: 'DELETE' });
    const again = await (await send('POST', '/api/routines/system-cleanup/run')).json();
    check('an accepted task is gathered only once',
      Boolean(again.context_update) && !fs.existsSync(path.join(ws, 'context-updates', String(again.context_update), 'materials', 'accepted-tasks.md')), again.message);
    if (again.context_update) await fetch(`${base}/api/context-updates/${again.context_update}`, { method: 'DELETE' });
    await send('PUT', '/api/routines/system-cleanup', { memory_review: { accepted_tasks: false } });
  }

  const group = await fetch(`${base}/api/stakeholders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Smoke group', type: 'groups' }),
  });
  check('a stakeholder group can be created', group.ok);

  const issues = await (await fetch(`${base}/api/workspace/validate`)).json();
  const errors = issues.filter((i) => i.level === 'error');
  check('a workspace edited through the app (incl. a group) has no validation errors', errors.length === 0,
    errors.length ? JSON.stringify(errors.slice(0, 3)) : '');

  // Files kept with a template or a context note can be opened and downloaded, never anything outside their folder.
  {
    const templates = await (await fetch(`${base}/api/outputs/templates`)).json();
    const notes = await (await fetch(`${base}/api/context`)).json();
    // "MEETING BRIEF" has the same slug as the shipped "Meeting brief": refused, never replacing it.
    const brief = templates.find((t) => t.slug === 'meeting-brief');
    const briefText = fs.readFileSync(brief.path, 'utf8');
    const clash = await fetch(`${base}/api/outputs/templates`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'MEETING BRIEF', format: 'md' }),
    });
    check('a template named like an existing one in other case is refused and leaves it alone',
      clash.status === 409 && fs.readFileSync(brief.path, 'utf8') === briefText, `status=${clash.status}`);
    for (const [label, files] of [['template', `/api/outputs/templates/${templates[0].id}/files`], ['context note', `/api/context/${notes[0].id}/files`]]) {
      const form = new FormData();
      form.append('file', new Blob(['hello from the smoke test'], { type: 'text/plain' }), 'smoke-note.txt');
      const up = await fetch(`${base}${files}`, { method: 'POST', body: form });
      const open = await fetch(`${base}${files}/smoke-note.txt`);
      check(`a ${label} file opens in the browser`, up.status === 201 && open.ok && (await open.text()) === 'hello from the smoke test'
        && !(open.headers.get('content-disposition') ?? '').includes('attachment'), `upload=${up.status} open=${open.status}`);
      check(`a ${label} preview is sandboxed`, open.headers.get('content-security-policy')?.includes('sandbox;'));
      const protectedUpload = new FormData();
      protectedUpload.append('file', new Blob(['bad']), label === 'template' ? 'output.md' : 'note.md');
      const rejected = await fetch(`${base}${files}`, { method: 'POST', body: protectedUpload });
      check(`a ${label} upload cannot replace entity metadata`, rejected.status === 400);
      const dl = await fetch(`${base}${files}/smoke-note.txt?download=1`);
      check(`a ${label} file downloads as an attachment`, dl.ok && /^attachment; filename="?smoke-note\.txt"?$/.test(dl.headers.get('content-disposition') ?? ''),
        dl.headers.get('content-disposition') ?? 'no header');
      const missing = await fetch(`${base}${files}/no-such-file.txt`);
      const escape = await fetch(`${base}${files}/..%2F..%2F..%2Fworkspace.yaml`);
      check(`a ${label} file route returns 404 for a missing file and 400 outside the folder`, missing.status === 404 && escape.status === 400,
        `missing=${missing.status} escape=${escape.status}`);
      await fetch(`${base}${files}/smoke-note.txt`, { method: 'DELETE' });
    }

    // Subfolders are listed and can be opened; remove only works on top-level files.
    const tplDir = path.dirname(templates[0].path);
    fs.mkdirSync(path.join(tplDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tplDir, 'assets', 'logo.txt'), 'nested');
    fs.writeFileSync(path.join(tplDir, '.hidden'), 'secret');
    fs.writeFileSync(path.join(tplDir, 'logo.txt'), 'top level');
    const tplFiles = `/api/outputs/templates/${templates[0].id}/files`;
    const listed = (await (await fetch(`${base}${tplFiles}`)).json()).map((f) => f.name);
    check('template files in subfolders are listed, hidden files are not',
      listed.includes('assets/logo.txt') && listed.includes('logo.txt') && !listed.some((n) => n.startsWith('.') || n === 'output.md'), JSON.stringify(listed));
    const nested = await fetch(`${base}${tplFiles}/assets/logo.txt`);
    check('a file in a subfolder opens', nested.ok && (await nested.text()) === 'nested');
    const delNested = await fetch(`${base}${tplFiles}/assets%2Flogo.txt`, { method: 'DELETE' });
    check('removing a file in a subfolder is refused and leaves the top-level file alone',
      delNested.status === 400 && fs.existsSync(path.join(tplDir, 'logo.txt')) && fs.existsSync(path.join(tplDir, 'assets', 'logo.txt')), `status=${delNested.status}`);
    // "Download all": the whole folder, including output.md and subfolders, as one valid ZIP.
    const zipRes = await fetch(`${base}/api/outputs/templates/${templates[0].id}/archive`);
    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const zipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-zip-'));
    fs.writeFileSync(path.join(zipDir, 'all.zip'), zipBuf);
    let unzipped = [];
    try {
      execFileSync('unzip', ['-q', 'all.zip'], { cwd: zipDir });
      const folder = path.basename(tplDir);
      unzipped = ['output.md', 'logo.txt', 'assets/logo.txt'].map((f) => fs.existsSync(path.join(zipDir, folder, f)));
    } catch (e) { unzipped = [String(e)]; }
    check('a template downloads as one ZIP with output.md and its subfolders',
      zipRes.ok && (zipRes.headers.get('content-type') ?? '').includes('application/zip')
      && (zipRes.headers.get('content-disposition') ?? '').includes('.zip') && unzipped.every((x) => x === true),
      `status=${zipRes.status} ${JSON.stringify(unzipped)}`);
    const noteZip = await fetch(`${base}/api/context/${notes[0].id}/archive`);
    check('a context note downloads as one ZIP', noteZip.ok && (noteZip.headers.get('content-type') ?? '').includes('application/zip'));
    fs.rmSync(zipDir, { recursive: true, force: true });
    fs.rmSync(path.join(tplDir, 'assets'), { recursive: true, force: true });
    fs.rmSync(path.join(tplDir, '.hidden'), { force: true });
    fs.rmSync(path.join(tplDir, 'logo.txt'), { force: true });
  }

  // Saving a template from the dashboard (only the name changed) keeps the body agents read.
  {
    const brief = (await (await fetch(`${base}/api/outputs/templates`)).json()).find((t) => t.slug === 'meeting-brief');
    fs.appendFileSync(brief.path, '\nSmoke note: list the attendees in seating order.\n');
    const bodyOf = () => fs.readFileSync(brief.path, 'utf8').split(/^---$/m).slice(2).join('---').trim();
    const before = bodyOf();
    const put = (name) => fetch(`${base}/api/outputs/templates/${brief.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, format: brief.format, description: brief.description, style_guide: brief.style_guide }),
    });
    const saved = await put(`${brief.name} (v2)`);
    check('saving a template keeps the body of output.md', saved.ok && bodyOf() === before, `status=${saved.status}`);
    await put(brief.name);
  }

  // Context updates: import material, simulate the analysis command, review, close.
  {
    check('gtd init writes the context update commands',
      ['gtd-context-analyze.md', 'gtd-context-apply.md'].every((f) => fs.existsSync(path.join(ws, '.claude', 'commands', f)))
      && fs.existsSync(path.join(ws, 'context-updates')) && fs.existsSync(path.join(ws, '.schemas', 'context-update.schema.json')));
    const json = (method, url, body) => fetch(`${base}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const created = await (await json('POST', '/api/context-updates', { title: 'Fictional steering committee', source_date: '2026-10-20', text: 'Transcript of a fictional meeting' })).json();
    const speakerRefused = await json('PUT', `/api/context-updates/${created.id}/meeting-records/M-01/speaker`, { label: 'Speaker 1', source: 'a.transcript.md', person: null, revision: 'x' });
    check('a speaker can only be changed while an update is in review', speakerRefused.status === 409, `status=${speakerRefused.status}`);
    check('a context update is created as ready, with pasted text saved as material',
      /^CU-\d{4}-\d{4}$/.test(created.id) && created.status === 'ready' && created.materials.some((m) => m.name === 'pasted-text.md'), JSON.stringify(created).slice(0, 200));
    const invalidDate = await json('POST', '/api/context-updates', { source_date: '2026-02-30' });
    check('context updates reject impossible source dates', invalidDate.status === 400);
    const parallelUploads = await Promise.all(['first', 'second'].map(async (content) => {
      const upload = new FormData();
      upload.append('file', new Blob([content]), 'meeting.txt');
      const response = await fetch(`${base}/api/context-updates/${created.id}/materials`, { method: 'POST', body: upload });
      return { status: response.status, file: await response.json() };
    }));
    const uploadedContents = await Promise.all(parallelUploads.map(async ({ file }) =>
      (await fetch(`${base}/api/context-updates/${created.id}/materials/${file.name}`)).text()));
    check('simultaneous material uploads keep distinct names and contents',
      parallelUploads.every((r) => r.status === 201) && new Set(parallelUploads.map((r) => r.file.name)).size === 2
      && uploadedContents.join(',') === 'first,second');
    const form = new FormData();
    form.append('file', new Blob(['slide text']), 'deck.txt');
    const up = await fetch(`${base}/api/context-updates/${created.id}/materials`, { method: 'POST', body: form });
    check('material uploads to a context update', up.status === 201);
    const unicodeForm = new FormData();
    unicodeForm.append('file', new Blob(['議事']), 'ação 会議 (1).txt');
    const unicodeUp = await fetch(`${base}/api/context-updates/${created.id}/materials`, { method: 'POST', body: unicodeForm });
    const unicodeName = unicodeUp.ok ? (await unicodeUp.json()).name : '';
    const unicodeBack = unicodeName ? await fetch(`${base}/api/context-updates/${created.id}/materials/${encodeURIComponent(unicodeName)}`) : null;
    check('an uploaded file keeps a Japanese or Portuguese name', unicodeName === 'ação_会議__1_.txt' && (await unicodeBack?.text()) === '議事', `name=${unicodeName}`);
    const unicodeGone = unicodeName ? await fetch(`${base}/api/context-updates/${created.id}/materials/${encodeURIComponent(unicodeName)}`, { method: 'DELETE' }) : null;
    check('a file with such a name can be removed again', unicodeGone?.status === 204, `status=${unicodeGone?.status}`);
    const escape = await fetch(`${base}/api/context-updates/${created.id}/materials/..%2Fupdate.md`);
    check('material downloads cannot leave the materials folder', escape.status === 400, `status=${escape.status}`);
    const badId = await fetch(`${base}/api/context-updates/..%2Fcontext`);
    check('a context update id that is not CU-YYYY-NNNN is refused', badId.status === 400, `status=${badId.status}`);

    // What /gtd-context-analyze writes.
    const dir = path.join(ws, 'context-updates', created.id);
    const [note] = await (await fetch(`${base}/api/context`)).json();
    const target = path.relative(ws, note.path).split(path.sep).join('/');
    const md = fs.readFileSync(path.join(dir, 'update.md'), 'utf-8');
    fs.writeFileSync(path.join(dir, 'update.md'), md.replace('status: ready', `status: in_review\nanalyzed_at: '${new Date(Date.now() + 5000).toISOString()}'\nsummary: Fictional summary.`)
      .replace('proposals: []', `proposals:\n  - id: P-01\n    action: update\n    target: ${target}\n    title: Refresh the note\n    rationale: A fictional reason`));
    fs.mkdirSync(path.join(dir, 'proposals'));
    fs.writeFileSync(path.join(dir, 'proposals', 'P-01.md'), 'Proposed content\n');
    const detail = await (await fetch(`${base}/api/context-updates/${created.id}`)).json();
    check('review shows the proposal with current and proposed content',
      detail.status === 'in_review' && detail.proposals[0]?.proposed === 'Proposed content\n' && typeof detail.proposals[0]?.current === 'string' && !detail.proposals[0]?.problem,
      JSON.stringify(detail.proposals?.[0] ?? detail).slice(0, 200));
    const late = await fetch(`${base}/api/context-updates/${created.id}/materials`, { method: 'POST', body: form });
    check('material cannot be added while proposals are under review', late.status === 409, `status=${late.status}`);
    await Promise.all([
      json('PUT', `/api/context-updates/${created.id}/decisions`, { decisions: { 'P-01': { decision: 'accepted' } } }),
      json('PUT', `/api/context-updates/${created.id}/decisions`, { decisions: { 'P-01': { reviewer_note: 'Keep the definition' } } }),
    ]);
    const reviewed = await (await fetch(`${base}/api/context-updates/${created.id}`)).json();
    check('simultaneous review saves keep the decision and reviewer note',
      reviewed.proposals[0].decision === 'accepted' && reviewed.proposals[0].reviewer_note === 'Keep the definition');
    const approved = await (await json('POST', `/api/context-updates/${created.id}/approve`)).json();
    check('approving locks the selection', approved.status === 'approved' && approved.proposals[0].decision === 'accepted');
    await json('POST', `/api/context-updates/${created.id}/back-to-review`);
    const before = fs.readFileSync(path.join(ws, target), 'utf-8');
    const closed = await (await json('POST', `/api/context-updates/${created.id}/close`)).json();
    check('closing without changes keeps the record, deletes the materials and leaves the context alone',
      closed.status === 'done' && closed.materials.length === 4 && !fs.existsSync(path.join(dir, 'materials'))
      && fs.readFileSync(path.join(ws, target), 'utf-8') === before);

    // A Kaizen note the agent leaves after a rework opens a Kaizen context update by itself.
    fs.writeFileSync(path.join(ws, 'kaizen', 'KAIZEN-2026-901.md'), [
      '---', 'id: KAIZEN-2026-901', 'title: Fictional lesson', 'status: proposed', 'task_ref: TASK-2026-0001',
      'symptom: A fictional mistake', 'root_cause: A fictional missing rule', 'proposed_fix: Add the rule',
      'files_affected:', '  - CLAUDE.md', `created_at: '${new Date().toISOString()}'`, '---', '', 'Fictional note.', '',
    ].join('\n'));
    let kaizen = null;
    for (let i = 0; i < 50 && !kaizen; i++) {
      kaizen = (await (await fetch(`${base}/api/context-updates`)).json()).find((u) => u.kaizen?.note === 'KAIZEN-2026-901.md') ?? null;
      if (!kaizen) await new Promise((r) => setTimeout(r, 200));
    }
    check('a Kaizen note opens a Kaizen context update with its root cause, waiting for the user',
      kaizen?.kind === 'kaizen' && kaizen.status === 'ready' && kaizen.kaizen.root_cause === 'A fictional missing rule'
      && /status: moved/.test(fs.readFileSync(path.join(ws, 'kaizen', 'KAIZEN-2026-901.md'), 'utf-8')),
      JSON.stringify(kaizen).slice(0, 200));
    if (kaizen) await fetch(`${base}/api/context-updates/${kaizen.id}`, { method: 'DELETE' });
    const kept = await (await json('POST', '/api/context-updates', { title: 'Fictional board recording', text: 'Fictional recording transcript' })).json();
    const badKeep = await json('PUT', `/api/context-updates/${kept.id}/keep-materials`, { keep: 'yes' });
    await json('PUT', `/api/context-updates/${kept.id}/keep-materials`, { keep: true });
    const keptDir = path.join(ws, 'context-updates', kept.id);
    const keptMd = fs.readFileSync(path.join(keptDir, 'update.md'), 'utf-8');
    fs.writeFileSync(path.join(keptDir, 'update.md'), keptMd.replace('status: ready', 'status: in_review'));
    await json('POST', `/api/context-updates/${kept.id}/close`);
    const keptDetail = await (await fetch(`${base}/api/context-updates/${kept.id}`)).json();
    const keptFile = await fetch(`${base}/api/context-updates/${kept.id}/materials/pasted-text.md`);
    const released = await json('PUT', `/api/context-updates/${kept.id}/keep-materials`, { keep: false });
    check('kept materials survive a finished update until the user releases them',
      badKeep.status === 400 && keptDetail.status === 'done' && keptDetail.keep_materials === true
      && keptFile.status === 200 && released.status === 200 && !fs.existsSync(path.join(keptDir, 'materials')),
      `bad=${badKeep.status} file=${keptFile.status} released=${released.status}`);
    // With the System cleanup default on, a new update starts with its files kept; the user can still untick it.
    await json('PUT', '/api/routines/system-cleanup', { context_updates: { keep_materials: true } });
    const byDefault = await (await json('POST', '/api/context-updates', { title: 'Fictional supplier notes', text: 'Fictional price list' })).json();
    await json('PUT', '/api/routines/system-cleanup', { context_updates: { keep_materials: false } });
    const notByDefault = await (await json('POST', '/api/context-updates', { title: 'Fictional loose note', text: 'x' })).json();
    check('new context updates keep their files when the System cleanup default is on',
      byDefault.keep_materials === true && notByDefault.keep_materials === false, `on=${byDefault.keep_materials} off=${notByDefault.keep_materials}`);
    for (const u of [byDefault, notByDefault]) await fetch(`${base}/api/context-updates/${u.id}`, { method: 'DELETE' });
    // A context update never loosens a note's sharing label (#107): such a proposal cannot be accepted.
    {
      const personal = await (await json('POST', '/api/context', { title: 'Smoke private view', category: 'Risks', sensitivity: 'personal', body: 'Mine.\n' })).json();
      const loose = await (await json('POST', '/api/context-updates', { title: 'Fictional label change', text: 'x' })).json();
      const ldir = path.join(ws, 'context-updates', loose.id);
      const target = path.relative(ws, personal.path).split(path.sep).join('/');
      const lmd = fs.readFileSync(path.join(ldir, 'update.md'), 'utf-8');
      fs.writeFileSync(path.join(ldir, 'update.md'), lmd.replace('status: ready', `status: in_review\nanalyzed_at: '${new Date(Date.now() + 5000).toISOString()}'`)
        .replace('proposals: []', `proposals:\n  - id: P-01\n    action: update\n    target: ${target}\n    title: Loosen\n    rationale: x`));
      fs.mkdirSync(path.join(ldir, 'proposals'));
      fs.writeFileSync(path.join(ldir, 'proposals', 'P-01.md'), fs.readFileSync(personal.path, 'utf-8').replace('sensitivity: personal', 'sensitivity: internal'));
      const refused = await json('PUT', `/api/context-updates/${loose.id}/decisions`, { decisions: { 'P-01': { decision: 'accepted' } } });
      const shown = await (await fetch(`${base}/api/context-updates/${loose.id}`)).json();
      check('a proposal that would loosen a sharing label is flagged and cannot be accepted',
        refused.status === 409 && /sharing label looser/.test(shown.proposals?.[0]?.problem ?? ''), `status=${refused.status} problem=${shown.proposals?.[0]?.problem}`);
      await json('DELETE', `/api/context-updates/${loose.id}`);
      await fetch(`${base}/api/context/${personal.id}`, { method: 'DELETE' });
    }
    // A meeting that changes no context: the record alone is confirmed, and approving finishes the update.
    const meeting = await (await json('POST', '/api/context-updates', { title: 'Fictional weekly sync', text: 'Fictional transcript' })).json();
    const meetingDir = path.join(ws, 'context-updates', meeting.id);
    fs.writeFileSync(path.join(meetingDir, 'update.md'), fs.readFileSync(path.join(meetingDir, 'update.md'), 'utf-8')
      .replace('status: ready', 'status: in_review\nmeeting_records:\n  - id: M-01\n    title: Weekly sync\n    meeting_date: \'2026-10-20\'\n    decisions:\n      - Fictional decision\n    action_items:\n      - description: Send the fictional plan'));
    const { revision } = (await (await fetch(`${base}/api/context-updates/${meeting.id}`)).json()).meeting_records[0];
    const badRecord = await json('PUT', `/api/context-updates/${meeting.id}/meeting-records`, { records: { 'M-01': { confirmation: 'yes', revision } } });
    const staleRecord = await json('PUT', `/api/context-updates/${meeting.id}/meeting-records`, { records: { 'M-01': { confirmation: 'confirmed', revision: 'old' } } });
    await json('PUT', `/api/context-updates/${meeting.id}/meeting-records`, { records: { 'M-01': { confirmation: 'confirmed', revision } } });
    // Meeting text kept for this one: once done, it moves out of context-updates/ into the meeting's own folder.
    await json('PUT', '/api/routines/system-cleanup', { meetings: { keep_text: true } });
    const meetingDone = await (await json('POST', `/api/context-updates/${meeting.id}/approve`)).json();
    await json('PUT', '/api/routines/system-cleanup', { meetings: { keep_text: null } });
    check('a confirmed meeting record alone finishes the update and stays as the record',
      badRecord.status === 400 && staleRecord.status === 409 && meetingDone.status === 'done' && meetingDone.meeting_records?.[0]?.confirmation === 'confirmed'
      && !fs.existsSync(path.join(meetingDir, 'materials')),
      `bad=${badRecord.status} stale=${staleRecord.status} status=${meetingDone.status}`);
    // Done, its record id is final: the meeting's id is saved on the record, and the meeting opens by it.
    const savedMeeting = await fetch(`${base}/api/meetings/${meeting.id}-M-01`);
    check('a finished import saves its meeting id on the record, and the meeting opens by that id',
      meetingDone.meeting_records?.[0]?.meeting_id === `${meeting.id}-M-01` && typeof meetingDone.meetings_linked_at === 'string'
      && meetingDone.meeting_records[0].confirmation === 'confirmed' && savedMeeting.status === 200,
      `meeting_id=${meetingDone.meeting_records?.[0]?.meeting_id} linked=${meetingDone.meetings_linked_at} detail=${savedMeeting.status}`);
    const folderDir = path.join(ws, 'meetings', `${meeting.id}-M-01`);
    const folderManifest = fs.existsSync(path.join(folderDir, 'meeting.json')) ? JSON.parse(fs.readFileSync(path.join(folderDir, 'meeting.json'), 'utf-8')) : null;
    const keptName = folderManifest?.versions?.[0]?.files?.[0]?.name;
    const keptOpen = keptName ? await fetch(`${base}/api/meetings/${meeting.id}-M-01/files/${encodeURIComponent(keptName)}`) : null;
    check('a reviewed meeting\'s kept text moves to its own git-ignored folder and opens from there',
      folderManifest?.update_id === meeting.id && folderManifest?.current === 'v1' && fs.existsSync(path.join(folderDir, 'v1', keptName ?? '-'))
      && keptOpen?.status === 200 && (await keptOpen.text()).includes('Fictional transcript')
      && fs.readFileSync(path.join(ws, '.gitignore'), 'utf-8').split('\n').includes('meetings/'),
      `manifest=${JSON.stringify(folderManifest)?.slice(0, 200)} open=${keptOpen?.status}`);
    // Its versions: only the reviewed one. It has no recording, so Transcribe again is refused; a bad model or version too.
    const withVersions = await (await fetch(`${base}/api/meetings/${meeting.id}-M-01`)).json();
    const againBadModel = await json('POST', `/api/meetings/${meeting.id}-M-01/transcriptions`, { file: keptName ?? 'x', model: 'not-a-model' });
    const againNoAudio = await json('POST', `/api/meetings/${meeting.id}-M-01/transcriptions`, { file: keptName ?? 'x', model: 'whisper-large-v3-turbo' });
    const badVersion = await json('PUT', `/api/meetings/${meeting.id}-M-01/version`, { version: 'v9' });
    check('a reviewed meeting lists its versions, and Transcribe again and choosing a version refuse what does not fit',
      JSON.stringify(withVersions.versions?.map((v) => [v.id, v.current])) === '[["v1",true]]' && withVersions.transcription === null
      && againBadModel.status === 400 && [404, 409].includes(againNoAudio.status) && badVersion.status === 404,
      `versions=${JSON.stringify(withVersions.versions)} model=${againBadModel.status} audio=${againNoAudio.status} version=${badVersion.status}`);
    const vttForm = new FormData();
    vttForm.append('file', new Blob(['WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Fictional Speaker>Fictional words.</v>\n']), 'sync.vtt');
    const vttUpdate = await (await json('POST', '/api/context-updates', { title: 'Fictional sync' })).json();
    const vttUp = await fetch(`${base}/api/context-updates/${vttUpdate.id}/materials`, { method: 'POST', body: vttForm });
    const vttSaved = await vttUp.json();
    const vttAgain = await fetch(`${base}/api/context-updates/${vttUpdate.id}/materials`, { method: 'POST', body: vttForm });
    const readable = vttSaved.transcript ? await (await fetch(`${base}/api/context-updates/${vttUpdate.id}/materials/${vttSaved.transcript}`)).text() : '';
    check('a WebVTT upload gets a readable transcript next to it, and the same file twice is refused',
      vttUp.status === 201 && vttSaved.transcript === 'sync.transcript.md' && readable.includes('Fictional Speaker\n  Fictional words.') && vttSaved.transcript_complete === true && vttAgain.status === 409,
      `up=${vttUp.status} again=${vttAgain.status} transcript=${vttSaved.transcript}`);
    const makeTask = () => json('POST', `/api/context-updates/${meeting.id}/meeting-records/M-01/tasks`, { item: 0, revision, task: { title: 'Send the fictional plan', priority: 'medium' } });
    const made = await makeTask();
    const madeBody = await made.json();
    const madeAgain = await makeTask();
    const againBody = await madeAgain.json();
    const madeTask = await (await fetch(`${base}/api/tasks/${madeBody.task?.id}`)).json();
    check('a task made from an action item is created and linked in one step, once',
      made.status === 201 && madeAgain.status === 200 && againBody.task?.id === madeBody.task?.id
      && madeBody.update?.meeting_records?.[0]?.action_items?.[0]?.task_ref === madeBody.task?.id
      && madeBody.update?.meeting_records?.[0]?.confirmation === 'confirmed' && String(madeTask.meeting_action).startsWith(`${meeting.id}/M-01/`),
      `made=${made.status} again=${madeAgain.status}`);
    // A correction of that record: started from the meeting, analyzed (written here, fictional), confirmed and approved.
    // The meeting then shows the corrected version, and its action item keeps the task made from the original.
    const started = await json('POST', `/api/meetings/${meeting.id}-M-01/corrections`);
    const corr = await started.json();
    const corrDir = path.join(ws, 'context-updates', corr.id ?? 'none');
    // Not `env`: that name is the sandbox environment, which later checks in this block pass to child processes.
    const envelope = corr.correction ?? {};
    if (corr.id) {
      fs.writeFileSync(path.join(corrDir, 'update.md'), fs.readFileSync(path.join(corrDir, 'update.md'), 'utf-8').replace('status: ready', [
        'status: in_review', 'meeting_records:', '  - id: M-01', '    title: Weekly sync', "    meeting_date: '2026-10-20'",
        `    meeting: ${JSON.stringify(envelope.meeting)}`, `    amends: ${JSON.stringify(envelope.base)}`, '    decisions:', '      - Fictional decision, corrected',
        '    action_items:', `      - { description: Send the fictional plan, slot: ${JSON.stringify(envelope.slots?.[0]?.slot)} }`,
        '    corrections:', '      - { field: decisions, before: Fictional decision, after: "Fictional decision, corrected", reason: Fictional reason, sure: true }',
      ].join('\n')));
      const corrRevision = (await (await fetch(`${base}/api/context-updates/${corr.id}`)).json()).meeting_records?.[0]?.revision;
      await json('PUT', `/api/context-updates/${corr.id}/meeting-records`, { records: { 'M-01': { confirmation: 'confirmed', revision: corrRevision } } });
    }
    const corrDone = corr.id ? await (await json('POST', `/api/context-updates/${corr.id}/approve`)).json() : {};
    const corrected = await (await fetch(`${base}/api/meetings/${meeting.id}-M-01`)).json();
    const corrTask = corr.id ? await json('POST', `/api/context-updates/${corr.id}/meeting-records/M-01/tasks`, { item: 0, revision: corrDone.meeting_records?.[0]?.revision, task: { title: 'Send the fictional plan', priority: 'medium' } }) : null;
    const corrTaskBody = corrTask ? await corrTask.json() : {};
    check('a correction started from a meeting finishes on approval, the meeting shows it, and its action keeps its task',
      started.status === 201 && corr.kind === 'meeting-correction' && corrDone.status === 'done'
      && corrected.record?.decisions?.[0] === 'Fictional decision, corrected' && corrected.meeting?.record_owner?.update_id === corr.id
      && corrected.meeting?.correction?.state === 'corrected' && corrTask?.status === 200 && corrTaskBody.task?.id === madeBody.task?.id,
      `start=${started.status} done=${corrDone.status} state=${corrected.meeting?.correction?.state} task=${corrTask?.status}`);
    const actionNotice = madeBody.task?.id ? await (await fetch(`${base}/api/tasks/${madeBody.task.id}/meeting-action`)).json() : {};
    check('a task from a corrected meeting says whether its item changed since it was made',
      actionNotice.state === 'current' && actionNotice.meeting === `${meeting.id}-M-01` && actionNotice.current?.update_id === corr.id
      && madeTask.meeting_action_source?.update_id === meeting.id && madeTask.meeting_action_source?.root_index === 0,
      JSON.stringify(actionNotice).slice(0, 200));
    // Its follow-up: an ordinary update listing what changed, never a meeting.
    const follow = corr.id ? await json('POST', `/api/context-updates/${corr.id}/follow-up`) : null;
    const followBody = follow ? await follow.json() : {};
    const followMaterial = followBody.id ? await (await fetch(`${base}/api/context-updates/${followBody.id}/materials/corrections.md`)).text() : '';
    const followAgain = corr.id ? await json('POST', `/api/context-updates/${corr.id}/follow-up`) : null;
    check('a finished correction opens one follow-up that lists what changed, and it is never a meeting',
      follow?.status === 201 && followBody.kind === 'correction-follow-up' && followBody.follows === corr.id
      && followMaterial.includes('Fictional decision, corrected') && followAgain?.status === 409
      && !(await (await fetch(`${base}/api/meetings/history`)).json()).some((m) => m.update_id === followBody.id),
      `follow=${follow?.status} again=${followAgain?.status}`);
    // Never starts a real AI run: only the runner's status and a refusal for an update that is not ready.
    const runnerStatus = await (await fetch(`${base}/api/runner`)).json();
    const notReady = await json('POST', `/api/context-updates/${meeting.id}/run`, { command: 'analyze' });
    const notApproved = await json('POST', `/api/context-updates/${meeting.id}/run`, { command: 'apply' });
    const badCommand = await json('POST', `/api/context-updates/${meeting.id}/run`, { command: 'delete' });
    const noRun = await (await fetch(`${base}/api/context-updates/${meeting.id}/run`)).json();
    check('the runner reports its state; only a ready update is analyzed and only an approved one applied from the dashboard',
      runnerStatus.id === 'claude-code' && typeof runnerStatus.installed === 'boolean' && Array.isArray(runnerStatus.problems)
      && notReady.status === 409 && notApproved.status === 409 && badCommand.status === 400 && noRun === null,
      `installed=${runnerStatus.installed} notReady=${notReady.status} notApproved=${notApproved.status} bad=${badCommand.status}`);
    // The assistant chat, without sending a message: no AI tool is ever started here.
    const chatTools = await (await fetch(`${base}/api/chat/providers`)).json();
    const chatNew = await json('POST', '/api/chat/conversations', { provider: 'codex' });
    const chatBody = await chatNew.json();
    const chatList = await (await fetch(`${base}/api/chat/conversations`)).json();
    const chatBadId = await fetch(`${base}/api/chat/conversations/..%2F..%2Fworkspace.yaml`);
    const chatBadTool = await json('POST', '/api/chat/conversations', { provider: 'gemini' });
    const chatEmpty = chatBody.id ? await json('POST', `/api/chat/conversations/${chatBody.id}/messages`, { text: '   ' }) : null;
    const chatIgnored = fs.existsSync(path.join(ws, '.situation-board', 'chat', '.gitignore'));
    const chatGone = chatBody.id ? await json('DELETE', `/api/chat/conversations/${chatBody.id}`) : null;
    check('the chat lists the three AI tools, keeps chats out of git, and checks ids, tools and empty messages',
      JSON.stringify(chatTools.providers?.map((p) => p.id)) === '["claude-code","codex","copilot"]'
      && chatTools.providers.every((p) => typeof p.ready === 'boolean' && Array.isArray(p.problems) && Array.isArray(p.models))
      && chatNew.status === 201 && /^chat-[0-9a-z]+$/.test(chatBody.id ?? '') && chatList.conversations?.some((c) => c.id === chatBody.id)
      && chatBadId.status === 400 && chatBadTool.status === 400 && chatEmpty?.status === 400 && chatIgnored && chatGone?.status === 204,
      `tools=${chatTools.providers?.length} new=${chatNew.status} badId=${chatBadId.status} badTool=${chatBadTool.status} empty=${chatEmpty?.status} ignored=${chatIgnored} gone=${chatGone?.status}`);
    // Trust is read where Claude Code files it: a trusted folder above the workspace does not count, because Claude
    // Code would ignore the workspace's permission rules (#306). CI has no Claude Code, so a second server gets a
    // stand-in that only answers the sign-in probe (anything else fails, so no AI work can happen) and a settings
    // file of its own.
    const trustCheck = 'a trusted folder above the workspace does not count as trust, and the run is refused before it starts';
    const desk = path.join(tmp, 'Desktop');
    const trustWs = path.join(desk, 'Northwind Workspace');
    // A HOME of its own, so this workspace never becomes the configured one for the checks that follow.
    const trustHome = path.join(tmp, 'trust-home');
    fs.mkdirSync(trustHome);
    const trustEnv = { ...env, HOME: trustHome, USERPROFILE: trustHome, GTD_SMOKE_NODE: process.execPath };
    execFileSync(process.execPath, [path.join(root, 'bin/gtd.js'), 'init', '-y', '-d', trustWs,
      '--name', 'Alex Morgan', '--role', 'COO', '--org', 'Northwind Labs'], { env: trustEnv, stdio: 'pipe' });
    const trustConfig = path.join(trustHome, '.gtd', 'config.json');
    check('gtd init records the trust check\'s workspace in its own HOME, never in the developer\'s',
      fs.existsSync(trustConfig) && JSON.parse(fs.readFileSync(trustConfig, 'utf-8')).workspace_path === trustWs);
    // Its own repository root, so the folder Claude Code files trust under is this one even when the temp folder sits
    // inside another repository. Git's location variables (set inside git hooks) would point git init elsewhere.
    execFileSync('git', ['init', '-q', trustWs], {
      env: { ...trustEnv, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
      stdio: 'pipe',
    });
    const standInDir = path.join(tmp, 'stand-in');
    const claudeConfig = path.join(tmp, 'claude-config');
    fs.mkdirSync(standInDir);
    fs.mkdirSync(claudeConfig);
    // A run (anything but the sign-in probe) fails at once, or with a `hold` file next to it, does nothing until stopped
    // (ending by itself within a minute): a run that stays going for the queue check, still without any AI work.
    fs.writeFileSync(path.join(standInDir, 'claude.cjs'), "if (process.argv.slice(2).join(' ') !== 'auth status --json') {\n"
      + "  if (require('fs').existsSync(require('path').join(__dirname, 'hold'))) setTimeout(() => process.exit(1), 60000);\n"
      + "  else process.exit(1);\n"
      + "} else console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));\n");
    // No paths inside the stand-in: cmd.exe reads a batch file in the OEM code page, and sh would expand $ or `.
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(standInDir, 'claude.cmd'), '@"%GTD_SMOKE_NODE%" "%~dp0claude.cjs" %*\r\n');
    } else {
      fs.writeFileSync(path.join(standInDir, 'claude'), '#!/bin/sh\nexec "$GTD_SMOKE_NODE" "$(dirname "$0")/claude.cjs" "$@"\n', { mode: 0o755 });
    }
    // Keys as Claude Code writes them: the real folder, accents composed, forward slashes on Windows.
    const trustOnly = (folder) => fs.writeFileSync(path.join(claudeConfig, '.claude.json'), JSON.stringify({ projects: {
      [fs.realpathSync.native(folder).normalize('NFC').replaceAll(path.sep, '/')]: { hasTrustDialogAccepted: true },
    } }));
    const { createServer } = await import('node:net');
    const trustPort = await new Promise((resolve, reject) => {
      const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
        const free = probe.address().port;
        probe.close(() => resolve(free));
      });
    });
    const trustBase = `http://127.0.0.1:${trustPort}`;
    const pathKey = Object.keys(trustEnv).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const trustServer = spawn(process.execPath, [path.join(root, 'dist/server/index.js')], {
      // DISABLE_AUTOUPDATER: should a real Claude Code be reached through PATH after all, it must not update itself.
      env: { ...trustEnv, [pathKey]: `${standInDir}${path.delimiter}${trustEnv[pathKey] ?? ''}`, CLAUDE_CONFIG_DIR: claudeConfig,
        DISABLE_AUTOUPDATER: '1', ESB_WORKSPACE_PATH: trustWs, ESB_UI_PATH: path.join(root, 'dist/ui'), PORT: String(trustPort),
        NODE_ENV: 'production', GTD_DISABLE_UPDATES: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tagged = (d) => { serverLog += String(d).replace(/^(?=.)/gm, '[trust server] '); };
    trustServer.stdout.on('data', tagged);
    trustServer.stderr.on('data', tagged);
    try {
      let trustUp = false;
      const trustDeadline = Date.now() + 60_000;
      while (!trustUp && Date.now() < trustDeadline) {
        try { trustUp = (await fetch(`${trustBase}/health`)).ok; } catch { /* not listening yet */ }
        if (!trustUp) await new Promise((r) => setTimeout(r, 200));
      }
      if (!trustUp) {
        check(trustCheck, false, 'the second server did not start');
      } else {
        trustOnly(desk);
        const parentOnly = await (await fetch(`${trustBase}/api/runner`)).json();
        const ready = await (await fetch(`${trustBase}/api/context-updates`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Fictional weekly sync', source_date: '2026-11-05', text: 'Transcript of a fictional meeting' }),
        })).json();
        const refused = await fetch(`${trustBase}/api/context-updates/${ready.id}/run`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'analyze' }),
        });
        const refusedBody = await refused.json();
        trustOnly(trustWs);
        const exact = await (await fetch(`${trustBase}/api/runner`)).json();
        check(trustCheck,
          parentOnly.installed === true && parentOnly.trusted === false
          && parentOnly.problems?.map((p) => p.code).join() === 'not_trusted'
          && refused.status === 409 && /has not trusted this workspace folder/.test(refusedBody.message ?? '')
          && exact.trusted === true && exact.problems?.length === 0,
          `parent=${parentOnly.trusted}/${parentOnly.problems?.map((p) => p.code)} run=${refused.status} exact=${exact.trusted}/${exact.problems?.map((p) => p.code)}`);
        // One run at a time: a second analysis waits in line instead of being refused, and Cancel takes it out (#344).
        // The stand-in holds the first run without doing anything; it is stopped right after.
        fs.writeFileSync(path.join(standInDir, 'hold'), '');
        const trustPost = (url, data = {}) => fetch(`${trustBase}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const other = await (await trustPost('/api/context-updates', { title: 'Fictional planning review', source_date: '2026-11-06', text: 'Notes of a fictional review' })).json();
        const firstRun = await trustPost(`/api/context-updates/${ready.id}/run`, { command: 'analyze' });
        const firstRunBody = await firstRun.json();
        const queuedRun = await trustPost(`/api/context-updates/${other.id}/run`, { command: 'analyze' });
        const queuedBody = await queuedRun.json();
        const waitingRun = await (await fetch(`${trustBase}/api/context-updates/${other.id}/run`)).json();
        const leftLine = await (await trustPost(`/api/context-updates/${other.id}/run/cancel`)).json();
        const afterLeaving = await (await fetch(`${trustBase}/api/context-updates/${other.id}/run`)).json();
        await trustPost(`/api/context-updates/${ready.id}/run/cancel`);
        fs.rmSync(path.join(standInDir, 'hold'));
        check('a second analysis waits in line instead of being refused, and Cancel takes it out of the line (#344)',
          firstRun.status === 202 && firstRunBody.status === 'running'
          && queuedRun.status === 202 && queuedBody.status === 'queued' && queuedBody.position === 1
          && waitingRun?.status === 'queued' && leftLine.status === 'cancelled' && leftLine.not_started === true
          && afterLeaving?.status === 'cancelled' && afterLeaving?.not_started === true && afterLeaving?.started_at === queuedBody.started_at,
          `first=${firstRun.status}/${firstRunBody.status ?? firstRunBody.message} second=${queuedRun.status}/${queuedBody.status ?? queuedBody.message} waiting=${waitingRun?.status} cancel=${leftLine.status} after=${afterLeaving?.status ?? null}`);
      }
    } finally {
      trustServer.kill();
    }
    // The smallest fictional .docx: one stored (uncompressed) word/document.xml.
    const docXml = Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Fictional Speaker 0:03</w:t></w:r></w:p><w:p><w:r><w:t>Fictional words.</w:t></w:r></w:p></w:body></w:document>');
    const docName = Buffer.from('word/document.xml');
    let docCrc = 0xffffffff;
    for (const byte of docXml) { docCrc ^= byte; for (let k = 0; k < 8; k++) docCrc = docCrc & 1 ? 0xedb88320 ^ (docCrc >>> 1) : docCrc >>> 1; }
    docCrc = (docCrc ^ 0xffffffff) >>> 0;
    const docLocal = Buffer.alloc(30); docLocal.writeUInt32LE(0x04034b50, 0); docLocal.writeUInt32LE(docCrc, 14); docLocal.writeUInt32LE(docXml.length, 18); docLocal.writeUInt32LE(docXml.length, 22); docLocal.writeUInt16LE(docName.length, 26);
    const docCentral = Buffer.alloc(46); docCentral.writeUInt32LE(0x02014b50, 0); docCentral.writeUInt32LE(docCrc, 16); docCentral.writeUInt32LE(docXml.length, 20); docCentral.writeUInt32LE(docXml.length, 24); docCentral.writeUInt16LE(docName.length, 28);
    const docEnd = Buffer.alloc(22); docEnd.writeUInt32LE(0x06054b50, 0); docEnd.writeUInt16LE(1, 8); docEnd.writeUInt16LE(1, 10); docEnd.writeUInt32LE(46 + docName.length, 12); docEnd.writeUInt32LE(30 + docName.length + docXml.length, 16);
    const docForm = new FormData();
    docForm.append('file', new Blob([Buffer.concat([docLocal, docName, docXml, docCentral, docName, docEnd])]), 'sync.docx');
    const docUp = await fetch(`${base}/api/context-updates/${vttUpdate.id}/materials`, { method: 'POST', body: docForm });
    const docSaved = await docUp.json();
    const docCopy = docSaved.transcript ? await (await fetch(`${base}/api/context-updates/${vttUpdate.id}/materials/${docSaved.transcript}`)).text() : '';
    check('a Word document gets a readable text copy next to it',
      docUp.status === 201 && docSaved.transcript === 'sync.text.md' && docSaved.transcript_complete === true && docCopy.includes('  Fictional Speaker 0:03\n  Fictional words.'),
      `up=${docUp.status} copy=${docSaved.transcript}`);
    // A trailing dot is not kept in a saved name (Windows drops it), so the file stays listed after the next upload.
    const dotted = await (await json('POST', '/api/meeting-queue', { title: 'Fictional notes', meeting_date: '2026-10-28' })).json();
    const dotUpload = (text, name) => { const form = new FormData(); form.append('file', new Blob([text]), name); return fetch(`${base}/api/meeting-queue/${dotted.id}/files`, { method: 'POST', body: form }); };
    const dotUp = await dotUpload('Fictional agenda.\n', 'Standup notes.');
    await dotUpload('Fictional slide.\n', 'slides.txt');
    const dotListed = (await (await fetch(`${base}/api/meeting-queue`)).json()).meetings.find((m) => m.id === dotted.id)?.files.map((f) => f.name) ?? [];
    check('an upload named with a trailing dot is saved without it and stays listed',
      dotUp.status === 201 && JSON.stringify(dotListed) === '["Standup_notes","slides.txt"]', `up=${dotUp.status} files=${dotListed}`);
    await fetch(`${base}/api/meeting-queue/${dotted.id}`, { method: 'DELETE' });
    // A fictional meeting through the queue into a digest.
    const queued = await (await json('POST', '/api/meeting-queue', { title: 'Fictional standup', meeting_date: '2026-10-28', participants: [{ name: 'Sofia Reyes', ref: 'STK-0001' }, { name: 'Kim Park' }] })).json();
    const queueForm = new FormData();
    queueForm.append('file', new Blob(['WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Fictional Speaker>Standup words.</v>\n']), 'standup.vtt');
    const queueUp = await fetch(`${base}/api/meeting-queue/${queued.id}/files`, { method: 'POST', body: queueForm });
    const queuedNow = await (await json('POST', `/api/meeting-queue/${queued.id}/queue`)).json();
    const digestRun = await json('POST', '/api/routines/meeting-digest/run');
    const digestBody = await digestRun.json();
    const digestUpdate = digestBody.context_update ? await (await fetch(`${base}/api/context-updates/${digestBody.context_update}`)).json() : {};
    const queueAfter = await (await fetch(`${base}/api/meeting-queue`)).json();
    const digestNames = (digestUpdate.material_files ?? []).map((f) => f.name).sort().join(',');
    check('a queued meeting becomes a meeting digest with its transcript and the list of meetings',
      queueUp.status === 201 && queuedNow.status === 'queued' && digestRun.status === 201
      && digestUpdate.origin === 'meetings' && digestUpdate.kind === 'daily-digest' && digestUpdate.digest_meetings?.[0]?.id === queued.id
      && digestNames === `${queued.id}-standup.transcript.md,${queued.id}-standup.vtt,meetings.md` && queueAfter.meetings?.length === 0,
      `up=${queueUp.status} run=${digestRun.status} ${digestBody.message} files=${digestNames}`);
    const digestList = fs.readFileSync(path.join(ws, 'context-updates', digestBody.context_update ?? 'none', 'materials', 'meetings.md'), 'utf8');
    check('the people expected reach the digest as expected, not as proof of who came',
      digestList.includes('expected_participants: ["Sofia Reyes (STK-0001)", "Kim Park"]') && /not proof of who came/.test(digestUpdate.notes ?? ''));
    // After the digest the meeting stays in the Meetings history, readable from its own files only.
    const meetingHistory = await (await fetch(`${base}/api/meetings/history`)).json();
    const heldMeeting = await fetch(`${base}/api/meetings/${queued.id}`);
    const heldText = await fetch(`${base}/api/meetings/${queued.id}/text/${queued.id}-standup.vtt`);
    const heldTextBody = await heldText.text();
    const otherFile = await fetch(`${base}/api/meetings/${queued.id}/text/meetings.md`);
    const badMeetingId = await fetch(`${base}/api/meetings/MQ-2026-1`);
    check('a digested meeting stays in the Meetings history and reads only its own files',
      Array.isArray(meetingHistory) && meetingHistory.some((m) => m.id === queued.id && m.update_id === digestBody.context_update)
      && heldMeeting.status === 200 && heldText.status === 200 && heldTextBody.includes('Standup words.')
      && heldText.headers.get('content-security-policy')?.includes('sandbox') && otherFile.status === 404 && badMeetingId.status === 400,
      `held=${heldMeeting.status} text=${heldText.status} other=${otherFile.status} bad=${badMeetingId.status}`);
    // Found again by what was said in it, not only by its title.
    const saidSearch = await (await fetch(`${base}/api/meetings/search?q=${encodeURIComponent('standup words')}`)).json();
    const saidShort = await fetch(`${base}/api/meetings/search?q=s`);
    check('a digested meeting is found by what was said in it, with where',
      saidSearch.results?.some((r) => r.id === queued.id && r.snippets?.[0]?.text?.includes('Standup words')) && saidShort.status === 400,
      `results=${JSON.stringify(saidSearch.results?.map((r) => r.id))} short=${saidShort.status}`);
    // Latest meeting involving a stakeholder (#111): expected participants of a meeting not yet reviewed never count.
    const lastMeeting = await (await fetch(`${base}/api/stakeholders/STK-0001/last-meeting`)).json();
    const badLast = await fetch(`${base}/api/stakeholders/..%2Fx/last-meeting`);
    check('a stakeholder\'s latest meeting comes from confirmed records only, not from who was expected',
      lastMeeting.last === null && lastMeeting.undated === false && badLast.status === 400,
      `${JSON.stringify(lastMeeting)} bad=${badLast.status}`);
    // What is waiting on a stakeholder (#108): derived from the tasks' waiting records that name them.
    const waitTask = await (await json('POST', '/api/tasks', { title: 'Fictional pricing follow-up' })).json();
    const waitSet = await json('PUT', `/api/tasks/${waitTask.id}/waiting`, { waiting: { for: 'Fictional signed quote', party: { ref: 'STK-0001' }, since: '2020-01-01', follow_up: '2020-01-02' }, seen_updated_at: waitTask.updated_at });
    const waitingOnThem = await (await fetch(`${base}/api/stakeholders/STK-0001/waiting-on`)).json();
    const badWaitingOn = await fetch(`${base}/api/stakeholders/..%2Fx/waiting-on`);
    await fetch(`${base}/api/tasks/${waitTask.id}`, { method: 'DELETE' });
    check('a stakeholder\'s page lists the open tasks waiting on them, with a due follow-up marked',
      waitSet.status === 200 && Array.isArray(waitingOnThem)
      && waitingOnThem.some((w) => w.task_id === waitTask.id && w.for === 'Fictional signed quote' && w.follow_up_due === true)
      && badWaitingOn.status === 400,
      `set=${waitSet.status} list=${JSON.stringify(waitingOnThem)} bad=${badWaitingOn.status}`);
    // A task made from that meeting: the picker offers it, saving pins what the agent may read, and the package holds it.
    const meetingPick = await (await fetch(`${base}/api/mentions?q=standup&limit=20`)).json();
    const fromMeeting = await (await json('POST', '/api/tasks', { title: 'Fictional standup summary', body: `Summarize [@Fictional standup](/meetings/${queued.id}).` })).json();
    const pinned = await (await fetch(`${base}/api/tasks/${fromMeeting.id}/meeting-sources`)).json();
    const meetingPkg = await (await json('POST', `/api/tasks/${fromMeeting.id}/execution-package`, {})).json();
    const pinnedMeeting = pinned.selection?.meetings?.[0];
    check('a task made from a meeting pins its transcript, and its package holds the sheet and that file only',
      meetingPick.some((c) => c.type === 'meeting' && c.href === `/meetings/${queued.id}`)
      && pinnedMeeting?.id === queued.id && pinnedMeeting.sources.length === 1 && pinnedMeeting.sources[0].kind === 'transcript'
      && pinned.sources.every((x) => x.state === 'ok') && pinned.unpinned.length === 0
      && meetingPkg.files?.some((f) => f.type === 'meeting_sources') && meetingPkg.files?.filter((f) => f.type === 'meeting').length === 1
      && fs.existsSync(path.join(ws, 'tasks', 'active', fromMeeting.id, 'sources', 'meetings.md')),
      `pick=${meetingPick.filter((c) => c.type === 'meeting').length} pinned=${pinnedMeeting?.id} files=${(meetingPkg.files ?? []).map((f) => f.type).join(',')}`);
    // From the meeting's side: the task that used it, and how it stands.
    const related = await (await fetch(`${base}/api/meetings/${queued.id}/related-work`)).json();
    const relatedRow = related.tasks?.find((r) => r.id === fromMeeting.id);
    check('a meeting lists the task that used it, as unchanged',
      relatedRow?.via?.latest === true && relatedRow.state === 'no_change' && Array.isArray(related.skipped),
      JSON.stringify(relatedRow ?? related).slice(0, 300));
    await fetch(`${base}/api/tasks/${fromMeeting.id}`, { method: 'DELETE' });
    const budget = await json('PUT', '/api/routines/meeting-digest', { max_characters: 200000 });
    const budgetBody = await budget.json();
    const badBudget = await json('PUT', '/api/routines/meeting-digest', { max_characters: 1000 });
    check('the text per digest is saved, and a value out of range is refused',
      budget.status === 200 && budgetBody.settings?.max_characters === 200000 && badBudget.status === 400,
      `saved=${budget.status} ${budgetBody.settings?.max_characters} bad=${badBudget.status}`);
    // Never switched on here: that would start a real analysis with the Claude Code installed on this machine.
    const badAuto = await json('PUT', '/api/routines/meeting-digest', { auto_analyze: 'yes' });
    const badAfter = await json('PUT', '/api/routines/meeting-digest', { after_each_meeting: 'yes' });
    const digestNow = await (await fetch(`${base}/api/routines/meeting-digest`)).json();
    check('automatic analysis and digests right after a meeting are off unless switched on, and only true or false is accepted',
      badAuto.status === 400 && digestNow.settings?.auto_analyze === false && badAfter.status === 400 && digestNow.settings?.after_each_meeting === false,
      `bad=${badAuto.status} auto=${digestNow.settings?.auto_analyze} badAfter=${badAfter.status} after=${digestNow.settings?.after_each_meeting}`);
    // A recording streams into a queued meeting, which then waits for its transcript; an unsupported format is refused.
    const wavData = Buffer.alloc(32000);
    const wavHead = Buffer.alloc(44);
    wavHead.write('RIFF', 0, 'ascii'); wavHead.writeUInt32LE(36 + wavData.length, 4); wavHead.write('WAVE', 8, 'ascii'); wavHead.write('fmt ', 12, 'ascii');
    wavHead.writeUInt32LE(16, 16); wavHead.writeUInt16LE(1, 20); wavHead.writeUInt16LE(1, 22); wavHead.writeUInt32LE(16000, 24); wavHead.writeUInt32LE(32000, 28);
    wavHead.writeUInt16LE(2, 32); wavHead.writeUInt16LE(16, 34); wavHead.write('data', 36, 'ascii'); wavHead.writeUInt32LE(wavData.length, 40);
    const recorded = await (await json('POST', '/api/meeting-queue', { title: 'Fictional workshop', meeting_date: '2026-10-29' })).json();
    const wavForm = new FormData();
    wavForm.append('file', new Blob([Buffer.concat([wavHead, wavData])]), 'workshop.wav');
    const wavUp = await fetch(`${base}/api/meeting-queue/${recorded.id}/files`, { method: 'POST', body: wavForm });
    const wavMeeting = await wavUp.json();
    const oggForm = new FormData();
    oggForm.append('file', new Blob(['not audio']), 'clip.ogg');
    const oggUp = await fetch(`${base}/api/meeting-queue/${recorded.id}/files`, { method: 'POST', body: oggForm });
    await json('POST', `/api/meeting-queue/${recorded.id}/queue`);
    const waitRun = await (await json('POST', '/api/routines/meeting-digest/run')).json();
    const stillQueued = (await (await fetch(`${base}/api/meeting-queue`)).json()).meetings.some((m) => m.id === recorded.id);
    check('a recording streams into a queued meeting, which waits for its transcript; an unsupported format is refused',
      wavUp.status === 201 && wavMeeting.files?.[0]?.recording?.status === 'pending' && oggUp.status === 415
      && /waits? for transcription|not done yet/.test(waitRun.message ?? '') && stillQueued,
      `up=${wavUp.status} ogg=${oggUp.status} run=${waitRun.message}`);
    // Played from the Meetings page: only an audio file of that meeting, sandboxed, and seekable with Range.
    const audioUrl = `${base}/api/meetings/${recorded.id}/audio/workshop.wav`;
    const audioPart = await fetch(audioUrl, { headers: { Range: 'bytes=0-3' } });
    const audioBytes = Buffer.from(await audioPart.arrayBuffer()).toString('ascii');
    const audioWhole = await fetch(audioUrl);
    await audioWhole.arrayBuffer();
    const audioOther = await fetch(`${base}/api/meetings/${recorded.id}/audio/other.wav`);
    const audioText = await fetch(`${base}/api/meetings/${recorded.id}/audio/meeting.md`);
    check('a meeting\'s recording plays from its own file only, and a player can seek in it',
      audioPart.status === 206 && audioBytes === 'RIFF' && audioPart.headers.get('content-range') === `bytes 0-3/${wavHead.length + wavData.length}`
      && audioWhole.status === 200 && audioWhole.headers.get('accept-ranges') === 'bytes'
      && audioPart.headers.get('content-security-policy')?.includes('sandbox') && audioPart.headers.get('x-content-type-options') === 'nosniff'
      && audioOther.status === 404 && audioText.status === 415,
      `part=${audioPart.status} ${audioPart.headers.get('content-range')} whole=${audioWhole.status} other=${audioOther.status} text=${audioText.status}`);
    // A meeting recorded in blocks: stored once, sealed, and removed again, so the smoke queue stays as it was.
    const liveMeeting = await (await json('POST', '/api/meeting-queue', { title: 'Fictional recorded meeting', meeting_date: '2026-10-30' })).json();
    const recordToken = 'fictional-smoke-writer-token';
    const recordStart = await json('POST', `/api/meeting-queue/${liveMeeting.id}/recording`, { token: recordToken });
    const putBlock = () => fetch(`${base}/api/meeting-queue/${liveMeeting.id}/recording?offset=0`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Recording-Token': recordToken }, body: Buffer.alloc(32000),
    });
    const firstBlock = await putBlock();
    const sameBlock = await (await putBlock()).json();
    const spoken = await (await json('PUT', `/api/meeting-queue/${liveMeeting.id}/recording/language`, { token: recordToken, language: 'ja' })).json();
    const spokenRefused = await json('PUT', `/api/meeting-queue/${liveMeeting.id}/recording/language`, { token: 'fictional-wrong-token-language', language: 'en' });
    check('the spoken language changes during a recording, only from the page that records it',
      spoken.language === 'ja' && spoken.at === 1 && spoken.language_changes?.length === 1 && spokenRefused.status === 409);
    const sealedResponse = await json('POST', `/api/meeting-queue/${liveMeeting.id}/recording/finish`, { token: recordToken, offset: 32000 });
    const sealedMeeting = await sealedResponse.json();
    await fetch(`${base}/api/meeting-queue/${liveMeeting.id}`, { method: 'DELETE' });
    check('a recording in blocks is stored once and becomes a file of its meeting',
      recordStart.status === 201 && firstBlock.status === 200 && sameBlock.offset === 32000
      && sealedResponse.status === 200 && sealedMeeting.files?.[0]?.recording?.status === 'pending',
      `start=${recordStart.status} block=${firstBlock.status} again=${sameBlock.offset} finish=${sealedResponse.status}`);
    const unnamed = await json('PUT', `/api/meeting-queue/${liveMeeting.id}/recordings/missing.wav/speakers`, { transcript_sha256: 'x', names: { 'Speaker 1': { name: 'Kim Park' } } });
    check('speakers can only be named on a recording that has a transcript', unnamed.status === 404, `status=${unnamed.status}`);
    // The engine loads in its worker on this machine (no model needed).
    const engine = await (await fetch(`${base}/api/transcription/engine`)).json();
    check('the transcription engine loads in its worker', engine.available === true && typeof engine.version === 'string', JSON.stringify(engine));
    // Read only: never downloads a model or writes settings into the real home folder.
    const stt = await (await fetch(`${base}/api/transcription`)).json();
    const badLanguage = await json('PUT', '/api/transcription/settings', { language: 'xx' });
    check('transcription lists the models with pluses and minuses, the accurate one first and chosen, and refuses an unknown language',
      stt.models?.some((m) => m.id === 'whisper-large-v3-turbo') && stt.settings?.model && stt.speakers?.id === 'speaker-detection' && stt.speakers.size > 0 && !stt.models.some((m) => m.id === 'speaker-detection') && stt.settings.speakers === true && stt.models.every((m) => m.pros.length && m.cons.length && m.size > 0)
      && ['auto', 'en', 'ja'].includes(stt.settings.language) && badLanguage.status === 400,
      `models=${stt.models?.map((m) => m.id).join(',')} bad=${badLanguage.status}`);
    // Dictation into a text field: a WAV clip only, a catalog model only, a size limit; refused before any model runs.
    const dictate = (body, type, query = '') => fetch(`${base}/api/transcription/dictation${query}`, { method: 'POST', headers: { 'Content-Type': type }, body });
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0, 'ascii'); wavHeader.writeUInt32LE(36, 4); wavHeader.write('WAVEfmt ', 8, 'ascii'); wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20); wavHeader.writeUInt16LE(1, 22); wavHeader.writeUInt32LE(16000, 24); wavHeader.writeUInt32LE(32000, 28);
    wavHeader.writeUInt16LE(2, 32); wavHeader.writeUInt16LE(16, 34); wavHeader.write('data', 36, 'ascii');
    const dictationJson = await dictate(JSON.stringify({ audio: 'x' }), 'application/json');
    const dictationModel = await dictate(wavHeader, 'audio/wav', '?model=..%2F..%2Fetc');
    const dictationLarge = await dictate(Buffer.alloc(5 * 60 * 32000 + 2048), 'audio/wav');
    check('dictation takes only a WAV clip, a catalog model and at most five minutes',
      dictationJson.status === 400 && dictationModel.status === 400 && dictationLarge.status === 413,
      `json=${dictationJson.status} model=${dictationModel.status} large=${dictationLarge.status}`);
    // A failed activity scan must never offer a restart that may interrupt work.
    const runsDir = path.join(ws, '.situation-board', 'runs');
    const savedRuns = `${runsDir}.smoke-backup`;
    const hadRuns = fs.existsSync(runsDir);
    if (hadRuns) fs.renameSync(runsDir, savedRuns);
    try {
      fs.writeFileSync(runsDir, 'fictional damaged run directory');
      const update = await (await fetch(`${base}/api/app/update`)).json();
      check('updates fail closed when running activity cannot be read',
        update.can_install === false && /could not be checked/.test(update.busy ?? ''), JSON.stringify(update.busy));
    } finally {
      fs.rmSync(runsDir, { force: true });
      if (hadRuns) fs.renameSync(savedRuns, runsDir);
    }
    // Instruction updates: a list of changed app files; anything not listed is refused before a file is read.
    const instructionUpdates = await (await fetch(`${base}/api/app/instruction-updates`)).json();
    const compareOutside = await fetch(`${base}/api/app/instruction-updates/compare?path=${encodeURIComponent('../package.json')}`);
    const mergedOutside = await json('POST', '/api/app/instruction-updates/merged', { path: 'profile/executive-profile.md', mine_sha256: 'a'.repeat(64), app_sha256: 'b'.repeat(64), workspace: ws });
    // A comparison asked for another workspace (a tab left on one while another was opened) is refused.
    const compareElsewhere = await fetch(`${base}/api/app/instruction-updates/compare?path=AGENTS.md`, { headers: { 'X-GTD-Workspace': encodeURIComponent(path.join(tmp, 'another-workspace')) } });
    const mergedUnbound = await json('POST', '/api/app/instruction-updates/merged', { path: 'AGENTS.md', mine_sha256: 'a'.repeat(64), app_sha256: 'b'.repeat(64) });
    const replaceOutside = await json('POST', '/api/app/instruction-updates/use-app', { path: 'profile/executive-profile.md', mine_sha256: 'a'.repeat(64), app_sha256: 'b'.repeat(64), state: 'ready', workspace: ws });
    // A replace that does not say which workspace it was previewed in is refused before anything is read.
    const replaceUnbound = await json('POST', '/api/app/instruction-updates/use-app', { path: 'AGENTS.md', mine_sha256: 'a'.repeat(64), app_sha256: 'b'.repeat(64), state: 'ready' });
    check('instruction updates are listed, and a file the app does not ship is never compared, kept or replaced',
      Array.isArray(instructionUpdates) && compareOutside.status === 404 && mergedOutside.status === 404 && replaceOutside.status === 404
        && replaceUnbound.status === 409 && (await replaceUnbound.json()).details?.code === 'other_workspace'
        && mergedUnbound.status === 409 && (await mergedUnbound.json()).details?.code === 'other_workspace'
        && compareElsewhere.status === 409 && (await compareElsewhere.json()).details?.code === 'other_workspace',
      `list=${JSON.stringify(instructionUpdates).slice(0, 120)} compare=${compareOutside.status} merged=${mergedOutside.status} replace=${replaceOutside.status} unbound=${replaceUnbound.status}/${mergedUnbound.status} compareElsewhere=${compareElsewhere.status}`);
    // Recognize known voices (#287): off by default, nothing remembered, and nothing is remembered without the model
    // and a confirmed stakeholder name; requests that could reach a path are refused before anything is read.
    const voices = await (await fetch(`${base}/api/voiceprints`)).json();
    const remember = await json('POST', '/api/voiceprints', { source: { kind: 'queue', meeting: liveMeeting.id, file: 'missing.wav', transcript_sha256: 'a'.repeat(64) }, label: 'Speaker 1', consent: true });
    const badSource = await json('POST', '/api/voiceprints/suggestions/use', { source: { kind: 'queue', meeting: '../x', file: 'a.wav', transcript_sha256: 'a'.repeat(64) }, label: 'Speaker 1' });
    const badRef = await fetch(`${base}/api/voiceprints/..%2Fx`, { method: 'DELETE' });
    const badMoved = await json('POST', '/api/voiceprints/moved/not-a-key/relink');
    const oneVoice = await (await fetch(`${base}/api/voiceprints/STK-0001`)).json();
    const badSample = await fetch(`${base}/api/voiceprints/STK-0001/samples/not-a-key`, { method: 'DELETE' });
    const voicesAfter = fs.existsSync(path.join(home, '.gtd', 'voiceprints')) ? fs.readdirSync(path.join(home, '.gtd', 'voiceprints')) : [];
    check('known voices are off by default, list nothing, and refuse to remember or act without what they need',
      voices.setting === false && voices.enabled === false && Array.isArray(voices.prints) && voices.prints.length === 0 && voices.consent_version === 1
      && remember.status === 409 && badSource.status === 400 && badRef.status === 400 && badMoved.status === 400 && voicesAfter.length === 0
      && oneVoice.voice === null && Array.isArray(oneVoice.samples) && badSample.status === 400,
      `setting=${voices.setting} remember=${remember.status} source=${badSource.status} ref=${badRef.status} moved=${badMoved.status} dirs=${voicesAfter.length}`);
    // Voices to learn is its own route, not a person's voice, and lists nothing while recognition is off.
    const toLearn = await fetch(`${base}/api/voiceprints/to-learn`);
    const toLearnBody = await toLearn.json();
    check('Voices to learn answers on its own route and is empty while known voices are off',
      toLearn.status === 200 && toLearnBody.enabled === false && Array.isArray(toLearnBody.items) && toLearnBody.items.length === 0, `status=${toLearn.status}`);
    // Names on a reviewed meeting's original transcript (#517): a recording named in the queue goes through a digest
    // and its review; its speakers can still be named there, by recording, and the confirmed record stays as it was.
    {
      const { parseMarkdown, stringifyMarkdown } = require(path.join(root, 'dist/server/utils/markdown.js'));
      const { createHash } = await import('node:crypto');
      const editFront = (file, fn) => { const parsed = parseMarkdown(fs.readFileSync(file, 'utf-8')); fn(parsed.data); fs.writeFileSync(file, stringifyMarkdown(parsed.content, parsed.data)); };
      // One digest at a time: the standup's digest is closed first.
      const openDigest = (await (await fetch(`${base}/api/routines/meeting-digest`)).json()).open_digest;
      if (openDigest) {
        editFront(path.join(ws, 'context-updates', openDigest, 'update.md'), (d) => { d.status = 'in_review'; });
        await json('POST', `/api/context-updates/${openDigest}/close`);
      }
      await json('PUT', '/api/transcription/settings', { keep_recordings: true });
      await json('PUT', '/api/routines/system-cleanup', { meetings: { keep_text: true } });
      const talk = await (await json('POST', '/api/meeting-queue', { title: 'Fictional design review', meeting_date: '2026-10-31' })).json();
      const talkWav = Buffer.concat([Buffer.from(wavHead), Buffer.alloc(32000, 1)]);
      const talkText = '[00:00:00 → 00:00:05] Speaker 1\n  Fictional review words.\n\n[00:00:05 → 00:00:09] Speaker 2\n  More fictional words.\n';
      for (const [name, data] of [['talk.wav', talkWav], ['talk.transcript.md', Buffer.from(talkText)]]) {
        const form = new FormData();
        form.append('file', new Blob([data]), name);
        await fetch(`${base}/api/meeting-queue/${talk.id}/files`, { method: 'POST', body: form });
      }
      // As a finished transcription leaves it: the transcript, a name given in the queue, and where each speaks alone.
      const talkSha = createHash('sha256').update(talkText).digest('hex');
      editFront(path.join(ws, 'context-updates', 'meeting-queue', talk.id, 'meeting.md'), (d) => {
        d.files.find((f) => f.name === 'talk.wav').recording = {
          status: 'done', transcript: 'talk.transcript.md', transcript_sha256: talkSha, seconds: 9,
          speaker_names: { transcript_sha256: talkSha, names: [{ label: 'Speaker 2', name: 'Guest' }] },
          speaker_voices: { transcript_sha256: talkSha, voices: [{ label: 'Speaker 1', intervals: [[0.2, 0.9]], seconds: 0.7 }] },
        };
      });
      await json('POST', `/api/meeting-queue/${talk.id}/queue`);
      const talkDigest = (await (await json('POST', '/api/routines/meeting-digest/run')).json()).context_update;
      const talkUpdate = path.join(ws, 'context-updates', talkDigest ?? 'none', 'update.md');
      const handedOver = fs.existsSync(path.join(ws, 'context-updates', talkDigest ?? 'none', '.meeting-speakers.json'));
      editFront(talkUpdate, (d) => {
        d.status = 'in_review';
        d.meeting_records = [{ id: 'M-01', title: 'Fictional design review', meeting_date: '2026-10-31', meeting: talk.id, source: `${talk.id}-talk.transcript.md`, decisions: ['Fictional decision'] }];
      });
      const talkRevision = (await (await fetch(`${base}/api/context-updates/${talkDigest}`)).json()).meeting_records?.[0]?.revision;
      await json('PUT', `/api/context-updates/${talkDigest}/meeting-records`, { records: { 'M-01': { confirmation: 'confirmed', revision: talkRevision } } });
      const talkDone = await (await json('POST', `/api/context-updates/${talkDigest}/approve`)).json();
      await json('PUT', '/api/routines/system-cleanup', { meetings: { keep_text: null } });
      await json('PUT', '/api/transcription/settings', { keep_recordings: false });
      // What naming must never change: the record and its hash, the raw update.md, every file the update and the meeting's
      // v1 keep (bytes), the transcript's text, and search (the full results, and none for the name given only here).
      const filesOf = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((n) => fs.statSync(path.join(dir, n)).isFile()).sort()
        .map((n) => `${n}:${createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex')}`) : []);
      const recordState = async () => {
        const detail = await (await fetch(`${base}/api/meetings/${talk.id}`)).json();
        const hash = parseMarkdown(fs.readFileSync(talkUpdate, 'utf-8')).data.meeting_records?.[0]?.confirmed_hash;
        const text = await (await fetch(`${base}/api/meetings/${talk.id}/text/${talk.id}-talk.wav`)).text();
        const found = await (await fetch(`${base}/api/meetings/search?q=${encodeURIComponent('fictional review words')}`)).json();
        const byName = await (await fetch(`${base}/api/meetings/search?q=${encodeURIComponent('Rowan Vale')}`)).json();
        return {
          detail, byName: byName.results ?? null,
          same: JSON.stringify([detail.record?.revision, detail.record?.confirmation, hash, text, found, fs.readFileSync(talkUpdate, 'utf-8'),
            filesOf(path.join(ws, 'context-updates', talkDigest ?? 'none')), filesOf(path.join(ws, 'meetings', talk.id, 'v1'))]),
        };
      };
      const before = await recordState();
      const shown = before.detail.originals?.[0];
      const named = await json('PUT', `/api/meetings/${talk.id}/versions/v1/speakers`, { recording: shown?.recording, transcript_sha256: shown?.transcript_sha256, names: { 'Speaker 1': { name: 'Rowan Vale' } } });
      const namedBody = await named.json();
      const stale = await json('PUT', `/api/meetings/${talk.id}/versions/v1/speakers`, { recording: shown?.recording, transcript_sha256: 'f'.repeat(64), names: { 'Speaker 1': null } });
      const noRecording = await json('PUT', `/api/meetings/${talk.id}/versions/v1/speakers`, { transcript_sha256: shown?.transcript_sha256, names: { 'Speaker 1': null } });
      const badRecording = await json('PUT', `/api/meetings/${talk.id}/versions/v1/speakers`, { recording: '../meeting.json', transcript_sha256: shown?.transcript_sha256, names: {} });
      const badNames = await json('PUT', `/api/meetings/${talk.id}/versions/v1/speakers`, { recording: shown?.recording, transcript_sha256: shown?.transcript_sha256 });
      const offRemember = await json('POST', '/api/voiceprints', { source: { kind: 'folder', meeting: talk.id, version: 'v1', recording: shown?.recording, transcript_sha256: shown?.transcript_sha256 }, label: 'Speaker 1', consent: true, consent_ref: 'STK-0001' });
      const after = await recordState();
      const names = (d) => JSON.stringify(d.originals?.[0]?.names);
      check('a reviewed meeting\'s original transcript keeps its queue names and timings, and is named by recording without changing the record',
        talkDone.status === 'done' && handedOver && shown?.recording === 'talk.wav' && shown.file === `${talk.id}-talk.wav` && shown.shown === true && shown.audio_kept === true && shown.timings === true
        && JSON.stringify(shown.names) === '[{"label":"Speaker 2","name":"Guest"}]'
        && named.status === 200 && names(namedBody) === '[{"label":"Speaker 1","name":"Rowan Vale"},{"label":"Speaker 2","name":"Guest"}]' && names(after.detail) === names(namedBody)
        && stale.status === 409 && noRecording.status === 409 && badRecording.status === 400 && badNames.status === 400 && offRemember.status === 409
        && before.same === after.same && Array.isArray(after.byName) && after.byName.length === 0 && before.byName?.length === 0 && after.detail.record?.confirmation === 'confirmed'
        && !fs.existsSync(path.join(ws, 'context-updates', talkDigest ?? 'none', '.meeting-speakers.json')),
        `done=${talkDone.status} handed=${handedOver} shown=${JSON.stringify(shown)?.slice(0, 200)} named=${named.status} ${names(namedBody)} stale=${stale.status} none=${noRecording.status} bad=${badRecording.status} names=${badNames.status} byName=${JSON.stringify(after.byName)} remember=${offRemember.status} same=${before.same === after.same}`);
    }
    // A damaged moved voice is refused, never silently discarded by Use them here.
    const { createHash } = await import('node:crypto');
    const goneWorkspace = path.join(tmp, 'fictional-moved-workspace');
    const movedKey = createHash('sha256').update(goneWorkspace).digest('hex').slice(0, 32);
    const movedDir = path.join(home, '.gtd', 'voiceprints', movedKey);
    fs.mkdirSync(movedDir, { recursive: true });
    fs.writeFileSync(path.join(movedDir, 'binding.json'), JSON.stringify({ schema: 1, workspace: goneWorkspace, epoch: 0, created_at: new Date().toISOString() }));
    fs.writeFileSync(path.join(movedDir, 'STK-0001.json'), '{"unfinished":');
    const damagedMove = await json('POST', `/api/voiceprints/moved/${movedKey}/relink`);
    check('relink refuses damaged voices and preserves the original bytes', damagedMove.status === 409
      && fs.readFileSync(path.join(movedDir, 'STK-0001.json'), 'utf8') === '{"unfinished":');
    const forgetMoved = await fetch(`${base}/api/voiceprints/moved/${movedKey}`, { method: 'DELETE' });
    check('explicitly forgetting damaged moved voices still works', forgetMoved.status === 204 && !fs.existsSync(movedDir));
    // Device inbox: off by default, keys never returned and kept owner-only outside the workspace, a pairing code
    // turns it on, a wrong proof or an unpaired phone is refused, and turning it off stops listening.
    const devices = await (await fetch(`${base}/api/devices`)).json();
    const inboxState = path.join(home, '.gtd', 'device-inbox', 'state.json');
    const badEnabled = await json('PUT', '/api/devices/enabled', { enabled: 'yes' });
    const pairingResponse = await json('POST', '/api/devices/pairing');
    const pairing = await pairingResponse.json();
    const inbox = `http://127.0.0.1:${pairing.port}`;
    const wrongProof = await fetch(`${inbox}/v1/pair`, { method: 'POST', body: JSON.stringify({ phone_public: Buffer.alloc(32, 7).toString('base64'), phone_name: 'Test phone', proof: Buffer.alloc(32).toString('base64') }) });
    const unpaired = await fetch(`${inbox}/v1/offer`, { method: 'POST', headers: { 'X-Device': 'f'.repeat(32) }, body: 'x' });
    const listening = await (await fetch(`${base}/api/devices`)).json();
    const cancel = await fetch(`${base}/api/devices/pairing`, { method: 'DELETE' });
    const afterCancel = await fetch(`${inbox}/v1/pair`, { method: 'POST', body: '{}' });
    check('the inbox refuses pairing after its code is cancelled', afterCancel.status === 403);
    const forget = await (await fetch(`${base}/api/devices/${'0'.repeat(32)}`, { method: 'DELETE' })).json();
    const off = await (await json('PUT', '/api/devices/enabled', { enabled: false })).json();
    const afterOff = await fetch(`${inbox}/v1/offer`, { method: 'POST', body: 'x' }).then((r) => r.status, () => 'closed');
    check('the device inbox is off by default, pairs only with the code, and stops listening when turned off',
      devices.enabled === false && devices.listening === false && devices.devices.length === 0
      && (process.platform === 'win32' || (fs.statSync(inboxState).mode & 0o777) === 0o600)
      && !fs.existsSync(path.join(ws, '.gtd')) && !JSON.stringify([devices, listening, pairing]).includes('private')
      && badEnabled.status === 400 && pairingResponse.status === 201 && pairing.port > 0
      && Buffer.from(pairing.code, 'base64').length === 16 && Date.parse(pairing.expires_at) - Date.now() <= 5 * 60_000
      && wrongProof.status === 403 && unpaired.status === 401 && listening.enabled === true && listening.listening === true
      && cancel.status === 204 && forget.devices.length === 0 && off.enabled === false && off.listening === false && afterOff === 'closed',
      `bad=${badEnabled.status} pairing=${pairingResponse.status} proof=${wrongProof.status} unpaired=${unpaired.status} cancel=${cancel.status} off=${afterOff}`);
    const contextIds = (await (await fetch(`${base}/api/context`)).json()).map((n) => n.id);
    check('context updates never appear as context notes', !contextIds.some((id) => String(id).startsWith('CU-')));
  }

  // @-mentions in a task's Objective (picker, execution package, archived tasks, validation).
  const cands = await (await fetch(`${base}/api/mentions?q=`)).json();
  const kinds = new Set(cands.map((c) => c.type));
  check('the mention picker searches stakeholders, templates, context notes and tasks',
    ['stakeholder', 'template', 'context', 'task'].every((k) => kinds.has(k)), [...kinds].join(','));
  const put = (id, body) => fetch(`${base}/api/tasks/${id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json());
  const preview = async (id) => (await (await fetch(`${base}/api/tasks/${id}/execution-package/preview`)).json()).files
    .map((f) => f.path.split(path.sep).join('/'));
  const host = tasks.find((t) => t.status === 'in_review') ?? tasks.find((t) => t.id !== task.id && t.id !== reopened.id);
  const toArchive = tasks.find((t) => t.status === 'blocked' || (t.status === 'in_progress' && t.id !== host.id));
  const stk = cands.find((c) => c.type === 'stakeholder' && !(host.stakeholder_refs ?? []).includes(c.id));
  const before = await preview(host.id);
  await fetch(`${base}/api/tasks/${toArchive.id}/archive`, { method: 'POST' });
  const objective = `${host.body ?? ''}\n\nSee [@${stk.label}](${stk.href}), [@${toArchive.id}](/tasks/active/${toArchive.id}/task.md) `
    + `and again [@${stk.label}](${stk.href}).`;
  await put(host.id, { body: objective });
  const after = await preview(host.id);
  check('a mentioned stakeholder is added to the execution package', after.some((p) => p.endsWith(stk.href)), stk.href);
  check('a mentioned task still resolves after it was archived',
    after.some((p) => p.endsWith(`tasks/archive/${toArchive.id}/task.md`)));
  check('mentions only add files: everything from before is still in the package', before.every((p) => after.includes(p)));
  check('the execution package has no duplicate files', new Set(after).size === after.length);
  await put(host.id, { body: `${objective} Also [@Gone](/context/company/does-not-exist/note.md).` });
  const issues2 = await (await fetch(`${base}/api/workspace/validate`)).json();
  check('a broken mention is reported as a validation warning (not an error)',
    issues2.some((i) => i.rule === 'broken_mention' && i.level === 'warning') && !issues2.some((i) => i.level === 'error'),
    JSON.stringify(issues2.filter((i) => i.level !== 'info').slice(0, 3)));

  const resolve = async (href) => (await (await fetch(`${base}/api/mentions/resolve?href=${encodeURIComponent(href)}`)).json()).exists;
  check('mention chips can tell an existing file from a deleted one',
    (await resolve(stk.href)) === true && (await resolve('/context/company/does-not-exist/note.md')) === false);

  // Deletions of different entity types share the reservation file and must preserve both entries.
  {
    const create = async (type, name) => (await (await fetch(`${base}/api/stakeholders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, name }),
    })).json());
    const person = await create('people', 'Smoke reservation person');
    const team = await create('groups', 'Smoke reservation team');
    const removed = await Promise.all([person, team].map((item) => fetch(`${base}/api/stakeholders/${item.id}`, { method: 'DELETE' })));
    const nextPerson = await create('people', 'Smoke next person');
    const nextTeam = await create('groups', 'Smoke next team');
    check('concurrent deletions preserve both stakeholder ID reservations',
      removed.every((r) => r.ok) && nextPerson.id !== person.id && nextTeam.id !== team.id);
  }

  // A stakeholder save writes only stakeholder fields: request-only fields never reach the file or the response,
  // and a key an agent added to the file stays.
  {
    const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const temp = await (await send('POST', '/api/stakeholders', { name: 'Smoke Fields', role: 'Analyst' })).json();
    const file = path.join(ws, 'stakeholders', 'people', `${temp.id.toLowerCase()}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^---\n/, '---\nsource_note: added by an agent\n'));
    const res = await send('PUT', `/api/stakeholders/${temp.id}`, {
      role: 'Lead analyst', version: 'a'.repeat(64), expected_version: 'b'.repeat(64), expected_updated_at: '2026-01-01T00:00:00.000Z',
    });
    const body = await res.json();
    const text = fs.readFileSync(file, 'utf8');
    const requestOnly = ['version', 'expected_version', 'expected_updated_at'];
    check('a stakeholder save writes only stakeholder fields and keeps keys already in the file',
      res.ok && body.role === 'Lead analyst' && requestOnly.every((k) => !(k in body) && !new RegExp(`^${k}:`, 'm').test(text))
        && /^source_note: added by an agent$/m.test(text),
      JSON.stringify({ status: res.status, keys: Object.keys(body) }));
    await fetch(`${base}/api/stakeholders/${temp.id}`, { method: 'DELETE' });
  }

  // Clearing a stakeholder's email and notes in the edit form sends them empty, and that removes them.
  {
    const send = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const temp = await (await send('POST', '/api/stakeholders', { name: 'Smoke Clear', email: 'smoke.clear@example.test', notes: 'Smoke note.' })).json();
    const cleared = await send('PUT', `/api/stakeholders/${temp.id}`, { name: 'Smoke Clear', email: '', notes: '' });
    const after = await (await fetch(`${base}/api/stakeholders/${temp.id}`)).json();
    check('clearing a stakeholder email and notes removes them',
      cleared.ok && after.email === undefined && after.notes === undefined, JSON.stringify({ email: after.email, notes: after.notes }));
    await fetch(`${base}/api/stakeholders/${temp.id}`, { method: 'DELETE' });
  }

  // Org charts: titles survive every save, new unknown ids are rejected, 1.1 only when needed.
  {
    const json = (method, url, body) => fetch(`${base}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    const people = (await (await fetch(`${base}/api/stakeholders`)).json()).filter((p) => p.id.startsWith('STK-'));
    const [p1, p2, p3] = people.map((p) => p.id);
    const temp = await (await json('POST', '/api/stakeholders', { name: 'Smoke Temp', role: 'Temporary' })).json();
    const chartRes = await json('POST', '/api/org-charts', {
      name: 'Smoke chart', organization: 'Smoke Org',
      members: [{ ref: p1 }, { ref: p2, reports_to: p1, title: 'Chief of Smoke' }, { ref: temp.id, reports_to: p2 }, { ref: p3, reports_to: temp.id, title: 'Analyst' }],
    });
    const smokeChart = await chartRes.json();
    const chartFile = () => fs.readFileSync(path.join(ws, 'stakeholders', 'org-charts', `${smokeChart.id.toLowerCase()}.md`), 'utf8');
    check('an org chart with titles is created and written as schema 1.1',
      chartRes.status === 201 && /schema_version: ['"]?1\.1/.test(chartFile()) && /title: Chief of Smoke/.test(chartFile()));
    const movedRes = await json('PUT', `/api/org-charts/${smokeChart.id}`, {
      members: smokeChart.members.map((m) => (m.ref === p2 ? { ...m, reports_to: undefined } : m)),
    });
    const moved = await movedRes.json();
    check('moving someone keeps their title', moved.members.find((m) => m.ref === p2)?.title === 'Chief of Smoke' && !moved.members.find((m) => m.ref === p2).reports_to);
    const positions = await (await fetch(`${base}/api/org-charts?stakeholder=${p3}`)).json();
    const pos = positions.find((x) => x.chart.id === smokeChart.id);
    check('the position API returns the title in this chart', pos?.title === 'Analyst', JSON.stringify(pos ?? null));
    await fetch(`${base}/api/stakeholders/${temp.id}`, { method: 'DELETE' });
    const afterDelete = await (await fetch(`${base}/api/org-charts/${smokeChart.id}`)).json();
    const p3m = afterDelete.members.find((m) => m.ref === p3);
    check('deleting a stakeholder moves their reports up and keeps the reports\' titles',
      p3m?.reports_to === p2 && p3m?.title === 'Analyst', JSON.stringify(p3m ?? null));
    const unknown = await json('PUT', `/api/org-charts/${smokeChart.id}`, { members: [...afterDelete.members, { ref: 'STK-9999' }] });
    check('adding an unknown stakeholder id to a chart is rejected', unknown.status === 400);
    fs.writeFileSync(path.join(ws, 'stakeholders', 'org-charts', `${smokeChart.id.toLowerCase()}.md`),
      chartFile().replace(/members:\n/, 'members:\n  - ref: STK-9998\n'));
    const stale = await (await fetch(`${base}/api/org-charts/${smokeChart.id}`)).json();
    const staleSave = await json('PUT', `/api/org-charts/${smokeChart.id}`, { members: stale.members.map((m) => (m.ref === p3 ? { ...m, title: 'Senior Analyst' } : m)) });
    check('a chart that already lists a missing stakeholder can still be edited', staleSave.status === 200, `status=${staleSave.status}`);
    fs.writeFileSync(path.join(ws, 'stakeholders', 'org-charts', `${smokeChart.id.toLowerCase()}.md`),
      chartFile().replace(/^---\n/, '---\nsource_note: context/organization/smoke/note.md\n'));
    const keptKey = await json('PUT', `/api/org-charts/${smokeChart.id}`, { description: 'Smoke chart, edited' });
    check('saving a chart keeps a front-matter key the app does not know',
      keptKey.status === 200 && /source_note: context\/organization\/smoke\/note\.md/.test(chartFile()), `status=${keptKey.status}`);
    const plain = await (await json('POST', '/api/org-charts', { name: 'Plain chart', members: [{ ref: p1 }, { ref: p2, reports_to: p1 }] })).json();
    // Units: membership containers; reporting lines are untouched.
    const unitTemp = await (await json('POST', '/api/stakeholders', { name: 'Smoke Head', role: 'Head' })).json();
    check('a deleted stakeholder\'s id is not given to the next new person', unitTemp.id !== temp.id, `${temp.id} -> ${unitTemp.id}`);
    const uChart = await (await json('POST', '/api/org-charts', {
      name: 'Unit chart',
      members: [{ ref: p1, unit: 'U-1' }, { ref: unitTemp.id, reports_to: p1, unit: 'U-2' }, { ref: p2, reports_to: unitTemp.id, unit: 'U-2' }, { ref: p3, reports_to: p1, unit: 'U-9' }],
      units: [{ id: 'U-1', name: 'Operations', head: p1 }, { id: 'U-2', name: 'Logistics', parent: 'U-1', head: unitTemp.id }, { name: 'Unnamed id' }, { id: 'U-3', name: 'Ghost', head: 'STK-9999' }],
    })).json();
    const uFile = () => fs.readFileSync(path.join(ws, 'stakeholders', 'org-charts', `${uChart.id.toLowerCase()}.md`), 'utf8');
    check('a chart with units is written as schema 1.1 with its units',
      /schema_version: ['"]?1\.1/.test(uFile()) && /name: Logistics/.test(uFile()) && uChart.units?.length === 4, JSON.stringify(uChart.units));
    check('a unit without an id gets the next free one', uChart.units?.find((u) => u.name === 'Unnamed id')?.id === 'U-4');
    check('a member in an unknown unit is kept, without the unit', uChart.members.find((m) => m.ref === p3) && !uChart.members.find((m) => m.ref === p3).unit);
    check('a unit head who is not in the chart is dropped', !uChart.units.find((u) => u.id === 'U-3').head);
    const uLoop = await json('PUT', `/api/org-charts/${uChart.id}`, { units: [{ id: 'U-1', name: 'A', parent: 'U-2' }, { id: 'U-2', name: 'B', parent: 'U-1' }] });
    check('units nested in a loop are rejected', uLoop.status === 400);
    const uPos = (await (await fetch(`${base}/api/org-charts?stakeholder=${p2}`)).json()).find((x) => x.chart.id === uChart.id);
    check('the position API returns the unit path and head',
      uPos?.unit?.path?.join('/') === 'Operations/Logistics' && uPos.unit.head?.id === unitTemp.id && uPos.manager?.id === unitTemp.id, JSON.stringify(uPos?.unit ?? null));
    const headPos = (await (await fetch(`${base}/api/org-charts?stakeholder=${p1}`)).json()).find((x) => x.chart.id === uChart.id);
    check('the position API lists the units someone leads', headPos?.head_of?.map((u) => u.name).join(',') === 'Operations');
    await fetch(`${base}/api/stakeholders/${unitTemp.id}`, { method: 'DELETE' });
    const uAfter = await (await fetch(`${base}/api/org-charts/${uChart.id}`)).json();
    check('deleting a unit head keeps the unit without a head, and their reports move up with their unit',
      uAfter.units.find((u) => u.id === 'U-2') && !uAfter.units.find((u) => u.id === 'U-2').head
      && uAfter.members.find((m) => m.ref === p2)?.reports_to === p1 && uAfter.members.find((m) => m.ref === p2)?.unit === 'U-2');
    const titleOnly = await (await json('PUT', `/api/org-charts/${uChart.id}`, { members: uAfter.members.map((m) => (m.ref === p2 ? { ...m, title: 'Coordinator' } : m)) })).json();
    check('saving members only keeps the units', titleOnly.units?.length === 4 && titleOnly.members.find((m) => m.ref === p2)?.unit === 'U-2');

    // Placeholders: chart-local people (P-n) who can manage, lead a unit and be swapped for a stakeholder later.
    const phRes = await json('POST', '/api/org-charts', {
      name: 'Placeholder chart',
      members: [{ ref: p1 }, { ref: 'P-1', name: 'Head of Sales (vacant)', title: 'Head of Sales', reports_to: p1, unit: 'U-1' },
        { ref: p2, reports_to: 'P-1', name: 'ignored for stakeholders' }, { ref: 'P-2', reports_to: 'P-1' }],
      units: [{ id: 'U-1', name: 'Sales', head: 'P-1' }],
    });
    const phChart = await phRes.json();
    const phFile = fs.readFileSync(path.join(ws, 'stakeholders', 'org-charts', `${phChart.id.toLowerCase()}.md`), 'utf8');
    check('a chart with placeholders is accepted and written as schema 1.1',
      phRes.status === 201 && /schema_version: ['"]?1\.1/.test(phFile) && /name: Head of Sales \(vacant\)/.test(phFile), `status=${phRes.status}`);
    check('a placeholder can lead a unit and manage people', phChart.units?.[0]?.head === 'P-1' && phChart.members.find((m) => m.ref === p2)?.reports_to === 'P-1');
    check('a placeholder without a name gets a default one; stakeholders never get a name field',
      phChart.members.find((m) => m.ref === 'P-2')?.name === 'Unnamed placeholder' && !('name' in phChart.members.find((m) => m.ref === p2)));
    const phPos = (await (await fetch(`${base}/api/org-charts?stakeholder=${p2}`)).json()).find((x) => x.chart.id === phChart.id);
    check('the position API marks a placeholder manager', phPos?.manager?.placeholder === true && phPos.manager.name === 'Head of Sales (vacant)'
      && phPos.manager.role === 'Head of Sales', JSON.stringify(phPos?.manager ?? null));
    const phIssues = await (await fetch(`${base}/api/workspace/validate`)).json();
    check('validation does not report placeholders as unknown stakeholders', !phIssues.some((i) => /P-\d/.test(i.message ?? '')),
      JSON.stringify(phIssues.filter((i) => /P-\d/.test(i.message ?? ''))));
    const swapped = await json('PUT', `/api/org-charts/${phChart.id}`, {
      members: phChart.members.map((m) => (m.ref === 'P-1' ? { ref: p3, reports_to: p1, unit: 'U-1', title: 'Head of Sales' } : m.reports_to === 'P-1' ? { ...m, reports_to: p3 } : m)),
      units: [{ id: 'U-1', name: 'Sales', head: p3 }],
    });
    const swappedChart = await swapped.json();
    check('a placeholder can be swapped for a stakeholder', swapped.status === 200 && swappedChart.members.find((m) => m.ref === p2)?.reports_to === p3
      && swappedChart.units[0].head === p3 && !swappedChart.members.some((m) => m.ref === 'P-1'));

    check('a chart without titles is still written as schema 1.0',
      /schema_version: ['"]?1\.0/.test(fs.readFileSync(path.join(ws, 'stakeholders', 'org-charts', `${plain.id.toLowerCase()}.md`), 'utf8')));
  }

  // Git integration: the dashboard can show status, stage and commit in a workspace repo.
  const git = (...args) => execFileSync('git', ['-C', ws, ...args], { env, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'Smoke Test');
  git('config', 'user.email', 'smoke@example.com');
  git('config', 'commit.gpgsign', 'false');
  const post = (url, body) => fetch(`${base}${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  // Files written by hand or by an agent, and wrongly typed requests, never take a list down (0.14 review).
  {
    const json = (method, url, body) => fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const loose = path.join(ws, 'stakeholders', 'people', 'stk-0990.md');
    fs.writeFileSync(loose, '---\nid: STK-0990\nrole: Advisor\ntags: finance\n---\n');
    const people = await fetch(`${base}/api/stakeholders`);
    const listed = people.ok ? (await people.json()).find((s) => s.id === 'STK-0990') : null;
    check('a stakeholder file without a name is listed under its id', listed?.name === 'STK-0990' && listed.tags[0] === 'finance', `status=${people.status}`);
    fs.rmSync(loose);
    const unknownCategory = await fetch(`${base}/api/context?category=made-by-a-read`);
    check('an unknown context category is refused and makes no folder', unknownCategory.status === 400 && !fs.existsSync(path.join(ws, 'context', 'made-by-a-read')), `status=${unknownCategory.status}`);
    const made = await (await json('POST', '/api/tasks', { title: 'Loose input check', due_date: '2026-11-20' })).json();
    const cleared = await json('PUT', `/api/tasks/${made.id}`, { due_date: null });
    check('clearing a due date removes it from task.md', cleared.ok && !/due_date/.test(fs.readFileSync(path.join(ws, 'tasks', 'active', made.id, 'task.md'), 'utf8')), `status=${cleared.status}`);
    const badStatus = await json('PUT', `/api/tasks/${made.id}`, { status: 'flying' });
    const badNotes = await json('PUT', `/api/tasks/${made.id}`, { title: 42 });
    check('a status the board does not know and a title that is not text are refused', badStatus.status === 400 && badNotes.status === 400, `status=${badStatus.status} title=${badNotes.status}`);
    await json('DELETE', `/api/tasks/${made.id}`);
  }
  const status = await (await fetch(`${base}/api/workspace/git/status`)).json();
  check('git status sees the workspace files', status.is_repo === true && status.untracked.length > 0,
    `is_repo=${status.is_repo} untracked=${status.untracked?.length}`);
  check('git stage works', (await post('/api/workspace/git/stage', { file: 'README.md' })).ok);
  check('git commit works', (await post('/api/workspace/git/commit', { message: 'Smoke test commit' })).ok);
  const log = await (await fetch(`${base}/api/workspace/git/log`)).json();
  check('git log shows the commit', log[0]?.message === 'Smoke test commit', `log=${JSON.stringify(log[0] ?? null)}`);
  fs.appendFileSync(path.join(ws, 'README.md'), 'One more fictional line.\n');
  const diff = await (await fetch(`${base}/api/workspace/git/diff?file=README.md`)).json();
  check('git diff names the file and counts its lines', JSON.stringify(diff.files) === '["README.md"]'
    && JSON.stringify(diff.stats) === '{"insertions":1,"deletions":0,"files_changed":1}', JSON.stringify({ files: diff.files, stats: diff.stats }));
} catch (err) {
  check('smoke test ran to the end', false, `${err}${err?.cause ? ` (cause: ${err.cause.code ?? ''} ${err.cause.message ?? err.cause})` : ''}`);
} finally {
  await closeTestWorkspace(server, tmp);
}

if (failures) {
  console.error(`\n${failures} check(s) failed. Server log:\n${serverLog}`);
  process.exit(1);
}
console.log('\nALL PASS');
