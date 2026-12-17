import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { assistantLaunch, requestTarget, windowsTerminalLaunch, workspaceAssistants } from '../src/routes/workspace';
import { promptArgs } from '../src/utils/assistantCommand';
import { parseAssistantRequest, requestText } from '../src/utils/assistantRequest';

const none = () => null;

test('each assistant opens with its own program, never one named by the request', () => {
  assert.deepEqual(assistantLaunch('claude-code', none), { via: 'terminal', program: 'claude' });
  assert.deepEqual(assistantLaunch('codex', none), { via: 'terminal', program: 'codex' });
});

test('Copilot opens in a terminal with its CLI, otherwise in VS Code', () => {
  assert.deepEqual(assistantLaunch('copilot', (c) => (c === 'copilot' ? '/usr/local/bin/copilot' : null)), { via: 'terminal', program: 'copilot' });
  assert.deepEqual(assistantLaunch('copilot', (c) => (c === 'code' ? '/usr/local/bin/code' : null)), { via: 'editor', program: '/usr/local/bin/code' });
  assert.deepEqual(assistantLaunch('copilot', none, 'darwin'), { via: 'editor', program: null }, 'the VS Code app on macOS');
  assert.deepEqual(assistantLaunch('copilot', none, 'linux'), { via: 'terminal', program: 'copilot' });
});

test('the workspace assistants come from its instruction files, Claude Code when it has none', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-assistants-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  assert.deepEqual(workspaceAssistants(dir), ['claude-code']);
  await fsp.writeFile(path.join(dir, 'AGENTS.md'), '# Fictional\n');
  assert.deepEqual(workspaceAssistants(dir), ['codex']);
  await fsp.mkdir(path.join(dir, '.github'));
  await fsp.writeFile(path.join(dir, '.github', 'copilot-instructions.md'), '# Fictional\n');
  await fsp.writeFile(path.join(dir, 'CLAUDE.md'), '# Fictional\n');
  assert.deepEqual(workspaceAssistants(dir), ['claude-code', 'codex', 'copilot']);
});

test('a request to start with is checked: a known kind and an ID of the shape it takes, nothing else', () => {
  assert.deepEqual(parseAssistantRequest({ request: 'task', id: 'TASK-2026-0001' }), { request: 'task', id: 'TASK-2026-0001' });
  assert.deepEqual(parseAssistantRequest({ request: 'analyze', id: 'CU-2026-0001' }), { request: 'analyze', id: 'CU-2026-0001' });
  assert.deepEqual(parseAssistantRequest({ request: 'apply', id: 'CU-2026-0001' }), { request: 'apply', id: 'CU-2026-0001' });
  for (const bad of [
    null, 'task', [], {}, { request: 'task' }, { request: 'deploy', id: 'TASK-2026-0001' },
    { request: 'task', id: 'CU-2026-0001' }, { request: 'analyze', id: 'TASK-2026-0001' },
    { request: 'task', id: 'TASK-2026-0001; rm -rf ~' }, { request: 'task', id: "TASK-2026-0001' && echo x '" },
    { request: 'task', id: 'TASK-2026-0001\n' }, { request: 'task', id: 42 },
  ]) assert.equal(parseAssistantRequest(bad), null, JSON.stringify(bad));
});

test('each assistant starts with the request sent: Claude Code and Codex as their prompt, Copilot after -i, VS Code never', () => {
  assert.deepEqual(promptArgs('claude', requestText('claude-code', 'task', 'TASK-2026-0001')), ['/gtd-task TASK-2026-0001']);
  assert.deepEqual(promptArgs('codex', requestText('codex', 'analyze', 'CU-2026-0001')), ['Analyze context update CU-2026-0001']);
  assert.deepEqual(promptArgs('copilot', requestText('copilot', 'apply', 'CU-2026-0001')), ['-i', 'Apply context update CU-2026-0001']);
  assert.deepEqual(promptArgs('code', 'Execute task TASK-2026-0001'), []);
  assert.deepEqual(promptArgs('claude', undefined), [], 'without a request it opens as before');
});

