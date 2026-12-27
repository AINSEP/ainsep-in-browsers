import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { evaluateInPage } from '../../../src/chrome/evaluate.js';
import { createChromePorts } from '../../../src/chrome/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
const scope = { tabId, origin, documentId: 'doc' };
const mainContext = { id: 1, uniqueId: 'main-context', auxData: { frameId: 'root', isDefault: true } };
const setup = ['attach', 'Page.getFrameTree', 'Runtime.enable'];

function fakeChrome(reply = () => ({})) {
  const state = {
    frames: [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: `${origin}/` }],
    contexts: [mainContext],
  };
  const calls = [];
  const events = new Set();
  function emit(method, params, source = { tabId }) {
    for (const listener of events) listener(source, method, params);
  }
  const api = {
    webNavigation: { getAllFrames: async () => state.frames },
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: {
        addListener: (listener) => events.add(listener),
        removeListener: (listener) => events.delete(listener),
      },
      attach: async () => calls.push(['attach']),
      detach: async () => calls.push(['detach']),
      async sendCommand(_target, method, params) {
        calls.push([method, params]);
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root' } } };
        if (method === 'Runtime.enable') {
          for (const context of state.contexts) emit('Runtime.executionContextCreated', { context });
        }
        return (await reply(method, params, state)) ?? {};
      },
    },
  };
  const methods = () => calls.map(([method]) => method);
  const run = (expression = '1 + 1', options = {}) =>
    createChromePorts(api).devtools.evaluate({ ...scope, expression, ...options });
  return { api, calls, state, methods, run, emit, events };
}

function evaluating(result) {
  return (method) => (method === 'Runtime.evaluate' ? result : undefined);
}

test('evaluation runs once like the DevTools console and returns a primitive as JSON text', async () => {
  const { calls, methods, run, state, events, emit } = fakeChrome((method) => {
    if (method === 'Runtime.enable') {
      const params = { context: { ...mainContext, uniqueId: 'other-target' } };
      emit('Runtime.executionContextCreated', params, { tabId: tabId + 1 });
      emit('Runtime.executionContextCreated', params, { tabId, sessionId: 'iframe' });
      emit('Runtime.executionContextDestroyed', { executionContextId: 2 });
    }
    if (method === 'Runtime.evaluate') return { result: { type: 'string', value: 'hi "there"' } };
  });
  state.contexts.push(
    { id: 2, uniqueId: 'isolated', auxData: { frameId: 'root', isDefault: false } },
    { id: 3, uniqueId: 'subframe', auxData: { frameId: 'child', isDefault: true } },
    { id: 4, uniqueId: 'no-frame' },
  );
  assert.deepEqual(await run('document.title'), { type: 'string', value: '"hi \\"there\\""' });
  const [, options] = calls.find(([method]) => method === 'Runtime.evaluate');
  assert.deepEqual(options, {
    expression: 'document.title',
    uniqueContextId: mainContext.uniqueId,
    objectGroup: 'ainsep-evaluate',
    replMode: true,
    awaitPromise: true,
    returnByValue: false,
    userGesture: true,
    allowUnsafeEvalBlockedByCSP: true,
    timeout: 30_000,
  });
  assert.deepEqual(methods(), [
    ...setup,
    'Runtime.evaluate',
    'Runtime.releaseObjectGroup',
    'Runtime.disable',
    'detach',
  ]);
  assert.equal(events.size, 0);
});

