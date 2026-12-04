import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { evaluateInPage } from '../../../src/chrome/evaluate.js';
import { createChromePorts } from '../../../src/chrome/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
const scope = { tabId, origin, documentId: 'doc' };

function fakeChrome(reply = () => ({})) {
  const state = { frames: [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: `${origin}/` }] };
  const calls = [];
  const listeners = { addListener() {}, removeListener() {} };
  const api = {
    webNavigation: { getAllFrames: async () => state.frames },
    debugger: {
      onDetach: listeners,
      onEvent: listeners,
      attach: async () => calls.push(['attach']),
      detach: async () => calls.push(['detach']),
      async sendCommand(_target, method, params) {
        calls.push([method, params]);
        return (await reply(method, params, state)) ?? {};
      },
    },
  };
  const methods = () => calls.map(([method]) => method);
  const run = (expression = '1 + 1', options = {}) =>
    createChromePorts(api).devtools.evaluate({ ...scope, expression, ...options });
  return { api, calls, state, methods, run };
}

function evaluating(result) {
  return (method) => (method === 'Runtime.evaluate' ? result : undefined);
}

test('evaluation runs once like the DevTools console and returns a primitive as JSON text', async () => {
  const { calls, methods, run } = fakeChrome(evaluating({ result: { type: 'string', value: 'hi "there"' } }));
  assert.deepEqual(await run('document.title'), { type: 'string', value: '"hi \\"there\\""' });
  const [, options] = calls.find(([method]) => method === 'Runtime.evaluate');
  assert.deepEqual(options, {
    expression: 'document.title',
    objectGroup: 'ainsep-evaluate',
    replMode: true,
    awaitPromise: true,
    returnByValue: false,
    userGesture: true,
    allowUnsafeEvalBlockedByCSP: true,
    timeout: 30_000,
  });
  assert.deepEqual(methods(), ['attach', 'Runtime.evaluate', 'Runtime.releaseObjectGroup', 'detach']);
});

test('plain objects and arrays are copied by value without running the script again', async () => {
  const reference = { type: 'object', objectId: 'object-1', description: 'Object' };
  const { calls, methods, run } = fakeChrome((method) => {
    if (method === 'Runtime.evaluate') return { result: reference };
    if (method === 'Runtime.callFunctionOn') return { result: { type: 'object', value: { a: [1, null] } } };
  });
  assert.deepEqual(await run('({ a: [1, null] })'), { type: 'object', value: '{"a":[1,null]}' });
  const [, copy] = calls.find(([method]) => method === 'Runtime.callFunctionOn');
  assert.deepEqual(copy, {
    objectId: 'object-1',
    functionDeclaration: 'function () { return this; }',
    returnByValue: true,
  });
  assert.equal(methods().filter((method) => method === 'Runtime.evaluate').length, 1);
});

test('objects that cannot be copied fall back to their description', async () => {
  const array = { type: 'object', subtype: 'array', objectId: 'array-1', description: 'Array(2)' };
  const failing = fakeChrome((method) => {
    if (method === 'Runtime.evaluate') return { result: array };
    throw new Error('Object reference chain is too long');
  });
  assert.deepEqual(await failing.run(), { type: 'object', subtype: 'array', description: 'Array(2)' });
  const throwing = fakeChrome((method) => {
    if (method === 'Runtime.evaluate') return { result: array };
    if (method === 'Runtime.callFunctionOn') return { exceptionDetails: { text: 'Getter threw' } };
  });
  assert.deepEqual(await throwing.run(), { type: 'object', subtype: 'array', description: 'Array(2)' });
});

test('other values report their type and description', async () => {
  for (const [result, expected] of [
    [{ type: 'undefined' }, { type: 'undefined' }],
    [
      { type: 'number', unserializableValue: 'NaN', description: 'NaN' },
      { type: 'number', description: 'NaN' },
    ],
    [
      { type: 'function', objectId: 'f', description: 'function f() {}' },
      { type: 'function', description: 'function f() {}' },
    ],
    [
      { type: 'object', subtype: 'node', objectId: 'n', description: 'div#main' },
      { type: 'object', subtype: 'node', description: 'div#main' },
    ],
    [
      { type: 'symbol', objectId: 's' },
      { type: 'symbol', description: 'symbol' },
    ],
  ]) {
    const { methods, run } = fakeChrome(evaluating({ result }));
    assert.deepEqual(await run(), expected);
    assert.equal(methods().includes('Runtime.callFunctionOn'), false, `${result.type} is not copied`);
  }
});

test('page exceptions are returned as results', async () => {
  for (const [exceptionDetails, exception] of [
    [
      { text: 'Uncaught', exception: { description: 'ReferenceError: x is not defined' } },
      'ReferenceError: x is not defined',
    ],
    [{ text: 'Uncaught SyntaxError' }, 'Uncaught SyntaxError'],
    [{}, 'Uncaught'],
  ]) {
    const { run } = fakeChrome(evaluating({ result: { type: 'object' }, exceptionDetails }));
    assert.deepEqual(await run('x'), { exception });
  }
});

test('long values are cut to the reply bound and marked truncated', async () => {
  const { run } = fakeChrome(evaluating({ result: { type: 'string', value: `é"${'x'.repeat(70_000)}` } }));
  const result = await run();
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.value)) <= 64 * 1024, 'the encoded value fits the bound');
  assert.ok(result.value.startsWith('"é\\"xxx'), 'the start of the value is kept');
});

test('a script that navigates still returns its result', async () => {
  const { run, methods } = fakeChrome((method, _params, state) => {
    if (method !== 'Runtime.evaluate') return;
    state.frames = [{ ...state.frames[0], documentId: 'next' }];
    return { result: { type: 'undefined' } };
  });
  assert.deepEqual(await run('location.reload()'), { type: 'undefined', navigated: true });
  assert.ok(methods().includes('Runtime.releaseObjectGroup'));
});

test('evaluation refuses a changed page before attaching', async () => {
  const { api, calls, state } = fakeChrome();
  state.frames = [{ ...state.frames[0], documentId: 'other' }];
  await assert.rejects(
    evaluateInPage(api, { ...scope, expression: '1', getFrames: async () => state.frames }),
    /shared page changed/,
  );
  assert.deepEqual(calls, []);
});

test('cancelling a running script terminates it before detaching and tolerates a failed release', async () => {
  const finished = Promise.withResolvers();
  const { methods, run } = fakeChrome(async (method) => {
    if (method === 'Runtime.evaluate') return finished.promise;
  });
  const abort = new AbortController();
  const running = run('while (true) {}', { signal: abort.signal });
  await setImmediate();
  abort.abort(new Error('Cancelled'));
  await setImmediate();
  assert.deepEqual(methods(), ['attach', 'Runtime.evaluate', 'Runtime.terminateExecution', 'detach']);
  finished.resolve({ exceptionDetails: { text: 'Execution was terminated' } });
  await assert.rejects(running, /Cancelled/, 'report the cancellation instead of the terminated run');
  assert.equal(methods().includes('Runtime.releaseObjectGroup'), false, 'a closed lease sends nothing more');
});
