import assert from 'node:assert/strict';
import test from 'node:test';
import { openChromeTrace } from '../../../src/chrome/performance-trace.js';

test('Chrome reads a trace in chunks and retains only attributable projected events', async () => {
  const calls = [];
  const events = new Set();
  const document = {
    traceEvents: [
      { name: 'Layout', cat: 'devtools.timeline', ts: 45, args: { data: { frame: 'root', secret: 'fixture-secret' } } },
      { name: 'Layout', ts: 50, args: { data: { frame: 'other-tab' } } },
      { name: 'ResourceSendRequest', ts: 51, args: { data: { frame: 'root' } } },
      { name: 'Paint', ts: 52 },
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
  const trace = await openChromeTrace(api, scope);
  await assert.rejects(openChromeTrace(api, { ...scope, tabId: 8 }), ({ failure }) => failure.code === 'TRACE_BUSY');
  const result = await trace.stop({ collect: true });
  assert.equal(result.traceEvents.length, 1);
  assert.equal(result.traceEvents[0].ts, 45);
  assert.ok(!JSON.stringify(result).includes('fixture-secret'));
  assert.equal(calls.filter(([command]) => command === 'IO.read').length, 2);
  assert.ok(calls.some(([command]) => command === 'IO.close'));
  const next = await openChromeTrace(api, scope);
  await next.stop({ collect: false });
});
