import { createClipEncoder } from './clip-encoder.js';
import { createClipboard } from './clipboard.js';

const files = new Map();
// The encoded length also fits the next decoded byte, so enforce the byte budget after decoding.
const maxDownloadBytes = 8 * 1024 * 1024;
const maxBase64Bytes = 4 * Math.ceil(maxDownloadBytes / 3);
const unsupportedFile = 'The local download has an unsupported size or format.';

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
    reply({ error: unsupportedFile });
    return;
  }
  try {
    const decoded = atob(message.data);
    if (decoded.length > maxDownloadBytes) {
      reply({ error: unsupportedFile });
      return;
    }
    const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: message.mimeType }));
    const timer = setTimeout(() => release(message.id), 120_000);
    files.set(message.id, { url, timer });
    reply({ url });
  } catch {
    reply({ error: 'Chrome could not decode the local download.' });
  }
}

/**
 * @param {ReturnType<typeof createClipboard>} clipboard
 * @param {LocalFileMessage} message
 */
function exchangeText(clipboard, { operation, text }) {
  try {
    return { text: operation === 'copy' ? clipboard.write(text) : clipboard.read() };
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * @typedef {{type?: string, id?: string, operation?: string, url?: string, mimeType?: string, data?: unknown, text?: string, input?: object, frame?: object}} LocalFileMessage
 * @typedef {{id?: string, tab?: object}} MessageSender
 * @typedef {(result: {url?: string, text?: string, error?: string, bytes?: number, mimeType?: string}) => void} LocalFileReply
 * @typedef {(message: LocalFileMessage, sender: MessageSender, reply: LocalFileReply) => void | true} LocalFileListener
 * @typedef {{runtime: {id: string, onMessage: {addListener: (listener: LocalFileListener) => void}}}} OffscreenChrome
 */

{
  // Keep the typed binding local to this listener.
  const chrome = /** @type {OffscreenChrome} */ (globalThis.chrome);
  const clipboard = createClipboard(document);
  const encode = createClipEncoder({ document, MediaRecorder, createImageBitmap: (blob) => createImageBitmap(blob), url: URL, now: () => performance.now() });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    // Match the background's UUID and accept requests only from internal extension pages.
    if (message?.type !== 'ainsep-local-file' || sender.id !== chrome.runtime.id || sender.tab
      || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) return;
    if (message.operation === 'revoke') {
      release(message.id);
      reply({});
      return;
    }
    if (message.operation === 'create') createFile(message, reply);
    // The clipboard shares this channel, so its text passes the same sender check as file bytes.
    if (message.operation === 'copy' || message.operation === 'paste') reply(exchangeText(clipboard, message));
  });

  /** @type {LocalFileListener} */
  const onClipMessage = (message, sender, reply) => {
    // Recording jobs use their own background-issued UUIDs on the same internal channel.
    if (message?.type !== 'ainsep-clip-encoder' || sender.id !== chrome.runtime.id || sender.tab
      || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) return;
    const { operation, id, input, frame, url } = message;
    encode({ operation, id, input, frame, url }).then(reply, (error) => reply({ error: error.message }));
    return true; // Keep the reply channel open while decoding or flushing a clip.
  };
  chrome.runtime.onMessage.addListener(onClipMessage);
}
