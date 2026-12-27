import { redactText } from '../core/network-details.js';
import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { acquireDebugger } from './debugger-lease.js';

const busy = new WeakSet();
// A renderer may leave stream completion unanswered on detach. A long recording takes a while to flush, so
// wait a minute, which still ends inside the call deadline.
const stopTimeoutMs = 60_000;
// Read individually bounded chunks so a long recording does not create one debugger reply.
const streamChunkBytes = 64 * 1024;
const categories = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing'];

function frameFor(event) {
  return event.args?.data?.frame ?? event.args?.beginData?.frame;
}

// The page chooses the names of its own timing marks, so one can hold a key or token.
function eventName({ name, cat }) {
  return String(cat).includes('user_timing') ? redactText(name) : name;
}

function project(trace, frames) {
  // Chrome traces the whole browser. Only events attributed to the shared tab's frames belong to it.
  const traceEvents = (trace.traceEvents ?? []).filter((event) => frames.has(frameFor(event)));
  return {
    traceEvents: traceEvents.map((event) => {
      const { cat, ph, ts, dur, pid, tid } = event;
      return { name: eventName(event), cat, ph, ts, dur, pid, tid };
    }),
    coverage: 'frame-attributed-events',
  };
}

async function readStream(send, handle, signal) {
  const decoder = new TextDecoder();
  const parts = [];
  while (true) {
    signal?.throwIfAborted();
    const reading = send('IO.read', { handle, size: streamChunkBytes });
    const { data, base64Encoded, eof } = await untilComplete(reading, signal);
    parts.push(
      base64Encoded
        ? decoder.decode(
            Uint8Array.from(atob(data), (character) => character.charCodeAt(0)),
            { stream: true },
          )
        : data,
    );
    if (eof) break;
  }
  parts.push(decoder.decode());
  return JSON.parse(parts.join(''));
}

function untilComplete(completion, signal) {
  if (!signal) return completion;
  return new Promise((resolve, reject) => {
    const expire = () => reject(signal.reason);
    void completion.then(resolve, reject).finally(() => signal.removeEventListener('abort', expire));
    if (signal.aborted) expire();
    else signal.addEventListener('abort', expire, { once: true });
  });
}

async function rootFrame(lease) {
  const { frameTree } = await lease.send('Page.getFrameTree');
  return frameTree?.frame?.id;
}

function startSession(lease) {
  const ending = Promise.withResolvers();
  const frames = new Set();
  const unlisten = lease.listen((method, params) => {
    if (method === 'Tracing.tracingComplete') ending.resolve(params);
    if (method === 'Page.frameNavigated' && !params.frame.parentId && params.frame.id) frames.add(params.frame.id);
  });
  let finish;
  async function stop({ collect = false, signal = undefined } = {}) {
    const timeout = AbortSignal.timeout(stopTimeoutMs);
    await untilComplete(lease.send('Tracing.end'), timeout);
    const { stream, dataLossOccurred } = await untilComplete(ending.promise, timeout);
    if (!stream) return { ...project({}, frames), dataLossOccurred: true };
    try {
      if (collect)
        return {
          ...project(await readStream(lease.send, stream, signal), frames),
          dataLossOccurred: Boolean(dataLossOccurred),
        };
      return undefined;
    } finally {
      await untilComplete(lease.send('IO.close', { handle: stream }), AbortSignal.timeout(stopTimeoutMs));
    }
  }
  return {
    async start() {
      await lease.acquireDomain('Page').ready;
      const root = await rootFrame(lease);
      if (root) frames.add(root);
      await lease.send('Tracing.start', {
        transferMode: 'ReturnAsStream',
        traceConfig: { includedCategories: categories },
      });
    },
    stop: (options) => (finish ??= stop(options)),
    unlisten,
  };
}

function traceBusy() {
  return new BrowserToolError('Chrome is already recording another performance trace.', toolFailures.traceBusy);
}

export async function openChromeTrace(api, { tabId, signal }) {
  if (busy.has(api)) throw traceBusy();
  busy.add(api);
  let lease;
  let session;
  try {
    lease = await acquireDebugger(api, { tabId, kind: 'trace', onClose: () => busy.delete(api) });
    session = startSession(lease);
    signal.throwIfAborted();
    await session.start();
  } catch (error) {
    session?.unlisten();
    await lease?.close();
    busy.delete(api);
    // Chrome can also refuse when its built-in DevTools already owns the global tracing service.
    if (/tracing.*(?:already|in progress)|trace.*already/i.test(error?.message)) throw traceBusy();
    throw error;
  }
  return {
    async stop(options) {
      try {
        return await session.stop(options);
      } finally {
        session.unlisten();
        await lease.close();
      }
    },
  };
}
