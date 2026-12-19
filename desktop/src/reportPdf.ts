import { randomUUID } from 'node:crypto';
import { WebContentsView } from 'electron';
import { reportDocument } from './reportDocument';

let busy = false;
const failure = () => new Error('Could not prepare the PDF.');

/** Main process only. No preload, dashboard session, file paths or caller HTML.
 * One bounded job, including while an interrupted renderer is closing. */
export async function reportPdf(blocks: unknown, signal: AbortSignal): Promise<Buffer> {
  if (busy || signal.aborted) throw failure();
  const html = reportDocument(blocks);
  if (!html) throw failure();
  const view = new WebContentsView({ webPreferences: {
    partition: 'report-' + randomUUID(), sandbox: true, contextIsolation: true,
    nodeIntegration: false, javascript: false, webSecurity: true, webviewTag: false,
    spellcheck: false, devTools: false, plugins: false,
  } });
  const contents = view.webContents;
  busy = true;
  const closed = new Promise<void>(resolve => contents.once('destroyed', () => {
    busy = false;
    resolve();
  }));
  let timeout: NodeJS.Timeout | undefined;
  let interrupt: () => void = () => {};
  const session = contents.session;
  let registered = false;
  try {
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.on('will-download', event => event.preventDefault());
    // Never put report contents in a URL: Chromium may log failed loads.
    const url = 'report-page://document/index.html';
    let served = false;
    session.protocol.handle('report-page', request => {
      if (served || request.url !== url || request.method !== 'GET') return new Response(null, { status: 403 });
      served = true;
      return new Response(html, { headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' } });
    });
    registered = true;
    session.webRequest.onBeforeRequest((details, reply) => reply({
      cancel: details.url !== url || details.resourceType !== 'mainFrame' || details.method !== 'GET',
    }));
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-frame-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    const stop = new Promise<never>((_resolve, reject) => {
      interrupt = () => reject(failure());
      signal.addEventListener('abort', interrupt, { once: true });
      timeout = setTimeout(interrupt, 15000);
      contents.once('render-process-gone', interrupt);
      contents.once('destroyed', interrupt);
    });
    await Promise.race([stop, contents.loadURL(url)]);
    if (signal.aborted || !served || contents.getURL() !== url) throw failure();
    const bytes = await Promise.race([stop, contents.printToPDF({ preferCSSPageSize: true, printBackground: true })]);
    if (signal.aborted || bytes.length > 8 * 1024 * 1024 || bytes.toString('ascii', 0, 5) !== '%PDF-'
      || !/\bstartxref\s+\d+\s+%%EOF\s*$/.test(bytes.toString('latin1', Math.max(0, bytes.length - 1024)))) throw failure();
    return bytes;
  } catch {
    // Keep renderer diagnostics out of the task record.
    throw failure();
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', interrupt);
    try {
      if (registered) session.protocol.unhandle('report-page');
    } finally {
      if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      // Never allow a second renderer while the first might still be running.
      await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 1000).unref())]);
      if (contents.isDestroyed()) {
        session.webRequest.onBeforeRequest(null);
        void session.clearCache().catch(() => {});
        void session.clearStorageData().catch(() => {});
      }
    }
  }
}
