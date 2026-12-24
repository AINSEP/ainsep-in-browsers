// A service worker has no document, so the offscreen page runs the clipboard commands.
export function createChromeClipboard(api, ensureOffscreen) {
  async function request(message) {
    await ensureOffscreen();
    const reply = await api.runtime.sendMessage({ type: 'ainsep-clipboard', ...message });
    if (typeof reply?.text !== 'string') throw new Error(reply?.error ?? 'Chrome could not reach the clipboard.');
    return reply.text;
  }

  return {
    read: () => request({ operation: 'read' }),
    write: async (text) => {
      await request({ operation: 'write', text });
    },
  };
}
