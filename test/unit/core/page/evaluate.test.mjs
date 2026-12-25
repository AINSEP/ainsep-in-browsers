import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRequestedPageScript as run } from '../../../../src/core/page/evaluate.js';

test('a script returns its last expression and primitives as JSON text', async () => {
  assert.deepEqual(await run('1 + 1'), { type: 'number', value: '2' });
  assert.deepEqual(await run('const a = "x"; a + "y";'), { type: 'string', value: '"xy"' });
  assert.deepEqual(await run('true'), { type: 'boolean', value: 'true' });
  assert.deepEqual(await run('undefined'), { type: 'undefined' });
  assert.deepEqual(await run('null'), { type: 'object', value: 'null' });
  assert.deepEqual(await run('({ a: [1, null] })'), { type: 'object', value: '{"a":[1,null]}' });
  assert.deepEqual(await run('[1, "two"]'), { type: 'object', value: '[1,"two"]' });
});

test('values without a JSON form keep a description', async () => {
  assert.deepEqual(await run('10n'), { type: 'bigint', description: '10n' });
  assert.deepEqual(await run('-0'), { type: 'number', description: '-0' });
  assert.deepEqual(await run('NaN'), { type: 'number', description: 'NaN' });
  assert.deepEqual(await run('-Infinity'), { type: 'number', description: '-Infinity' });
  assert.deepEqual(await run('Symbol("s")'), { type: 'symbol', description: 'Symbol(s)' });
  assert.deepEqual(await run('(function named() { return 1; })'), {
    type: 'function',
    description: 'function named() { return 1; }',
  });
  assert.deepEqual(await run('new Date(0)'), { type: 'object', subtype: 'date', description: String(new Date(0)) });
  assert.deepEqual(await run('/a+/g'), { type: 'object', subtype: 'regexp', description: '/a+/g' });
  assert.deepEqual(await run('new WeakMap()'), { type: 'object', subtype: 'weakmap', description: 'WeakMap' });
  assert.deepEqual(await run('({ nodeType: 1, nodeName: "DIV" })'), {
    type: 'object',
    subtype: 'node',
    description: 'div',
  });
  const error = await run('new TypeError("bad")');
  assert.equal(error.subtype, 'error');
  assert.match(error.description, /^TypeError: bad\n/);
  const bare = await run('Object.assign(new Error("plain"), { stack: "" })');
  assert.deepEqual(bare, { type: 'object', subtype: 'error', description: 'Error: plain' });
});

test('collections list their items beside a description', async () => {
  for (const [script, subtype, description, value] of [
    ['new Map([["a", { b: 1 }]])', 'map', 'Map(1)', '[["a",{"b":1}]]'],
    ['new Set([1, "two"])', 'set', 'Set(2)', '[1,"two"]'],
    ['new Uint8Array([1, 2, 255])', 'typedarray', 'Uint8Array(3)', '[1,2,255]'],
    ['new Map()', 'map', 'Map(0)', '[]'],
  ])
    assert.deepEqual(await run(script), { type: 'object', subtype, description, value });
  assert.deepEqual(await run('new BigInt64Array(1)'), {
    type: 'object',
    subtype: 'typedarray',
    description: 'BigInt64Array(1)',
  });
});

test('objects that cannot be copied as JSON are described by their constructor', async () => {
  assert.deepEqual(await run('const cyclic = []; cyclic.push(cyclic); cyclic'), {
    type: 'object',
    subtype: 'array',
    description: 'Array(1)',
  });
  assert.deepEqual(await run('class Point { constructor() { this.self = this; } }; new Point()'), {
    type: 'object',
    description: 'Point',
  });
  assert.deepEqual(await run('const bare = Object.create(null); bare.self = bare; bare'), {
    type: 'object',
    description: 'Object',
  });
  assert.deepEqual(await run('({ toJSON() {} })'), { type: 'object', description: 'Object' });
  assert.deepEqual(await run('({ big: 1n })'), { type: 'object', description: 'Object' });
});

