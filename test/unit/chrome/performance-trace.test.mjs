import assert from 'node:assert/strict';
import test from 'node:test';
import { openChromeTrace } from '../../../src/chrome/performance-trace.js';
import { createChromePorts } from '../../../src/chrome/ports.js';

test('Chrome reads a trace in chunks and retains only attributable projected events', async () => {
  const calls = [];
  const events = new Set();
  const document = {
    traceEvents: [
      { name: 'Layout', cat: 'devtools.timeline', ts: 45, args: { data: { frame: 'root', secret: 'fixture-secret' } } },
      { name: 'Layout', ts: 50, args: { data: { frame: 'other-tab' } } },
      { name: 'ResourceSendRequest', ts: 51, args: { data: { frame: 'root' } } },
      { name: 'Paint', ts: 52 },
      { name: 'Bearer fake-mark-value-123', cat: 'blink.user_timing', ts: 53, args: { data: { frame: 'root' } } },
    ],
  };
  const content = JSON.stringify(document);
  const fragments = [content.slice(0, 20), content.slice(20)];
  const api = {
    debugger: {
      onEvent: { addListener: (handler) => events.add(handler), removeListener: (handler) => events.delete(handler) },
      onDetach: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {},
      async sendCommand(target, command, args) {
        calls.push([command, args]);
        if (command === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root' } } };
        if (command === 'Tracing.end') {
          for (const handler of events)
            handler(target, 'Tracing.tracingComplete', { stream: 'trace-stream', dataLossOccurred: false });
        }
        if (command === 'IO.read') return { data: fragments.shift(), eof: fragments.length === 0 };
      },
    },
  };
  const scope = { tabId: 7, signal: new AbortController().signal };
  const trace = await createChromePorts(api).engineTrace(scope);
  await assert.rejects(openChromeTrace(api, { ...scope, tabId: 8 }), ({ failure }) => failure.code === 'TRACE_BUSY');
  const result = await trace.stop({ collect: true });
  assert.deepEqual(
    result.traceEvents.map(({ ts }) => ts),
    [45, 51, 53],
  );
  assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  assert.ok(!JSON.stringify(result).includes('fake-mark-value'), 'secrets in timing mark names are masked');
  assert.equal(calls.filter(([command]) => command === 'IO.read').length, 2);
  assert.ok(calls.some(([command]) => command === 'IO.close'));
  const next = await openChromeTrace(api, scope);
  await next.stop();
});

function streamFixture({ completion, data, failStart, read }) {
  const calls = [];
  const handlers = new Set();
  const debuggerApi = {
    onEvent: { addListener: (handler) => handlers.add(handler), removeListener: (handler) => handlers.delete(handler) },
    onDetach: { addListener() {}, removeListener() {} },
    async attach() {},
    async detach() {},
    async sendCommand(target, method) {
      calls.push(method);
      if (method === 'Page.getFrameTree') return {};
      if (method === 'Tracing.start' && failStart) throw new Error(failStart);
      if (method === 'Tracing.end')
        for (const handler of handlers) {
          handler(target, 'Page.frameNavigated', { frame: { id: 'ignored', parentId: 'root' } });
          handler(target, 'Page.frameNavigated', { frame: {} });
          handler(target, 'Page.frameNavigated', { frame: { id: 'next' } });
          handler(target, 'Tracing.tracingComplete', completion);
        }
      if (method === 'IO.read') return read ? read() : { data, base64Encoded: true, eof: true };
    },
  };
  return { api: { debugger: debuggerApi }, calls };
}

test('Chrome decodes an engine stream, reports loss, and attributes events to the new top document', async () => {
  const traceEvents = [{ name: 'Paint', ts: 10, args: { beginData: { frame: 'next' } } }];
  const data = Buffer.from(JSON.stringify({ traceEvents })).toString('base64');
  const { api, calls } = streamFixture({ completion: { stream: 'handle', dataLossOccurred: true }, data });
  const trace = await openChromeTrace(api, { tabId: 7, signal: new AbortController().signal });
  const result = await trace.stop({ collect: true, signal: new AbortController().signal });
  assert.deepEqual(
    result.traceEvents.map(({ ts }) => ts),
    [10],
  );
  assert.equal(result.dataLossOccurred, true);
  assert.ok(calls.includes('IO.close'));
});

test('an absent stream reports loss and a malformed stream still closes its browser handle', async () => {
  const target = { tabId: 7, signal: new AbortController().signal };
  const absent = streamFixture({ completion: {} });
  const trace = await openChromeTrace(absent.api, target);
  assert.equal((await trace.stop({ collect: true })).dataLossOccurred, true);
  const invalid = streamFixture({ completion: { stream: 'handle' }, data: Buffer.from('{').toString('base64') });
  const next = await openChromeTrace(invalid.api, target);
  await assert.rejects(next.stop({ collect: true }), SyntaxError);
  assert.ok(invalid.calls.includes('IO.close'));
  const busy = streamFixture({ failStart: 'Tracing is already in progress' });
  await assert.rejects(openChromeTrace(busy.api, target), ({ failure }) => failure.code === 'TRACE_BUSY');
  const refused = streamFixture({ failStart: 'DevTools attachment changed' });
  await assert.rejects(openChromeTrace(refused.api, target), /attachment changed/);
});

test('a cancelled trace stop closes the stream even when Chrome does not answer its current read', async () => {
  const reading = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const { api, calls } = streamFixture({
    completion: { stream: 'handle' },
    read() {
      reading.resolve();
      return stalled.promise;
    },
  });
  const cancel = new AbortController();
  const trace = await openChromeTrace(api, { tabId: 7, signal: cancel.signal });
  const stopped = trace.stop({ collect: true, signal: cancel.signal });
  await reading.promise;
  cancel.abort(new Error('Grant ended'));
  await assert.rejects(stopped, /Grant ended/);
  assert.ok(calls.includes('IO.close'));
});

test('trace cancellation during IO dispatch still closes the stream', async () => {
  const cancel = new AbortController();
  const { api, calls } = streamFixture({
    completion: { stream: 'handle' },
    read() {
      cancel.abort(new Error('Grant ended during dispatch'));
      return Promise.withResolvers().promise;
    },
  });
  const trace = await openChromeTrace(api, { tabId: 7, signal: cancel.signal });
  await assert.rejects(trace.stop({ collect: true, signal: cancel.signal }), /during dispatch/);
  assert.ok(calls.includes('IO.close'));
});