test('on Windows the request goes to the new window as its own arguments, the path as the working directory', () => {
  const launch = windowsTerminalLaunch('C:\\Fictional & 100%', 'copilot', ['-i', 'Execute task TASK-2026-0001']);
  assert.deepEqual(launch.args, ['/c', 'start', '', 'cmd', '/k', 'copilot', '-i', 'Execute task TASK-2026-0001']);
  assert.equal(launch.options.cwd, 'C:\\Fictional & 100%');
});

test('a request starts only for an active task or a context update the workspace holds', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-targets-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  assert.equal(await requestTarget(dir, 'task', 'TASK-2026-0001'), null, 'a workspace with no tasks folder');
  await fsp.mkdir(path.join(dir, 'tasks', 'active', 'TASK-2026-0001'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'tasks', 'archive', 'TASK-2026-0002'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'context-updates', 'CU-2026-0001'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'context-updates', 'CU-2026-0002'), 'a file, not an update folder');
  assert.equal(await requestTarget(dir, 'task', 'TASK-2026-0001'), 'TASK-2026-0001');
  assert.equal(await requestTarget(dir, 'task', 'TASK-2026-0002'), null, 'an archived task is not run');
  assert.equal(await requestTarget(dir, 'analyze', 'CU-2026-0001'), 'CU-2026-0001');
  assert.equal(await requestTarget(dir, 'apply', 'CU-2026-0002'), null);
  assert.equal(await requestTarget(dir, 'analyze', 'CU-2026-0009'), null);
});

test('team review requests take a task and a deliverable, and open in Claude Code with the skill', () => {
  assert.deepEqual(parseAssistantRequest({ request: 'review-open', id: 'TASK-2026-0001 DEL-01' }), { request: 'review-open', id: 'TASK-2026-0001 DEL-01' });
  assert.deepEqual(parseAssistantRequest({ request: 'review-pull', id: 'TASK-2026-0001 DEL-100' }), { request: 'review-pull', id: 'TASK-2026-0001 DEL-100' });
  assert.deepEqual(parseAssistantRequest({ request: 'review-open', id: 'TASK-2026-0001 D1' }), { request: 'review-open', id: 'TASK-2026-0001 D1' });
  for (const id of ['TASK-2026-0001', 'TASK-2026-0001  DEL-01', 'TASK-2026-0001 DEL-01; rm', 'TASK-2026-0001/DEL-01', 'DEL-01 TASK-2026-0001', 'TASK-2026-0001 ../x', 'TASK-2026-0001 -x']) {
    assert.equal(parseAssistantRequest({ request: 'review-open', id }), null, id);
  }
  assert.deepEqual(promptArgs('claude', requestText('claude-code', 'review-open', 'TASK-2026-0001 DEL-01')), ['/gtd-brainstorm open TASK-2026-0001 DEL-01']);
  assert.deepEqual(promptArgs('claude', requestText('claude-code', 'review-pull', 'TASK-2026-0001 DEL-01')), ['/gtd-brainstorm pull TASK-2026-0001 DEL-01']);
});

