import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { acquireDebugger } from './debugger-lease.js';

const busy = new WeakSet();
// A renderer may leave stream completion unanswered on detach. Track cleanup for at most five seconds.
const stopTimeoutMs = 5000;
// Read individually bounded chunks so a long recording does not create one debugger reply.
const streamChunkBytes = 64 * 1024;
const categories = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing'];
const eventNames = new Set(['Layout', 'Paint', 'EventDispatch', 'UpdateLayoutTree', 'EvaluateScript', 'FunctionCall']);

function frameFor(event) {
  return event.args?.data?.frame ?? event.args?.beginData?.frame;
}

function project(trace, frames) {
  const traceEvents = (trace.traceEvents ?? []).filter(
    (event) => eventNames.has(event.name) && frames.has(frameFor(event)),
  );
  return {
    traceEvents: traceEvents.map(({ name, cat, ph, ts, dur, pid, tid }) => ({ name, cat, ph, ts, dur, pid, tid })),
    coverage: 'frame-attributed-events',
  };
}

async function readStream(send, handle, signal) {
  const decoder = new TextDecoder();
  const parts = [];
  while (true) {
    signal?.throwIfAborted();
    const { data, base64Encoded, eof } = await send('IO.read', { handle, size: streamChunkBytes });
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
  return new Promise((resolve, reject) => {
    const expire = () => reject(signal.reason);
    if (signal.aborted) return expire();
    signal.addEventListener('abort', expire, { once: true });
    void completion.then(resolve, reject).finally(() => signal.removeEventListener('abort', expire));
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
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
    await untilComplete(lease.send('Tracing.end'), active);
    const { stream, dataLossOccurred } = await untilComplete(ending.promise, active);
    if (!stream) return { ...project({}, frames), dataLossOccurred: true };
    try {
      if (collect)
        return {
          ...project(await readStream(lease.send, stream, signal), frames),
          dataLossOccurred: Boolean(dataLossOccurred),
        };
      return undefined;
    } finally {
      await lease.send('IO.close', { handle: stream });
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
