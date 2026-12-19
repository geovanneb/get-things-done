import { cleanup, click, fakeFetch, render, settle } from '@/test/dom';
import React from 'react';
import { AppProvider, useAppDispatch, useAppState } from '@/store';
import { ConfirmProvider } from '@/components/common/ConfirmDialog';
import type { WorkspaceConfig } from '@/types';
import { TaskRunProvider, useTaskRun, type TaskRunContextValue } from './TaskRunContext';

/**
 * The shared run state of a task page (#585 part 6) with a fake server whose answers the test holds back:
 * a confirmation does not outlive the page, a read begun before a start never re-enables Start, and a line that
 * could not be read is a failed check, not an empty line.
 */

const fail = (message: string) => { throw new Error(message); };
const TASK = 'TASK-2026-0001';
const task = { id: TASK, title: 'Fictional plan', deliverables: [{ id: 'DEL-01', status: 'pending' as const, template_ref: 'plain-text', format: 'md' }], updated_at: '2026-01-01T00:00:00Z', file_revision: 'rev1' };
const idle = { run: null, eligible: { ok: true } };
const emptyLine = { where: 'none', generation: 0, paused: false, paused_reason: null, items: [] };
const runner = { id: 'claude-code', label: 'Claude Code', installed: true, logged_in: true, trusted: true, problems: [], account: { email: 'someone@example.com', organization: null, plan: null }, account_fingerprint: 'acct' };

type Held = { path: string; method: string; resolve: (r?: Response) => void };
/** A server whose answers wait until the test lets them go (`hold`), or answer at once. */
function server() {
  const held: Held[] = [];
  const calls: Array<{ method: string; path: string }> = [];
  const state = { hold: false, queueFails: false, run: idle as unknown };
  fakeFetch({});
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const answer = (path: string, method: string): Response => {
    if (path.startsWith('/api/runner')) return json(runner);
    if (path.startsWith('/api/outputs/templates')) return json([{ id: 'plain-text', name: 'Plain text', format: 'md' }]);
    if (path === `/api/tasks/${TASK}/run` && method === 'GET') return json(state.run);
    if (path === `/api/tasks/${TASK}/run` && method === 'POST') { state.run = { run: { task_id: TASK, run_id: 'r1', status: 'running', started_at: '2026-01-01T00:00:01Z', ended_at: null, local: true }, eligible: { ok: false, code: 'owned' } }; return json({ ok: true }); }
    if (path === '/api/task-queue' && method === 'GET') return state.queueFails ? new Response('down', { status: 500 }) : json(emptyLine);
    return new Response('Not found', { status: 404 });
  };
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path });
    if (state.hold && method === 'GET' && path.startsWith(`/api/tasks/${TASK}/run`)) {
      // Answered later with what the server says at the time of the request.
      const snapshot = answer(path, method);
      return new Promise<Response>((resolve) => held.push({ path, method, resolve: (r) => resolve(r ?? snapshot) }));
    }
    return answer(path, method);
  };
  globalThis.fetch = fake as typeof fetch;
  window.fetch = fake as typeof fetch;
  return { held, calls, state, posts: () => calls.filter((c) => c.method === 'POST' && c.path === `/api/tasks/${TASK}/run`).length };
}

const probe: { ctx: TaskRunContextValue | null } = { ctx: null };
function Probe() { probe.ctx = useTaskRun(); return null; }
const ctx = (): TaskRunContextValue => probe.ctx ?? fail('no run state');
function InWorkspace({ children }: { children: React.ReactNode }) {
  const dispatch = useAppDispatch();
  const { workspace } = useAppState();
  React.useEffect(() => { dispatch({ type: 'SET_WORKSPACE', payload: { name: 'Demo', path: '/ws' } as WorkspaceConfig }); }, [dispatch]);
  return workspace ? <>{children}</> : null;
}
const page = (show: boolean) => (
  <AppProvider><ConfirmProvider><InWorkspace>
    {show && <TaskRunProvider task={task} dirty={false} onChanged={() => {}}><Probe /></TaskRunProvider>}
  </InWorkspace></ConfirmProvider></AppProvider>
);
const confirmButton = () => [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find((b) => b.textContent?.includes('Start task')) ?? null;

// 1. A confirmation does not outlive the page: leaving the task closes it, and nothing is started.
{
  const s = server();
  const view = await render(page(true));
  await settle(); await settle();
  if (!ctx()?.canStart) fail('ready to start');
  void ctx().startTask();
  await settle();
  if (!confirmButton()) fail('the confirmation is open');
  await view.rerender(page(false));
  await settle();
  // The dialog closed with the page; if it were still open, accepting it must still start nothing.
  if (confirmButton()) await click(confirmButton());
  await settle();
  if (s.posts() !== 0) fail(`a start was sent for a page that is gone (${s.posts()})`);
  await cleanup();
  console.log('PASS  leaving the task closes its confirmation; nothing is started');
}

// 2. A read begun before the start settled cannot re-enable Start: one start only.
{
  const s = server();
  await render(page(true));
  await settle(); await settle();
  if (!ctx()?.canStart) fail('ready to start');
  s.state.hold = true;
  ctx().refresh();
  await settle();
  void ctx().startTask();
  await settle();
  await click(confirmButton());
  await settle();
  if (s.posts() !== 1) fail('one start sent');
  // The read begun before the start answers now, with the old idle state.
  s.held.shift()?.resolve(new Response());
  await settle();
  if (ctx().canStart) fail('an answer from before the start re-enabled Start');
  void ctx().startTask();
  await settle();
  if (confirmButton()) await click(confirmButton());
  await settle();
  if (s.posts() !== 1) fail(`a second start was sent (${s.posts()})`);
  s.state.hold = false;
  while (s.held.length) s.held.shift()!.resolve(new Response());
  await settle();
  await cleanup();
  console.log('PASS  an answer from before a start never allows a second one');
}

// 2b. A read begun before the start that fails afterwards does not release the start either.
{
  const s = server();
  await render(page(true));
  await settle(); await settle();
  s.state.hold = true;
  ctx().refresh();
  await settle();
  void ctx().startTask();
  await settle();
  await click(confirmButton());
  await settle();
  s.held.shift()?.resolve(new Response('down', { status: 500 }));
  await settle();
  if (!ctx().launching) fail('a failure from before the start released it');
  if (ctx().failed) fail('a failure from before the start was shown');
  s.state.hold = false;
  while (s.held.length) s.held.shift()!.resolve();
  await settle(); await settle();
  if (ctx().launching) fail('the read after the start releases it');
  if (s.posts() !== 1) fail('one start sent');
  await cleanup();
  console.log('PASS  a failed answer from before a start keeps it held until a fresh read');
}

// 3. A line that could not be read is a failed check: Start is not offered.
{
  const s = server();
  s.state.queueFails = true;
  await render(page(true));
  await settle(); await settle();
  if (!ctx()?.failed) fail('a failed line read is reported');
  if (ctx().canStart) fail('Start is offered while the line is unknown');
  await cleanup();
  console.log('PASS  an unreadable line blocks Start instead of looking empty');
}
