import assert from 'node:assert/strict';
import test from 'node:test';
import { Script } from 'node:vm';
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
      if (method === 'Runtime.compileScript') return {};
      if (method === 'Debugger.setBreakpointByUrl') return { breakpointId: 'breakpoint', locations: [] };
    },
  };
  const signal = new AbortController().signal;
  const { points, dispose } = await openLogpoints(lease, { signal, marker: 'marker', newId: () => 'logpoint-id' });
  const url = 'https://fixture.test/script.js';
  const point = await points.set({ url, line: 2, column: 3, message: 'test', expressions: ['item + 1'] });
  assert.deepEqual(point, { logpointId: 'logpoint-id', state: 'pending', locations: [] });
  const { method, parameters } = calls.find(({ method }) => method === 'Debugger.setBreakpointByUrl');
  assert.equal(method, 'Debugger.setBreakpointByUrl');
  assert.equal(parameters.url, url);
  assert.equal(parameters.lineNumber, 1);
  assert.equal(parameters.columnNumber, 2);
  assert.match(parameters.condition, /return false/);
  assert.match(parameters.condition, /item \+ 1/);
  assert.doesNotMatch(parameters.condition, /\beval\(/);
  assert.equal(calls.filter(({ method }) => method === 'Runtime.compileScript').length, 2);
  receive('Debugger.paused', {});
  await Promise.resolve();
  assert.equal(calls.at(-1).method, 'Debugger.resume');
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
    { method: 'Debugger.removeBreakpoint', parameters: { breakpointId: 'breakpoint' } },
    'Debugger.release',
    'unlisten',
  ]);
});

test('expressions that escape a compile context are rejected before any breakpoint is installed', async () => {
  const calls = [];
  const lease = {
    listen: () => () => {},
    acquireDomain: () => ({ ready: Promise.resolve(), release: async () => {} }),
    async send(method, parameters) {
      calls.push({ method, parameters });
      try {
        new Script(parameters.expression);
        return {};
      } catch {
        return { exceptionDetails: {} };
      }
    },
  };
  const options = { signal: new AbortController().signal, marker: 'marker', newId: () => 'point' };
  const { points, dispose } = await openLogpoints(lease, options);
  await assert.rejects(
    points.set({ url: 'https://fixture.test/script', line: 1, message: 'fixture', expressions: ['1); (2'] }),
    /Invalid logpoint expression/,
  );
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['Runtime.compileScript', 'Runtime.compileScript'],
  );
  assert.ok(calls.every(({ parameters }) => parameters.persistScript === false));
  await dispose();
});

test('logpoints remove exact resolved positions and recover when Chrome refuses to resume or disable', async () => {
  let receive;
  let recovered = 0;
  let closed = 0;
  let domainFails = false;
  let recoveryFails = false;
  let includeLocations = true;
  const lease = {
    listen(handler) {
      receive = handler;
      return () => closed++;
    },
    acquireDomain: () => ({
      ready: Promise.resolve(),
      release: async () => {
        if (domainFails) throw new Error('Debugger disable failed');
      },
    }),
    recover: async () => {
      recovered++;
      if (recoveryFails) throw new Error('Debugger recovery failed');
      return ['log', 'routes'];
    },
    async send(method) {
      if (method === 'Debugger.resume') throw new Error('Resume failed');
      return {
        breakpointId: 'vendor',
        ...(includeLocations && { locations: [{ scriptId: 'one', lineNumber: 1, columnNumber: 0 }] }),
      };
    },
  };
  const reported = [];
  const options = {
    signal: new AbortController().signal,
    marker: 'id',
    newId: () => 'point',
    report: (kinds) => reported.push(kinds),
  };
  const { points, dispose } = await openLogpoints(lease, options);
  const point = await points.set({ url: 'https://fixture.test/script', line: 2, message: 'fixture' });
  assert.equal(point.state, 'resolved');
  assert.equal(await points.remove(point.logpointId), true);
  assert.deepEqual(points.list(), []);
  receive('Debugger.breakpointResolved', { breakpointId: 'vendor', location: point.locations[0] });
  includeLocations = false;
  assert.equal(
    (await points.set({ url: 'https://fixture.test/script', line: 2, message: 'fixture' })).state,
    'pending',
  );
  receive('Debugger.paused', {});
  await new Promise(setImmediate);
  assert.equal(recovered, 1);
  assert.deepEqual(reported, [['log', 'routes']]);
  recoveryFails = true;
  receive('Debugger.paused', {});
  await new Promise(setImmediate);
  assert.equal(recovered, 2);
  assert.equal(reported.length, 1);
  recoveryFails = false;
  domainFails = true;
  await assert.rejects(dispose(), /disable failed/);
  assert.equal(recovered, 3);
  assert.deepEqual(reported, [
    ['log', 'routes'],
    ['log', 'routes'],
  ]);
  recoveryFails = true;
  await assert.rejects(dispose(), /recovery failed/);
  assert.equal(reported.length, 2);
  recoveryFails = false;
  options.report = undefined;
  await assert.rejects(dispose(), /disable failed/);
  lease.recover = undefined;
  await assert.rejects(dispose(), /disable failed/);
  assert.equal(closed, 0, 'the pause listener remains until disable succeeds or the lease closes');
});

test('aborted logpoint setup releases the debugger domain and removes its pause listener', async () => {
  const closed = [];
  const lease = {
    listen: () => () => closed.push('listener'),
    acquireDomain: () => ({ ready: Promise.resolve(), release: async () => closed.push('domain') }),
  };
  const signal = AbortSignal.abort(new Error('Share ended'));
  await assert.rejects(openLogpoints(lease, { signal }), /Share ended/);
  assert.deepEqual(closed, ['domain', 'listener']);
  lease.acquireDomain = () => ({
    ready: Promise.reject(new Error('Enable failure')),
    release: async () => {
      throw new Error('The domain already ended');
    },
  });
  await assert.rejects(openLogpoints(lease, { signal }), /Enable failure/);
});
