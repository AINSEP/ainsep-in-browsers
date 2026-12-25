import assert from 'node:assert/strict';
import test from 'node:test';
import { openLogpoints } from '../../../src/chrome/logpoints.js';

test('Chrome logpoints translate coordinates, update resolved locations, and remove exact breakpoints', async () => {
  const calls = [];
  let receive;
  const lease = {
    listen: (handler) => {
      receive = handler;
      return () => calls.push('unlisten');
    },
    acquireDomain: (name) => ({ ready: Promise.resolve(), release: () => calls.push(name + '.release') }),
    async send(method, parameters) {
      calls.push({ method, parameters });
      if (method === 'Debugger.setBreakpointByUrl') return { breakpointId: 'breakpoint', locations: [] };
    },
  };
  const signal = new AbortController().signal;
  const { points, dispose } = await openLogpoints(lease, { signal, marker: 'marker', newId: () => 'logpoint-id' });
  const url = 'https://fixture.test/script.js';
  const point = await points.set({ url, line: 2, column: 3, message: 'test', expressions: ['item + 1'] });
  assert.deepEqual(point, { logpointId: 'logpoint-id', state: 'pending', locations: [] });
  const [{ method, parameters }] = calls;
  assert.equal(method, 'Debugger.setBreakpointByUrl');
  assert.equal(parameters.url, url);
  assert.equal(parameters.lineNumber, 1);
  assert.equal(parameters.columnNumber, 2);
  assert.match(parameters.condition, /return false/);
  assert.match(parameters.condition, /item \+ 1/);
  const location = { scriptId: 'one', lineNumber: 4, columnNumber: 5 };
  receive('Debugger.breakpointResolved', { breakpointId: 'breakpoint', location });
  receive('Debugger.breakpointResolved', { breakpointId: 'breakpoint', location });
  assert.deepEqual(points.list(), [
    { logpointId: 'logpoint-id', state: 'resolved', locations: [{ line: 5, column: 6 }] },
  ]);
  assert.equal(points.has('logpoint-id'), true);
  receive('Debugger.globalObjectCleared', {});
  assert.deepEqual(points.list(), [point]);
  assert.equal(await points.remove('unknown'), false);
  await dispose();
  assert.deepEqual(calls.slice(-3), [
    'unlisten',
    { method: 'Debugger.removeBreakpoint', parameters: { breakpointId: 'breakpoint' } },
    'Debugger.release',
  ]);
});
