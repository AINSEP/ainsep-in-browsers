import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRequestedPageScript } from '../../../src/core/page/evaluate.js';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
const scope = { tabId, origin, documentId: 'doc' };

function fakeFirefox(reply) {
  const state = { frames: [{ frameId: 0, documentId: 'doc', url: `${origin}/` }] };
  const calls = [];
  const api = {
    webNavigation: { getAllFrames: async () => state.frames },
    scripting: {
      async executeScript(options) {
        calls.push(options);
        return reply(options, state);
      },
    },
  };
  const run = (expression = '1 + 1', options = {}) =>
    createFirefoxPorts(api).devtools.evaluate({ ...scope, expression, ...options });
  return { api, calls, state, run };
}

const returning = (result) => async () => [{ documentId: 'doc', frameId: 0, result }];

test('Firefox runs the requested script once in the main world of the shared document', async () => {
  const { calls, run } = fakeFirefox(returning({ type: 'number', value: '2' }));
  assert.deepEqual(await run('1 + 1'), { type: 'number', value: '2' });
  assert.deepEqual(calls, [
    {
      target: { tabId, documentIds: ['doc'] },
      world: 'MAIN',
      func: evaluateRequestedPageScript,
      args: ['1 + 1'],
    },
  ]);
});

test('Firefox reports descriptions, undefined and exceptions in the Chrome shape', async () => {
  const cases = [
    [{ type: 'undefined' }, { type: 'undefined' }],
    [
      { type: 'object', subtype: 'map', description: 'Map(1)' },
      { type: 'object', subtype: 'map', description: 'Map(1)' },
    ],
    [
      { type: 'object', subtype: 'set', description: 'Set(1)', value: '[1]' },
      { type: 'object', subtype: 'set', description: 'Set(1)', value: '[1]' },
    ],
    [
      { type: 'object', description: 'Point' },
      { type: 'object', description: 'Point' },
    ],
    [{ exception: 'Uncaught 7' }, { exception: 'Uncaught 7' }],
  ];
  for (const [result, expected] of cases) {
    assert.deepEqual(await fakeFirefox(returning(result)).run(), expected);
  }
});

test('Firefox shortens values to the reply budget', async () => {
  const long = JSON.stringify('x'.repeat(300_000));
  const result = await fakeFirefox(returning({ type: 'string', value: long })).run();
  assert.equal(result.truncated, true);
  assert.ok(result.value.length < long.length);
});

test('Firefox names a page policy that blocks the script', async () => {
  await assert.rejects(fakeFirefox(returning({ blocked: true })).run(), /content security policy/);
});

test('Firefox reports navigation after or during the script', async () => {
  const navigated = fakeFirefox(async (_options, state) => {
    state.frames = [{ frameId: 0, documentId: 'next', url: `${origin}/next` }];
    return [{ documentId: 'doc', frameId: 0, result: { type: 'undefined' } }];
  });
  assert.deepEqual(await navigated.run(), { type: 'undefined', navigated: true });
  const lost = fakeFirefox(async (_options, state) => {
    state.frames = [];
    return [];
  });
  assert.deepEqual(await lost.run(), { navigated: true });
  const rejected = (frames) =>
    fakeFirefox(async (_options, state) => {
      state.frames = frames ?? state.frames;
      throw new Error('Firefox failed to inject.');
    });
  assert.deepEqual(await rejected([]).run(), { navigated: true });
  const denied = new Error('Missing host permission');
  const rejectedWithoutNavigation = fakeFirefox(async () => {
    throw denied;
  });
  await assert.rejects(rejectedWithoutNavigation.run(), (error) => error === denied);
  const failed = fakeFirefox(async () => [{ documentId: 'doc', frameId: 0, error: new Error('failed') }]);
  await assert.rejects(failed.run(), { message: 'failed' });
  await assert.rejects(fakeFirefox(async () => []).run(), { message: 'The script did not return a result.' });
});

test('Firefox checks the document before running and stops waiting when cancelled', async () => {
  const changed = fakeFirefox(returning({ type: 'undefined' }));
  changed.state.frames = [{ frameId: 0, documentId: 'other', url: `${origin}/` }];
  await assert.rejects(changed.run(), /shared page changed/);
  assert.equal(changed.calls.length, 0);

  const controller = new AbortController();
  let finish;
  const pending = fakeFirefox(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const running = pending.run('while (true) {}', { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error('Cancelled by the caller.'));
  await assert.rejects(running, /Cancelled by the caller/);
  finish([]);

  const aborted = new AbortController();
  aborted.abort(new Error('Already cancelled.'));
  const already = fakeFirefox(returning({ type: 'undefined' }));
  await assert.rejects(already.run('1', { signal: aborted.signal }), /Already/);
  assert.equal(already.calls.length, 0, 'an already cancelled call never injects');

  const late = new AbortController();
  const settled = fakeFirefox(async () => {
    late.abort(new Error('Cancelled after the script.'));
    return [{ documentId: 'doc', frameId: 0, result: { type: 'undefined' } }];
  });
  await assert.rejects(settled.run('1', { signal: late.signal }), /Cancelled after the script/);

  const quick = new AbortController();
  assert.deepEqual(await fakeFirefox(returning({ type: 'number', value: '1' })).run('1', { signal: quick.signal }), {
    type: 'number',
    value: '1',
  });
});

test('an unavailable frame recheck never replaces the original injection error', async () => {
  const denied = new Error('Missing host permission');
  const browser = fakeFirefox(async () => {
    browser.api.webNavigation.getAllFrames = async () => {
      throw new Error('Frame lookup disconnected');
    };
    throw denied;
  });
  await assert.rejects(browser.run(), (error) => error === denied);
});

test('caller cancellation wins when an injection fails during navigation', async () => {
  const controller = new AbortController();
  const canceled = new Error('Canceled during navigation');
  const browser = fakeFirefox(async () => {
    browser.api.webNavigation.getAllFrames = async () => {
      controller.abort(canceled);
      return [];
    };
    throw new Error('Document unloaded');
  });
  await assert.rejects(browser.run('1', { signal: controller.signal }), (error) => error === canceled);
});

test('the Firefox evaluator supplies the complete serialization to generated output', async () => {
  const value = JSON.stringify('é'.repeat(200_000));
  const { run } = fakeFirefox(returning({ type: 'string', value }));
  assert.equal((await run('document.title', { complete: true })).value, value);
});
