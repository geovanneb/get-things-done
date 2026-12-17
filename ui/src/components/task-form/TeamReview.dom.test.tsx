import { cleanup, click, fakeFetch, render, settle } from '@/test/dom';
import React from 'react';
import TeamReview from './TeamReview';
import { AppProvider, useAppDispatch, useAppState } from '@/store';
import type { WorkspaceConfig } from '@/types';
import { teamReviewEligible } from '@/utils/teamReview';

const fail = (message: string) => { throw new Error(message); };
const deck = { id: 'DEL-01', status: 'complete' as const, file_path: 'tasks/active/TASK-2026-0001/deliverables/plan-deck-en_261217.pptx' };
const url = '/api/tasks/TASK-2026-0001/deliverables/DEL-01/team-review';
const review = (extra: Record<string, unknown>) => ({
  round: 'plan-deck-en_261217', folder: 'tasks/active/TASK-2026-0001/brainstorm/plan-deck-en_261217', converted_at: '2026-12-17T00:00:00Z',
  slides: 2, not_converted: [], source_changed: false, ready_for_feedback: false, status: 'converted', ...extra,
});

/** A fake server: GET answers `state`, POST to the review converts, POST to open-assistant records the request. */
function server(state: { review: unknown; unavailable?: string }) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  fakeFetch({});
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (path === url && method === 'GET') return json(state);
    if (path === url && method === 'POST') { state.review = review({}); return json({ review: state.review, already: false }); }
    if (path === '/api/workspace/open-assistant') return json({ opened: true, via: 'terminal', typed: true, text: '' });
    return new Response('Not found', { status: 404 });
  };
  globalThis.fetch = fake as typeof fetch;
  window.fetch = fake as typeof fetch;
  return calls;
}

/** The row as the task view shows it: in a workspace set up for Claude Code. */
function InWorkspace({ children }: { children: React.ReactNode }) {
  const dispatch = useAppDispatch();
  const { workspace } = useAppState();
  React.useEffect(() => { dispatch({ type: 'SET_WORKSPACE', payload: { name: 'Demo', path: '/ws', team_review: true } as WorkspaceConfig }); }, [dispatch]);
  return workspace ? <>{children}</> : null;
}
const row = (props: { dirty: boolean }) => <AppProvider><InWorkspace><TeamReview taskId="TASK-2026-0001" item={deck} dirty={props.dirty} /></InWorkspace></AppProvider>;

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) ?? null;

// Who sees it: a finished deck in a workspace with Claude Code; nothing else.
if (!teamReviewEligible(deck, true)) fail('a finished deck is eligible');
if (teamReviewEligible(deck, undefined)) fail('a workspace not set up for Claude Code (only defaulted to it) is not offered');
if (teamReviewEligible(deck, false)) fail('a Codex-only workspace is not offered team review');
if (teamReviewEligible({ ...deck, status: 'pending' }, true)) fail('an unfinished deck is not offered');
if (teamReviewEligible({ ...deck, file_path: 'x/report.docx' }, true)) fail('a Word file is not offered');
console.log('PASS  team review is offered only for a finished deck in a workspace with Claude Code');

// No review yet: one button, a sentence saying what happens, and one click converts and opens Claude Code.
{
  const calls = server({ review: null });
  await render(row({ dirty: false }));
  await settle();
  const start = button('Open for team review');
  if (!start) fail('the button is shown on the deliverable');
  if (!document.body.textContent?.includes('Only you decide who sees it.')) fail('the sentence before the action is shown');
  await click(start);
  await settle();
  const posts = calls.filter((c) => c.method === 'POST').map((c) => c.path);
  if (posts.join() !== `${url},/api/workspace/open-assistant`) fail(`one click converts, then opens Claude Code: ${posts.join()}`);
  const launch = calls.find((c) => c.path === '/api/workspace/open-assistant')!.body as { tool: string; request: { request: string; id: string } };
  if (launch.tool !== 'claude-code' || launch.request.request !== 'review-open' || launch.request.id !== 'TASK-2026-0001 DEL-01') fail(`the request: ${JSON.stringify(launch)}`);
  if (!document.body.textContent?.includes('Opening in Claude Code')) fail('the row then says it is being opened');
  await cleanup();
  console.log('PASS  one click prepares the deck and opens Claude Code with the request, and the row says so');
}

// Unsaved changes: the button waits for a save, and says why.
{
  server({ review: null });
  await render(row({ dirty: true }));
  await settle();
  if (!(button('Open for team review') as HTMLButtonElement | null)?.disabled) fail('disabled while the task has unsaved changes');
  if (!document.body.textContent?.includes('Save the task first.')) fail('says to save first');
  await cleanup();
  console.log('PASS  with unsaved changes the button waits, and says to save first');
}

