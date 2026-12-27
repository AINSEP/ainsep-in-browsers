import { isEventStream, joinEventStream } from './model-stream.js';

// These only end a connection that has stalled. A server that does not stream may write the whole answer before
// sending headers, and a model can think for many minutes between chunks of a streamed one.
const headersTimeoutMs = 3_600_000;
const bodyIdleMs = 900_000;

function deadline({ setTimer, clearTimer }) {
  const expired = new AbortController();
  let timer;
  function touch(delay = bodyIdleMs) {
    clearTimer(timer);
    timer = setTimer(() => expired.abort(new Error('The model provider stopped responding.')), delay);
  }
  touch(headersTimeoutMs);
  return { touch, signal: expired.signal, close: () => clearTimer(timer) };
}

async function readBody(response, touch) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      touch();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** @param {string} text */
function parseReply(text) {
  if (isEventStream(text)) return joinEventStream(text);
  try {
    return JSON.parse(text);
  } catch {
    // Some engines include the response body in JSON errors. A provider can echo credentials.
    throw new Error('The model provider returned invalid JSON.');
  }
}

/** @typedef {RequestInit & { signal: AbortSignal }} ModelRequestInit */
/** @typedef {(url: URL, init: ModelRequestInit) => Promise<any>} RequestModel */

/**
 * @param {URL} url
 * @param {ModelRequestInit} init
 * @param {{fetcher?: typeof fetch, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout}} [options]
 */
export async function requestModel(
  url,
  init,
  { fetcher = fetch, setTimer = setTimeout, clearTimer = clearTimeout } = {},
) {
  const idle = deadline({ setTimer, clearTimer });
  const signal = AbortSignal.any([init.signal, idle.signal]);
  try {
    const response = await fetchResponse(fetcher, url, { ...init, signal });
    if (!response.ok)
      throw new Error(`Model request failed (HTTP ${response.status}). Check the model and credentials.`);
    idle.touch();
    const body = await readBody(response, idle.touch).catch(() => {
      signal.throwIfAborted();
      throw new Error('Could not read the model provider reply.');
    });
    return parseReply(body);
  } finally {
    idle.close();
  }
}

async function fetchResponse(fetcher, url, init) {
  try {
    return await fetcher(url, init);
  } catch {
    init.signal.throwIfAborted();
    throw new Error('Could not reach the model provider.');
  }
}
