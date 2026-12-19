import { randomBytes } from 'node:crypto';

interface Parent {
  postMessage(value: unknown): void;
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
}

/** Only the desktop utility process receives this capability. Never expose
 * the channel to web contents or accept a caller-supplied request key. */
export function reportClient(parent: Parent) {
  let pending: { key: string; finish: (bytes?: unknown) => void } | undefined;
  parent.on('message', ({ data }) => {
    if (!pending || !data || typeof data !== 'object') return;
    const { type, key, bytes } = data as Record<string, unknown>;
    if (type === 'report-result' && key === pending.key) pending.finish(bytes);
  });
  return (blocks: unknown, signal: AbortSignal) => new Promise<Uint8Array>((resolve, reject) => {
    const failure = () => reject(new Error('Could not render the report.'));
    if (pending || signal.aborted) return failure();
    const key = randomBytes(16).toString('hex');
    const cancel = () => {
      if (pending?.key !== key) return;
      pending.finish();
      try { parent.postMessage({ type: 'cancel-report', key }); } catch { /* disconnected */ }
    };
    const timer = setTimeout(cancel, 18000);
    signal.addEventListener('abort', cancel, { once: true });
    pending = { key, finish: bytes => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      pending = undefined;
      if (signal.aborted || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 5 * 1024 * 1024) return failure();
      resolve(Buffer.from(bytes));
    } };
    try { parent.postMessage({ type: 'render-report', blocks, key }); } catch { cancel(); }
  });
}
