// Runs in an Electron utility process: the same server as `gtd start`, started through startServer().
// Messages with the main process: { type: 'ready', url } or { type: 'failed', message } out, { type: 'shutdown' } in.
import { reportClient } from './reportClient';
import * as fs from 'fs';
import * as path from 'path';

// The parts of server/src/server.ts used here. The server is loaded from its build output at runtime.
interface StartServerOptions {
  renderReport?: ReturnType<typeof reportClient>;
  port: number;
  uiPath?: string;
  templatesPath?: string;
  git?: { binary: string; env?: Record<string, string> };
}
interface RunningServer {
  url: string;
  close(options?: { exiting?: boolean }): Promise<void>;
}

interface ParentPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort: ParentPort }).parentPort;

const root = process.env['GTD_APP_ROOT'] ?? path.resolve(__dirname, '..', '..');
const port = Number(process.env['GTD_PORT']);

/** The portable git shipped with the app (dugite), so git works on computers without it. Falls back to PATH. */
function bundledGit(): StartServerOptions['git'] {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded lazily so a broken copy only disables it
    const { setupEnvironment } = require('dugite') as typeof import('dugite');
    const { env, gitLocation } = setupEnvironment({}, {});
    if (!fs.existsSync(gitLocation)) return undefined;
    const vars = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    return { binary: gitLocation, env: vars };
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  // The same layout as the npm package: run `npm run build` in the repo root first when running from source.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the path is only known at runtime
  const { startServer } = require(path.join(root, 'dist', 'server', 'server.js')) as {
    startServer(options: StartServerOptions): Promise<RunningServer>;
  };

  let running: RunningServer;
  try {
    running = await startServer({
      port,
      uiPath: path.join(root, 'dist', 'ui'),
      templatesPath: path.join(root, 'templates'),
      git: bundledGit(),
      renderReport: reportClient(parentPort),
    });
  } catch (err) {
    parentPort.postMessage({ type: 'failed', message: err instanceof Error ? err.message : String(err) });
    process.exit(1);
    return;
  }

  parentPort.on('message', (event) => {
    if ((event.data as { type?: string })?.type !== 'shutdown') return;
    // An open connection must not keep the app from quitting. The file watcher is left for the exit to release:
    // closing it would block this process (and this timer) one watched folder at a time.
    setTimeout(() => process.exit(0), 5000).unref();
    running.close({ exiting: true }).finally(() => process.exit(0));
  });

  parentPort.postMessage({ type: 'ready', url: running.url });
}

void main();
