const files = new Map();
const maxBase64Bytes = 4 * Math.ceil(8 * 1024 * 1024 / 3);

function release(id) {
  const file = files.get(id);
  if (!file) return;
  files.delete(id);
  clearTimeout(file.timer);
  URL.revokeObjectURL(file.url);
}

function createFile(message, reply) {
  if (files.has(message.id) || files.size >= 4) {
    reply({ error: 'Finish an existing local download before starting another.' });
    return;
  }
  if (!['application/pdf', 'application/octet-stream'].includes(message.mimeType)
    || typeof message.data !== 'string' || !message.data.length || message.data.length > maxBase64Bytes) {
    reply({ error: 'The local download has an unsupported size or format.' });
    return;
  }
  try {
    const bytes = Uint8Array.from(atob(message.data), (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: message.mimeType }));
    const timer = setTimeout(() => release(message.id), 120_000);
    files.set(message.id, { url, timer });
    reply({ url });
  } catch {
    reply({ error: 'Chrome could not decode the local download.' });
  }
}

/**
 * @typedef {{type?: string, id?: string, operation?: string, mimeType?: string, data?: unknown}} LocalFileMessage
 * @typedef {{id?: string, tab?: object}} MessageSender
 * @typedef {(result: {url?: string, error?: string}) => void} LocalFileReply
 * @typedef {(message: LocalFileMessage, sender: MessageSender, reply: LocalFileReply) => void} LocalFileListener
 * @typedef {{runtime: {id: string, onMessage: {addListener: (listener: LocalFileListener) => void}}}} OffscreenChrome
 */

{
  // Keep the typed binding local to this listener.
  const chrome = /** @type {OffscreenChrome} */ (globalThis.chrome);
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    // The sender uses UUIDs to identify local downloads.
    if (message?.type !== 'ainsep-local-file' || sender.id !== chrome.runtime.id || sender.tab
      || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) return;
    if (message.operation === 'revoke') {
      release(message.id);
      reply({});
      return;
    }
    if (message.operation === 'create') createFile(message, reply);
  });
}