test('top-level await returns an expression value or a return statement', async () => {
  assert.deepEqual(await run('await Promise.resolve(4);'), { type: 'number', value: '4' });
  assert.deepEqual(await run('const value = await Promise.resolve(5);\nreturn value * 2;'), {
    type: 'number',
    value: '10',
  });
  assert.deepEqual(await run('await Promise.resolve(); 3'), { type: 'undefined' });
  assert.deepEqual(await run('Promise.resolve("later")'), { type: 'string', value: '"later"' });
});

test('thrown values are reported as exceptions and the script runs once', async () => {
  globalThis.ainsepRuns = 0;
  const parsed = await run('globalThis.ainsepRuns++; JSON.parse("{")');
  assert.match(parsed.exception, /^SyntaxError: /);
  assert.equal(globalThis.ainsepRuns, 1, 'a runtime SyntaxError does not run the script again');
  delete globalThis.ainsepRuns;
  assert.deepEqual(await run('throw "text"'), { exception: 'Uncaught "text"' });
  assert.deepEqual(await run('throw Symbol("s")'), { exception: 'Uncaught Symbol(s)' });
  assert.deepEqual(await run('throw undefined'), { exception: 'Uncaught undefined' });
  assert.deepEqual(await run('await Promise.reject(7)'), { exception: 'Uncaught 7' });
  assert.match((await run('if (')).exception, /^SyntaxError: /);
});

test('a page policy that refuses compiling strings blocks the script without running it', async (t) => {
  const original = globalThis.Function;
  t.after(() => {
    globalThis.Function = original;
  });
  globalThis.Function = function blocked() {
    throw new EvalError('call to Function() blocked by CSP');
  };
  t.after(() => {
    delete globalThis.ainsepBlockedRuns;
  });
  globalThis.ainsepBlockedRuns = 0;
  assert.deepEqual(await run('++globalThis.ainsepBlockedRuns'), { blocked: true });
  assert.equal(globalThis.ainsepBlockedRuns, 0, 'refused compilation never executes a page script');
});

test('evaluation tolerates unreadable objects and reports DataView byte length', async () => {
  assert.deepEqual(await run('new DataView(new ArrayBuffer(8))'), {
    type: 'object',
    subtype: 'typedarray',
    description: 'DataView(8)',
  });
  assert.deepEqual(await run('({get nodeType(){throw 1}})'), { type: 'object', description: 'Object' });
  assert.deepEqual(await run('const r=Proxy.revocable({},{}); r.revoke();throw r.proxy'), {
    exception: 'Uncaught exception',
  });
});

test('ref evaluation consumes the exact node once and removes its listener', async (t) => {
  const { JSDOM } = await import('jsdom');
  const { globals } = await import('../../../fixtures/panel-dom.mjs');
  const { window } = new JSDOM('<button id="first">Same</button><button id="second">Same</button>');
  t.after(() => window.close());
  const { document } = window;
  globals(t, { window, document });
  const first = document.getElementById('first');
  const second = document.getElementById('second');
  const name = 'unique-ref-handoff';
  const handoff = (phase, expression = 'node => node.id') => run(expression, { name, phase });
  const send = (node) => node.dispatchEvent(new window.Event(name, { bubbles: true, composed: true }));
  assert.deepEqual(await handoff('arm'), { ready: true });
  send(second);
  assert.deepEqual(await handoff('run', 'async node => (++node.tabIndex, node.id)'), {
    type: 'string',
    value: '"second"',
  });
  assert.equal(second.tabIndex, 1);
  assert.equal(first.tabIndex, 0);
  assert.match((await handoff('run')).error, /one exact referenced element/);
  await handoff('arm');
  send(first);
  send(second);
  assert.match((await handoff('run')).error, /one exact referenced element/);
  await handoff('arm');
  send(second);
  assert.match((await handoff('run', '5')).error, /must be a JavaScript function/);
  await handoff('arm');
  assert.deepEqual(await handoff('clear'), { cleared: true });
  send(second);
  assert.match((await handoff('run')).error, /one exact referenced element/);
});
