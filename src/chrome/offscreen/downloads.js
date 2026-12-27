import { maxFileBytes } from '../../core/file-export.js';
import { createClipEncoder } from './clip-encoder.js';
import { createClipboard } from './clipboard.js';
import { listenForModelRequests } from './model-request.js';

// Hold at most four temporary files in memory at once; later files wait their turn.
const maxFiles = 4;
// Release unfinished transfers and blob URLs if the background goes away before cleanup.
const lifetimeMs = 120_000;
const files = new Map();
const queued = [];
const unsupportedFile = 'The local download has an unsupported size or format.';

function release(id) {
  const file = files.get(id);
  if (!file) return;
  files.delete(id);
  clearTimeout(file.timer);
  if (file.url) URL.revokeObjectURL(file.url);
  queued.shift()?.();
}

function openFile({ id, mimeType, bytes }) {
  files.set(id, { mimeType, bytes, chunks: [], written: 0, timer: setTimeout(() => release(id), lifetimeMs) });
  return {};
}

/** @param {LocalFileMessage} message */
function startFile(message) {
  const { id, mimeType, bytes } = message;
  if (files.has(id)) {
    return { error: 'Finish an existing local download before starting another.' };
  }
  if (typeof mimeType !== 'string' || !mimeType || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxFileBytes) {
    return { error: unsupportedFile };
  }
  if (files.size < maxFiles) return openFile(message);
  return new Promise((resolve) => queued.push(() => resolve(openFile(message))));
}

function appendFile(file, data) {
  const remaining = file.bytes - file.written;
  // Each group of three bytes fits four base64 characters. Check the actual decoded count again after padding.
  if (typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(remaining / 3)) {
    return { error: unsupportedFile };
  }
  try {
    const decoded = atob(data);
    if (!decoded.length || decoded.length > remaining) return { error: unsupportedFile };
    file.chunks.push(Uint8Array.from(decoded, (character) => character.charCodeAt(0)));
    file.written += decoded.length;
    return {};
  } catch {
    return { error: 'Chrome could not decode the local download.' };
  }
}

function finishFile(id, file) {
  if (file.written !== file.bytes) return { error: unsupportedFile };
  file.url = URL.createObjectURL(new Blob(file.chunks, { type: file.mimeType }));
  file.chunks = [];
  // Give the completed blob the existing lifetime measured from URL creation.
  clearTimeout(file.timer);
  file.timer = setTimeout(() => release(id), lifetimeMs);
  return { url: file.url };
}

/** @param {LocalFileMessage} message */
function exchangeFile(message) {
  const { id, operation, data } = message;
  if (operation === 'start') return startFile(message);
  if (operation === 'revoke') {
    release(id);
    return {};
  }
  const file = files.get(id);
  if (!file || file.url) return { error: unsupportedFile };
  return operation === 'append' ? appendFile(file, data) : finishFile(id, file);
}

// A queued start answers once a slot frees, so its reply channel stays open.
function answer(result, reply) {
  if (!(result instanceof Promise)) return reply(result);
  result.then(reply);
  return true;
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
 * @typedef {{type?: string, id?: string, operation?: string, url?: string, mimeType?: string, bytes?: number, data?: unknown, text?: string, input?: object, frame?: object}} LocalFileMessage
 * @typedef {{id?: string, tab?: object}} MessageSender
 * @typedef {(result: {url?: string, text?: string, error?: string, bytes?: number, mimeType?: string}) => void} LocalFileReply
 * @typedef {(message: LocalFileMessage, sender: MessageSender, reply: LocalFileReply) => void | true} LocalFileListener
 * @typedef {{runtime: {id: string, onMessage: {addListener: (listener: LocalFileListener) => void}, connect: Function, getURL: (path: string) => string}}} OffscreenChrome
 */

{
  // Keep the typed binding local to this listener.
  const chrome = /** @type {OffscreenChrome} */ (globalThis.chrome);
  const clipboard = createClipboard(document);
  listenForModelRequests(chrome.runtime);
  const encode = createClipEncoder({ document, MediaRecorder, createImageBitmap: (blob) => createImageBitmap(blob), url: URL, now: () => performance.now() });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    // Match the background's UUID and accept requests only from internal extension pages.
    if (message?.type !== 'ainsep-local-file' || sender.id !== chrome.runtime.id || sender.tab
      || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) return;
    if (['start', 'append', 'finish', 'revoke'].includes(message.operation)) return answer(exchangeFile(message), reply);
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
