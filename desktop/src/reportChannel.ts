// Only the app's own server utility process has this channel. No renderer IPC.
type Render = (blocks: unknown, signal: AbortSignal) => Promise<Buffer>;
type Reply = { type: 'report-result'; key: string; bytes?: Buffer };

export function reportChannel(render: Render, send: (message: Reply) => void) {
  let active: { key: string; controller: AbortController } | undefined;
  let closed = false;
  function reply(message: Reply) {
    if (closed) return;
    try { send(message); } catch { /* The server is gone. */ }
  }
  return {
    receive(message: unknown) {
      if (closed || !message || typeof message !== 'object') return;
      const { type, key, blocks } = message as Record<string, unknown>;
      if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return;
      if (type === 'cancel-report') {
        if (active?.key === key) active.controller.abort();
        return;
      }
      if (type !== 'render-report') return;
      if (active) {
        if (active.key !== key) reply({ type: 'report-result', key });
        return;
      }
      const controller = new AbortController();
      active = { key, controller };
      void render(blocks, controller.signal).then(
        bytes => reply({ type: 'report-result', key, bytes: controller.signal.aborted ? undefined : bytes }),
        () => reply({ type: 'report-result', key }),
      ).finally(() => { active = undefined; });
    },
    close() {
      closed = true;
      active?.controller.abort();
    },
  };
}
