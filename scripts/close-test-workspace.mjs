import { rm } from 'node:fs/promises';

/** Let the server shut down before removing its workspace. A child doing a sign-in check can still
 * finish writing to the disposable home just after shutdown, so retry transient directory errors. */
export async function closeTestWorkspace(server, tmp) {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const stopped = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await stopped;
  }
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
}