test('a caller with longer work sets its own evaluation timeout', async () => {
  const { calls, run } = fakeChrome(evaluating({ result: { type: 'number', value: 1 } }));
  await run('slow()', { timeoutMs: 90_000 });
  const [, options] = calls.find(([method]) => method === 'Runtime.evaluate');
  assert.equal(options.timeout, 90_000);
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

test('collections list their items beside the description Chrome gives them', async () => {
  for (const [subtype, description, value] of [
    ['map', 'Map(1)', [['a', 1]]],
    ['set', 'Set(2)', [1, 2]],
    ['typedarray', 'Uint8Array(2)', [3, 4]],
  ]) {
    const { calls, run } = fakeChrome((method) => {
      if (method === 'Runtime.evaluate')
        return { result: { type: 'object', subtype, objectId: 'items', description, className: 'Items' } };
      if (method === 'Runtime.callFunctionOn')
        return { result: { type: 'object', subtype: 'array', description: 'Array', value } };
    });
    assert.deepEqual(await run(), { type: 'object', subtype, description, value: JSON.stringify(value) });
    const [, copy] = calls.find(([method]) => method === 'Runtime.callFunctionOn');
    assert.equal(copy.functionDeclaration, 'function () { return [...this]; }');
  }
});

test('objects that cannot be copied fall back to their description', async () => {
  const array = { type: 'object', subtype: 'array', objectId: 'array-1', description: 'Array(2)' };
  const failing = fakeChrome((method) => {
    if (method === 'Runtime.evaluate') return { result: array };
    if (method === 'Runtime.callFunctionOn') throw new Error('Object reference chain is too long');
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
    [{ text: 'Uncaught', exception: { type: 'string', value: 'x' } }, 'x'],
    [{ text: 'Uncaught', exception: { type: 'object', subtype: 'null', value: null } }, 'null'],
    [{ text: 'Uncaught', exception: { type: 'undefined' } }, 'Uncaught'],
    [{ text: 'Uncaught SyntaxError' }, 'Uncaught SyntaxError'],
    [{}, 'Uncaught'],
  ]) {
    const { run } = fakeChrome(evaluating({ result: { type: 'object' }, exceptionDetails }));
    assert.deepEqual(await run('x'), { exception });
  }
});

test('long values are cut to the reply bound and marked truncated', async () => {
  const { run } = fakeChrome(evaluating({ result: { type: 'string', value: `é"${'x'.repeat(300_000)}` } }));
  const result = await run();
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.value)) <= 256 * 1024, 'the encoded value fits the bound');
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

test('evaluation requires a context for the verified main frame', async () => {
  const { run, state, events, methods } = fakeChrome();
  state.contexts = [];
  await assert.rejects(run(), /could not identify the shared page/);
  assert.deepEqual(methods(), [...setup, 'Runtime.disable', 'detach']);
  assert.equal(events.size, 0);
});

test('a replacement context during verification does not get the requested script', async () => {
  const { run, emit, methods } = fakeChrome();
  let checks = 0;
  const check = () => {
    if (++checks !== 2) return;
    emit('Runtime.executionContextDestroyed', { executionContextId: mainContext.id });
    emit('Runtime.executionContextCreated', { context: { ...mainContext, uniqueId: 'next-context' } });
  };
  await assert.rejects(run('1', { check }), /could not identify the shared page/);
  assert.deepEqual(methods(), [...setup, 'Runtime.disable', 'detach']);
});

test('a main context cleared during verification is unavailable even before webNavigation reports the new page', async () => {
  const { run, emit, methods } = fakeChrome();
  let checks = 0;
  const check = () => {
    if (++checks === 2) emit('Runtime.executionContextsCleared');
  };
  await assert.rejects(run('1', { check }), /could not identify the shared page/);
  assert.deepEqual(methods(), [...setup, 'Runtime.disable', 'detach']);
});

test('navigation at dispatch uses the original unique context and never retries evaluation', async () => {
  const { run, methods } = fakeChrome((method, params, state) => {
    if (method !== 'Runtime.evaluate') return;
    state.frames = [{ ...state.frames[0], documentId: 'next' }];
    assert.equal(params.uniqueContextId, mainContext.uniqueId);
    throw new Error('Cannot find context with specified id');
  });
  await assert.rejects(run(), /Cannot find context/);
  assert.deepEqual(methods(), [
    ...setup,
    'Runtime.evaluate',
    'Runtime.releaseObjectGroup',
    'Runtime.disable',
    'detach',
  ]);
});

test('cancelling after attach and before sending the script does not terminate execution', async () => {
  const abort = new AbortController();
  const { methods, run, events } = fakeChrome((method) => {
    if (method === 'Runtime.enable') abort.abort(new Error('Cancelled'));
  });
  await assert.rejects(run('1', { signal: abort.signal }), /Cancelled/);
  assert.deepEqual(methods(), [...setup, 'Runtime.disable', 'detach']);
  assert.equal(events.size, 0);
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
  assert.deepEqual(methods(), [
    ...setup,
    'Runtime.evaluate',
    'Runtime.terminateExecution',
    'Runtime.disable',
    'detach',
  ]);
  finished.resolve({ exceptionDetails: { text: 'Execution was terminated' } });
  await assert.rejects(running, /Cancelled/, 'report the cancellation instead of the terminated run');
  assert.equal(methods().includes('Runtime.releaseObjectGroup'), false, 'a closed lease sends nothing more');
});

test('cancelling after the evaluation result arrives does not terminate execution', async () => {
  const copy = Promise.withResolvers();
  const { methods, run } = fakeChrome((method) => {
    if (method === 'Runtime.evaluate') return { result: { type: 'object', objectId: 'obj' } };
    if (method === 'Runtime.callFunctionOn') return copy.promise;
  });
  const abort = new AbortController();
  const running = run('({ a: 1 })', { signal: abort.signal });
  await setImmediate();
  assert.equal(methods().at(-1), 'Runtime.callFunctionOn');
  abort.abort(new Error('Cancelled'));
  copy.resolve({ result: { type: 'object', value: { a: 1 } } });
  await assert.rejects(running, /Cancelled/);
  assert.deepEqual(methods(), [...setup, 'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.disable', 'detach']);
});

test('evaluation leaves Runtime enabled for active logging and disables it for a dialog-only session', async () => {
  const { api, run, methods } = fakeChrome(evaluating({ result: { type: 'undefined' } }));
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  const log = await acquireDebugger(api, { tabId, kind: 'log' });
  await log.acquireDomain('Runtime').ready;
  await run();
  assert.equal(methods().filter((method) => method === 'Runtime.enable').length, 1);
  assert.equal(methods().includes('Runtime.disable'), false);
  assert.equal(methods().at(-1), 'Runtime.releaseObjectGroup');
  await log.close();

  await run();
  assert.equal(methods().at(-1), 'Runtime.disable');
  await watch.close();
  assert.equal(methods().at(-1), 'detach');
});

test('an aborted evaluation releases objects on a shared debugger', async () => {
  const finished = Promise.withResolvers();
  const { api, methods, run } = fakeChrome((method) => (method === 'Runtime.evaluate' ? finished.promise : undefined));
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  const abort = new AbortController();
  const running = run('1', { signal: abort.signal });
  await setImmediate();
  abort.abort(new Error('Cancelled'));
  await setImmediate();
  assert.deepEqual(methods().slice(-3), [
    'Runtime.terminateExecution',
    'Runtime.releaseObjectGroup',
    'Runtime.disable',
  ]);
  finished.resolve({ result: { type: 'undefined' } });
  await assert.rejects(running, /Cancelled/);
  await watch.close();
});

test('the Chrome evaluator supplies the complete serialization to generated output', async () => {
  const value = 'a'.repeat(300_000);
  const { run } = fakeChrome(evaluating({ result: { type: 'string', value } }));
  assert.equal((await run('document.title', { complete: true })).value, JSON.stringify(value));
});
