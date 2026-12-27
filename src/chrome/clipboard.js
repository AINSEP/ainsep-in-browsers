// A service worker has no document, so the offscreen page runs the clipboard commands.
export function createChromeClipboard(api, ensureOffscreen, { newId = () => crypto.randomUUID() } = {}) {
  async function request(message) {
    await ensureOffscreen();
    const reply = await api.runtime.sendMessage({ type: 'ainsep-local-file', id: newId(), ...message });
    if (typeof reply?.text !== 'string') throw new Error(reply?.error ?? 'Chrome could not reach the clipboard.');
    return reply.text;
  }

  return {
    read: () => request({ operation: 'paste' }),
    write: async (text) => {
      await request({ operation: 'copy', text });
    },
  };
}
