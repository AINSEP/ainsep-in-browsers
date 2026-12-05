// Exercise the real background from a packaged panel without re-enabling the composer.
// The window ID is the same one the sidebar uses to scope its transcript.
export function panelRequest(evaluate, type, fields = {}) {
  return evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const { id: windowId } = await api.windows.getCurrent();
    const port = api.runtime.connect({ name: 'ainsep-panel' });
    const id = crypto.randomUUID();
    try {
      return await new Promise((resolve, reject) => {
        port.onDisconnect.addListener(() => reject(new Error('Sidebar port disconnected')));
        port.onMessage.addListener((reply) => {
          if (reply.id !== id) return;
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.result);
        });
        port.postMessage({ ...${JSON.stringify({ type, ...fields })}, id, windowId });
      });
    } finally {
      port.disconnect();
    }
  })()`);
}