// In review: the link, Copy link, and Bring back feedback once Claude Code recorded everything.
{
  const calls = server({ review: review({ status: 'open', artifact_url: 'https://claude.ai/artifact/WX1VxHswvAGYdW32', ready_for_feedback: false }) });
  await render(row({ dirty: false }));
  await settle();
  const link = [...document.querySelectorAll('a')].find((a) => a.textContent === 'Open in Claude');
  if (link?.getAttribute('href') !== 'https://claude.ai/artifact/WX1VxHswvAGYdW32' || link.getAttribute('rel') !== 'noopener noreferrer') fail('the artifact link opens safely');
  if (!button('Copy link')) fail('Copy link is offered');
  if (!(button('Bring back feedback') as HTMLButtonElement | null)?.disabled) fail('Bring back feedback waits until the review is ready');
  await cleanup();

  const ready = server({ review: review({ status: 'open', artifact_url: 'https://claude.ai/artifact/WX1VxHswvAGYdW32', ready_for_feedback: true, source_changed: true, not_converted: ['slide 2: a chart is shown as a placeholder box'] }) });
  await render(row({ dirty: false }));
  await settle();
  if (!document.body.textContent?.includes('The deck changed since it went to team review.')) fail('a changed deck is said');
  if (!document.querySelector('details')?.textContent?.includes('a chart is shown as a placeholder box')) fail('the differences are listed, collapsed');
  await click(button('Bring back feedback'));
  await settle();
  const pull = ready.find((c) => c.path === '/api/workspace/open-assistant')?.body as { request: { request: string } } | undefined;
  if (pull?.request.request !== 'review-pull') fail('Bring back feedback opens Claude Code with the pull request');
  if (calls.some((c) => c.method === 'POST' && c.path === url)) fail('an open review is never converted again');
  await cleanup();
  console.log('PASS  in review: the link, Copy link, a changed deck said, and Bring back feedback once ready');
}

// A deck the server cannot offer (archived task, file outside the task): nothing is shown.
{
  server({ review: null, unavailable: 'Only active tasks can be opened for team review.' });
  const view = await render(row({ dirty: false }));
  await settle();
  if (view.container.textContent) fail('nothing is shown when the server says the deck cannot be offered');
  await cleanup();
  console.log('PASS  nothing is shown for a deck the server cannot offer');
}

// A changed deck, prepared but not opened yet: prepared again from the deck as it is now, never the stale copy.
{
  const calls = server({ review: review({ status: 'converted', source_changed: true }) });
  await render(row({ dirty: false }));
  await settle();
  if (!button('Open for team review') || button('Open Claude Code again')) fail('a changed deck offers to prepare it again');
  if (!document.body.textContent?.includes('The deck changed since it was prepared.')) fail('and says why');
  await click(button('Open for team review'));
  await settle();
  if (!calls.some((c) => c.method === 'POST' && c.path === url)) fail('preparing again asks the server for a new conversion');
  await cleanup();
  console.log('PASS  a deck changed after it was prepared is prepared again, not opened from the stale copy');
}

// Unsaved changes on an open review: nothing can be started until the task is saved.
{
  server({ review: review({ status: 'open', artifact_url: 'https://claude.ai/artifact/WX1VxHswvAGYdW32', ready_for_feedback: true }) });
  await render(row({ dirty: false }));
  await settle();
  await cleanup();
  server({ review: review({ status: 'open', artifact_url: 'https://claude.ai/artifact/WX1VxHswvAGYdW32', ready_for_feedback: true }) });
  const page = await render(row({ dirty: false }));
  await settle();
  await page.rerender(row({ dirty: true }));
  await settle();
  if (!(button('Bring back feedback') as HTMLButtonElement | null)?.disabled) fail('Bring back feedback waits while the task has unsaved changes');
  await cleanup();
  console.log('PASS  with unsaved changes Bring back feedback waits');
}

// The state could not be read: said, with Try again, and no stale actions.
{
  fakeFetch({});
  const failing = async () => new Response('{"message":"boom"}', { status: 500 });
  globalThis.fetch = failing as typeof fetch;
  window.fetch = failing as typeof fetch;
  await render(row({ dirty: false }));
  await settle();
  if (!document.body.textContent?.includes('Could not check the team review.') || !button('Try again')) fail('a failed read is said, with Try again');
  if (button('Bring back feedback') || button('Open for team review')) fail('no actions from a state that could not be read');
  await cleanup();
  console.log('PASS  a state that could not be read is said, with Try again');
}

// Two decks: each row is a group named after its deck, so their buttons are told apart.
{
  server({ review: null });
  await render(row({ dirty: false }));
  await settle();
  const group = document.querySelector('[role="group"]');
  const name = group && document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent;
  if (name !== 'Team review of plan-deck-en_261217.pptx') fail(`the group is named after the deck: ${name}`);
  await cleanup();
  console.log('PASS  each team review is a group named after its deck');
}

// A preparation still on its way when the row changes (unsaved edits): nothing is launched for the old deck.
{
  let release: () => void = () => {};
  const calls: { method: string; path: string }[] = [];
  fakeFetch({});
  const slow = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (path === url && method === 'GET') return json({ review: null });
    if (path === url && method === 'POST') { await new Promise<void>((r) => { release = r; }); return json({ review: review({}), already: false }); }
    return json({ opened: true, via: 'terminal', typed: true, text: '' });
  };
  globalThis.fetch = slow as typeof fetch;
  window.fetch = slow as typeof fetch;
  const page = await render(row({ dirty: false }));
  await settle();
  await click(button('Open for team review'));
  await page.rerender(row({ dirty: true }));
  release();
  await settle();
  if (calls.some((c) => c.path === '/api/workspace/open-assistant')) fail('a preparation the row moved on from launches nothing');
  await cleanup();
  console.log('PASS  a preparation the row moved on from (unsaved edits) launches nothing');
}
