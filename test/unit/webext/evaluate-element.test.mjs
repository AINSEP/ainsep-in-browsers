import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { evaluateElement } from '../../../src/webext/evaluate-element.js';
import { mainWorldOperation } from '../../../src/webext/page-operation.js';
import { globals } from '../../fixtures/panel-dom.mjs';

const eventName = 'fixture-exact-element';

function fixture(t) {
  const { window } = new JSDOM('<button id="first">Same label</button><button id="second">Same label</button>');
  t.after(() => window.close());
  globals(t, { document: window.document, window });
  const { document } = window;
  const [first, second] = document.querySelectorAll('button');
  const send = (element) => element.dispatchEvent(new window.Event(eventName, { bubbles: true, composed: true }));
  const executeScript = t.mock.fn(async ({ func, args }) => [{ result: await func(...args) }]);
  const api = { scripting: { executeScript } };
  const scope = {
    tabId: 7,
    documentId: 'selected-frame',
    eventName,
    check: async () => {},
    deliver: async () => send(second),
  };
  const run = (expression, overrides = {}) => evaluateElement(api, { ...scope, expression, ...overrides });
  return { run, send, first, second, executeScript };
}

test('the installed listener delivers the exact element once and is cleaned up', async (t) => {
  const { run, first, second, executeScript } = fixture(t);
  const expression = `async (element) => {
    element.dataset.invoked = Number(element.dataset.invoked ?? '0') + 1;
    return [element.id, await Promise.resolve(element.tagName)];
  }`;
  const result = await run(expression);
  assert.deepEqual(JSON.parse(result.value), ['second', 'BUTTON']);
  assert.equal(second.dataset.invoked, '1');
  assert.equal(first.dataset.invoked, undefined);
  const requests = executeScript.mock.calls.map(({ arguments: [request] }) => request);
  assert.deepEqual(
    requests.map(({ args }) => args[1].phase),
    ['arm', 'run', 'clear'],
  );
  assert.ok(requests.every(({ world, target }) => world === 'MAIN' && target.documentIds[0] === 'selected-frame'));
  assert.equal(globalThis[Symbol.for(eventName)], undefined);
});

test('ambiguous events, detachment and a nonfunction expression never call the requested code', async (t) => {
  const { run, send, first, second } = fixture(t);
  const expression = 'element => (element.dataset.invoked = "1")';
  await assert.rejects(
    run(expression, {
      deliver: async () => {
        send(first);
        send(second);
      },
    }),
    /one exact/u,
  );
  await assert.rejects(run(expression, { deliver: async () => send(first.ownerDocument) }), /one exact/u);
  await assert.rejects(run('5'), /must be a JavaScript function/u);
  await assert.rejects(
    run(expression, {
      deliver: async () => {
        send(second);
        second.remove();
      },
    }),
    /one exact/u,
  );
  assert.equal(globalThis[Symbol.for(eventName)], undefined);
  assert.equal(first.dataset.invoked, undefined);
  assert.equal(second.dataset.invoked, undefined);
});

test('failure or cancellation cleans the temporary listener without retrying a script', async (t) => {
  const { run, second, executeScript } = fixture(t);
  const expression = 'element => { element.dataset.invoked = "done"; throw new Error("failed"); }';
  const failure = await run(expression);
  assert.match(failure.exception, /Error: failed/u);
  assert.equal(second.dataset.invoked, 'done');
  const abort = new AbortController();
  const delivery = async () => abort.abort(new Error('Cancelled before execution'));
  await assert.rejects(run(expression, { deliver: delivery, signal: abort.signal }), /Cancelled before execution/u);
  assert.equal(executeScript.mock.calls.at(-1).arguments[0].args[1].phase, 'clear');
  assert.equal(globalThis[Symbol.for(eventName)], undefined);
});

test('exact-document scripts distinguish execution refusal, missing replies and CSP blocks', async () => {
  const scope = {
    tabId: 7,
    documentId: 'frame',
    eventName,
    expression: 'element => element.id',
    check: async () => {},
    deliver: async () => {},
  };
  const executeScript = test.mock.fn(async () => []);
  const api = { scripting: { executeScript } };
  await assert.rejects(mainWorldOperation(api, scope, { func: () => {}, args: [] }), /did not answer/u);
  executeScript.mock.mockImplementationOnce(async () => [{ error: new Error('Failed in renderer') }]);
  await assert.rejects(mainWorldOperation(api, scope, { func: () => {}, args: [] }), /renderer/u);
  const phases = [];
  executeScript.mock.mockImplementation(async ({ args }) => {
    const [{ phase }] = args.slice(1);
    phases.push(phase);
    return [{ result: phase === 'run' ? { blocked: true } : {} }];
  });
  await assert.rejects(evaluateElement(api, scope), /content security policy/u);
  assert.deepEqual(phases, ['arm', 'run', 'clear']);
});

test('a malformed ref callback or page CSP is reported without invoking the target', async (t) => {
  const { run, second } = fixture(t);
  const malformed = await run('element => (');
  assert.match(malformed.exception, /SyntaxError/u);
  globals(t, {
    Function: function denied() {
      throw new EvalError('Page CSP');
    },
  });
  await assert.rejects(run('element => element.id'), /content security policy/u);
  assert.equal(second.dataset.invoked, undefined);
});
