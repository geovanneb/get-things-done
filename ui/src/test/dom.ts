/**
 * Render a component into a real DOM in plain Node and use it as a person would: click, press keys, follow focus.
 * For behaviour static HTML cannot show (dialogs, popovers, focus, keyboard). See docs/design-system.md, "Testing".
 *
 * Import this module first in the test file, before any component: it sets up the DOM before React DOM loads.
 *
 *   import { cleanup, click, press, render, byLabel } from '@/test/dom';
 *   await render(<Thing />);
 *   await click(byLabel('Open'));
 *   await press('Escape');
 *   await cleanup();
 */
import './domGlobals';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mounted: { root: Root; container: HTMLElement }[] = [];

/** Renders `node` into a new element in the page and lets its effects run. */
export async function render(node: React.ReactElement): Promise<{ container: HTMLElement; rerender: (next: React.ReactElement) => Promise<void> }> {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(node));
  return { container, rerender: (next) => act(async () => root.render(next)) };
}

/** Unmounts everything `render` mounted and empties the page, so the next check starts clean. */
export async function cleanup(): Promise<void> {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  document.body.innerHTML = '';
  if (realFetch) {
    globalThis.fetch = realFetch.global;
    window.fetch = realFetch.window;
    realFetch = null;
  }
}

/** Lets pending promises (a fake fetch, a state update after it) settle inside act. */
export async function settle(): Promise<void> {
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
}

/** A click as a pointer makes it: pointer down (which closes popovers outside), focus, then click. */
export async function click(el: Element | null): Promise<void> {
  if (!(el instanceof HTMLElement)) throw new Error('click: no element');
  await act(async () => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.focus();
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
    el.click();
  });
  await settle();
}

/** Types `text` into a text field as a person would leave it: the value set the way React reads it, then input. */
export async function typeInto(el: Element | null, text: string): Promise<void> {
  if (!(el instanceof HTMLInputElement)) throw new Error('typeInto: no text field');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}

/** A key pressed on what has focus (or on `target`): keydown, then keyup. */
export async function press(key: string, target: Element | null = document.activeElement, init: KeyboardEventInit = {}): Promise<void> {
  const on = target ?? document.body;
  await act(async () => {
    on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    on.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, ...init }));
  });
  await settle();
}

/**
 * The first element with `aria-label="<name>"`, else the first button, link or tab without an aria-label whose text is
 * `name`; null when there is none. Not a full accessible-name computation: aria-labelledby and <label for> are not
 * followed. Check the element's kind too when it matters (`instanceof HTMLSelectElement`).
 */
export function byLabel(name: string, root: ParentNode = document): HTMLElement | null {
  const labelled = root.querySelector<HTMLElement>(`[aria-label="${CSS.escape(name)}"]`);
  if (labelled) return labelled;
  return Array.from(root.querySelectorAll<HTMLElement>('button, a, [role="button"], [role="tab"]')).find((el) => !el.hasAttribute('aria-label') && el.textContent?.trim() === name) ?? null;
}

/** Every element with this `role` attribute (dialog, alertdialog, tab, status...). */
export function allByRole(role: string, root: ParentNode = document): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`[role="${role}"]`));
}

/** The title of a dialog: the text of the element its aria-labelledby points at. */
export function dialogTitle(dialog: Element): string | null {
  const id = dialog.getAttribute('aria-labelledby');
  return id ? document.getElementById(id)?.textContent ?? null : null;
}

/** The fetch functions before the first `fakeFetch`, put back by `cleanup`. */
let realFetch: { global: typeof fetch; window: typeof fetch } | null = null;

/**
 * Replaces `fetch` with answers by URL path (JSON, or a Response for anything else); an unknown path is a 404, until
 * `cleanup`. Returns the URLs asked for, so a test can check what was requested.
 */
export function fakeFetch(routes: Record<string, unknown | (() => Response)>): string[] {
  const asked: string[] = [];
  const fake = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    asked.push(path);
    if (!(path in routes)) return new Response('Not found', { status: 404 });
    const answer = routes[path];
    return typeof answer === 'function' ? (answer as () => Response)() : new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  realFetch ??= { global: globalThis.fetch, window: window.fetch };
  globalThis.fetch = fake as typeof fetch;
  window.fetch = fake as typeof fetch;
  return asked;
}
