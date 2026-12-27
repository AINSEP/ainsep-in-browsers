import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { maxEntries } from '../../../src/core/activity-log.js';
import { consoleText, copyLoggedObjects, settleCopies } from '../../../src/chrome/console-values.js';

const text = (value) => ({ type: 'string', value });
const number = (value) => ({ type: 'number', value });
const object = (objectId, extra = {}) => ({ type: 'object', objectId, description: 'Object', ...extra });
const array = (objectId, length) => object(objectId, { subtype: 'array', description: `Array(${length})` });
const own = (name, value) => ({ name, value, enumerable: true });

// Answers Runtime.getProperties from a map of object IDs to property descriptors.
function fakeDebugger(properties) {
  const requests = [];
  async function send(method, { objectId, ownProperties }) {
    requests.push([method, objectId, ownProperties]);
    if (!properties[objectId]) throw new Error('Could not find object with given id');
    return { result: properties[objectId] };
  }
  return { send, requests, copies: new Set() };
}

async function logged(properties, args) {
  const source = fakeDebugger(properties);
  let result;
  copyLoggedObjects(source, args, (value) => {
    result = value;
  });
  await settleCopies(source.copies);
  assert.equal(source.copies.size, 0);
  return { text: result, requests: source.requests };
}

test('logged objects and arrays are read as JSON text', async () => {
  const properties = {
    root: [
      own('id', number(1)),
      own('name', text('Ann "A"')),
      own('none', { type: 'object', subtype: 'null', value: null }),
      own('items', array('items', 4)),
      own('big', { type: 'bigint', unserializableValue: '10n' }),
      own('when', object('when', { subtype: 'date', description: 'Today' })),
      own('skipped', { type: 'undefined' }),
      own('method', { type: 'function', objectId: 'f', description: 'method() {}' }),
      { name: 'hidden', value: number(2), enumerable: false },
      { name: 'computed', get: { type: 'function' }, enumerable: true },
      { name: 'Symbol(key)', value: number(3), enumerable: true, symbol: { type: 'symbol' } },
    ],
    items: [
      own('0', number(5)),
      own('1', object('leaf')),
      own('2', { type: 'undefined' }),
      own('3', { type: 'symbol', description: 'Symbol(s)' }),
      { name: 'length', value: number(4), enumerable: false },
    ],
    leaf: [own('ok', { type: 'boolean', value: true })],
  };
  const { text: result, requests } = await logged(properties, [text('user'), object('root')]);
  assert.equal(
    result,
    `user ${JSON.stringify({
      id: 1,
      name: 'Ann "A"',
      none: null,
      items: [5, { ok: true }, null, null],
      big: '10n',
      when: 'Today',
    })}`,
  );
  assert.deepEqual(requests, [
    ['Runtime.getProperties', 'root', true],
    ['Runtime.getProperties', 'items', true],
    ['Runtime.getProperties', 'leaf', true],
  ]);
});

test('an object that Chrome no longer has keeps its description', async () => {
  const { text: result } = await logged({ kept: [own('a', number(1))] }, [object('gone'), object('kept')]);
  assert.equal(result, 'Object {"a":1}');
});

test('Chrome masks nested diagnostic values before formatting arguments and object copies', async () => {
  const inline = { type: 'object', value: { token: { nested: 'inline-secret' }, visible: true } };
  assert.equal(consoleText([inline]), '{"token":"[redacted]","visible":true}');
  const properties = {
    root: [own('password', object('nested')), own('settings', text('{"cardNumber":{"suffix":"string-secret"}}'))],
    nested: [own('value', text('copy-secret'))],
  };
  const { text: outcome } = await logged(properties, [text('event'), object('root')]);
  assert.deepEqual(JSON.parse(outcome.slice('event '.length)), {
    password: '[redacted]',
    settings: '{"cardNumber":"[redacted]"}',
  });
});

test('an object without readable properties keeps its class name', async () => {
  const properties = {
    response: [],
    empty: [],
    holder: [own('reply', object('response', { description: 'Response' }))],
  };
  const args = [object('response', { description: 'Response' }), object('empty'), object('holder'), array('empty', 0)];
  assert.equal((await logged(properties, args)).text, 'Response {} {"reply":"Response"} []');
});

test('nesting and object count are bounded', async () => {
  const cycle = { self: [own('self', object('self'))] };
  const nested = await logged(cycle, [object('self')]);
  assert.equal(nested.text, `${'{"self":'.repeat(32)}"Object"${'}'.repeat(32)}`);
  const wide = { list: Array.from({ length: 5010 }, (_, index) => own(String(index), object('row'))), row: [] };
  const rows = await logged(wide, [array('list', 5010)]);
  assert.equal(rows.requests.length, 5000, 'one round trip for each copied object');
  assert.deepEqual(JSON.parse(rows.text).slice(4998), [{}, ...Array(11).fill('Object')]);
});

test('primitives, collections and very long arrays are not copied', async () => {
  const args = [
    text('a'),
    { type: 'number', unserializableValue: 'NaN' },
    { type: 'undefined' },
    { type: 'object', description: 'Object' },
    object('map', { subtype: 'map', description: 'Map(2)' }),
    array('long', 100_001),
    object('odd', { subtype: 'array', description: undefined }),
  ];
  assert.equal(consoleText(args), 'a NaN undefined Object Map(2) Array(100001) object');
  assert.deepEqual(await logged({}, args), { text: undefined, requests: [] });
});

test('a page that logs faster than Chrome replies does not queue more copies', async () => {
  const release = Promise.withResolvers();
  const source = { copies: new Set(), send: () => release.promise };
  let written = 0;
  for (let index = 0; index <= maxEntries; index++) copyLoggedObjects(source, [object('o')], () => written++);
  assert.equal(source.copies.size, maxEntries);
  release.resolve({ result: [] });
  await settleCopies(source.copies);
  assert.equal(written, maxEntries);
});

test('a read stops waiting when the page holds the replies back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = { copies: new Set(), send: () => new Promise(() => {}) };
  copyLoggedObjects(source, [object('o')], () => assert.fail('the copy never finishes'));
  let settled = false;
  const settling = settleCopies(source.copies).then(() => {
    settled = true;
  });
  await setImmediate();
  assert.equal(settled, false);
  t.mock.timers.tick(5000);
  await settling;
});