test('a team review request starts only for a review in the state it needs', async (t) => {
  const { deck } = await import('./helpers/pptxFixture');
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-targets-')));
  const previous = process.env.ESB_WORKSPACE_PATH;
  process.env.ESB_WORKSPACE_PATH = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.ESB_WORKSPACE_PATH;
    else process.env.ESB_WORKSPACE_PATH = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const taskDir = path.join(dir, 'tasks', 'active', 'TASK-2026-0001');
  await fsp.mkdir(path.join(taskDir, 'deliverables'), { recursive: true });
  await fsp.writeFile(path.join(taskDir, 'deliverables', 'deck.pptx'), deck([{ tree: '' }]));
  await fsp.writeFile(path.join(taskDir, 'task.md'), `---\nschema_version: '1.0'\nid: TASK-2026-0001\ntitle: Deck\nstatus: in_review\npriority: medium\ncreated_at: '2026-12-01T00:00:00.000Z'\nupdated_at: '2026-12-01T00:00:00.000Z'\ndeliverables:\n  - id: DEL-01\n    status: complete\n    file_path: tasks/active/TASK-2026-0001/deliverables/deck.pptx\n---\n`);
  const { reviewTarget } = await import('../src/routes/workspace');
  const { openTeamReview, activeTeamReviews } = await import('../src/services/teamReviewService');
  assert.deepEqual(await reviewTarget(dir, 'review-open', 'TASK-2026-0009 DEL-01'), { status: 404, error: 'No active task with this ID in the open workspace.' });
  assert.equal((await reviewTarget(dir, 'review-open', 'TASK-2026-0001 DEL-01')).error, 'Prepare the deck for team review first.');
  assert.equal((await reviewTarget(dir, 'review-open', 'TASK-2026-0001 DEL-09')).status, 404);
  assert.deepEqual(await activeTeamReviews(), []);
  const { review } = await openTeamReview('TASK-2026-0001', 'DEL-01');
  assert.deepEqual(await reviewTarget(dir, 'review-open', 'TASK-2026-0001 DEL-01'), { target: 'TASK-2026-0001 DEL-01' });
  assert.equal((await reviewTarget(dir, 'review-pull', 'TASK-2026-0001 DEL-01')).error, 'This deck has no team review to bring feedback back from yet.');
  assert.deepEqual(await activeTeamReviews(), [{ task: 'TASK-2026-0001', deliverable: 'DEL-01', status: 'converted' }]);
  const record = path.join(dir, review.folder, 'brainstorm.md');
  await fsp.writeFile(record, (await fsp.readFile(record, 'utf-8')).replace('status: converted', "status: open\nartifact_url: https://claude.ai/artifact/WX1VxHswvAGYdW32\nartifact_slug: 0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f\nbaseline_version: 'v1'"));
  assert.equal((await reviewTarget(dir, 'review-open', 'TASK-2026-0001 DEL-01')).error, 'This deck is already in team review.');
  assert.deepEqual(await reviewTarget(dir, 'review-pull', 'TASK-2026-0001 DEL-01'), { target: 'TASK-2026-0001 DEL-01' });

  // The deck changed or went missing after it was prepared: refused with the reason, whatever the record says.
  const deckFile = path.join(taskDir, 'deliverables', 'deck.pptx');
  await fsp.rm(deckFile);
  assert.deepEqual(await reviewTarget(dir, 'review-pull', 'TASK-2026-0001 DEL-01'), { status: 409, error: 'The deck file is missing.' });
  await fsp.writeFile(deckFile, deck([{ tree: '' }, { tree: '' }]));
  await fsp.writeFile(record, (await fsp.readFile(record, 'utf-8')).replace('status: open', 'status: converted'));
  assert.equal((await reviewTarget(dir, 'review-open', 'TASK-2026-0001 DEL-01')).error, 'The deck changed since it was prepared. Prepare it for team review again.');

  // The board: a closed newer round hides an older open one; a deliverable no longer on the task is not shown.
  await fsp.writeFile(record, (await fsp.readFile(record, 'utf-8')).replace('status: converted', 'status: open'));
  assert.deepEqual(await activeTeamReviews(), [{ task: 'TASK-2026-0001', deliverable: 'DEL-01', status: 'open' }]);
  const newer = path.join(taskDir, 'brainstorm', 'deck_261231');
  await fsp.mkdir(newer);
  await fsp.writeFile(path.join(newer, 'brainstorm.md'), "---\ntype: team-review\ntask: TASK-2026-0001\ndeliverable: DEL-01\nstatus: closed\nconverted_at: '2099-01-01T00:00:00.000Z'\n---\n");
  assert.deepEqual(await activeTeamReviews(), []);
  await fsp.rm(newer, { recursive: true });
  const taskFile = path.join(taskDir, 'task.md');
  await fsp.writeFile(taskFile, (await fsp.readFile(taskFile, 'utf-8')).replace('id: DEL-01', 'id: DEL-02'));
  assert.deepEqual(await activeTeamReviews(), [], 'a deliverable no longer on the task');
});

test('team review needs a workspace really set up for Claude Code, not only defaulted to it', async (t) => {
  const { hasClaudeCode } = await import('../src/routes/workspace');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gtd-review-claude-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  assert.equal(hasClaudeCode(dir), false, 'no assistant files: defaulted to Claude Code, but not set up for it');
  await fsp.writeFile(path.join(dir, 'AGENTS.md'), '# Fictional\n');
  assert.equal(hasClaudeCode(dir), false, 'Codex only');
  await fsp.writeFile(path.join(dir, 'CLAUDE.md'), '# Fictional\n');
  assert.equal(hasClaudeCode(dir), true, 'Claude Code beside Codex');
});
