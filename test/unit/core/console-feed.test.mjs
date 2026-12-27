import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, maxEntries, maxLogReplyBytes, readActivity } from '../../../src/core/activity-log.js';
import { createConsoleFeed, safeConsoleText } from '../../../src/core/console-feed.js';

test('console subscriptions wait for object copies and share their ordered cursor with retained entries', async () => {
  const activity = createActivity(100);
  let id = 0;
  const feed = createConsoleFeed(activity.console, () => String(++id));
  const events = [];
  const wait = Promise.withResolvers();
  const subscription = feed.subscribe({ pattern: 'event', onlyErrors: true, emit: (event) => events.push(event) });
  assert.deepEqual(subscription, { subscriptionId: '2', generation: '1', nextSequence: 0, tracking: true });
  const first = feed.append({ level: 'error', text: 'event first', origin: 'https://fixture.test' }, wait.promise);
  feed.append({ level: 'info', text: 'event ignored' });
  feed.append({ level: 'error', text: 'event second' });
  assert.equal(events.length, 0);
  first.text = safeConsoleText('event first {"password":"fake-credential","card":"4111 1111 1111 1111"}');
  wait.resolve();
  await wait.promise;
  assert.deepEqual(
    events.map(({ sequence }) => sequence),
    [1, 3],
  );
  assert.ok(events[0].entry.text.includes('redacted'));
  assert.ok(!events[0].entry.text.includes('fake-credential'));
  assert.ok(!events[0].entry.text.includes('4111'));
  const result = readActivity(activity, { origin: 'https://other.test', cursor: true, kind: 'console', after: 1 });
  assert.deepEqual(
    result.entries.map(({ sequence }) => sequence),
    [2, 3],
  );
  assert.deepEqual(feed.cursor(), { generation: '1', nextSequence: 3 });
  assert.equal(feed.unsubscribe(subscription.subscriptionId), true);
  assert.equal(feed.unsubscribe(subscription.subscriptionId), false);
});

test('a console subscription reports when its requested sequence is older than the retained buffer', () => {
  const { console } = createActivity(100);
  const feed = createConsoleFeed(console, () => 'id');
  for (let index = 0; index <= maxEntries; index++) feed.append({ level: 'info', text: 'old' });
  const events = [];
  feed.subscribe({ after: 0, pattern: 'new', emit: (event) => events.push(event) });
  feed.append({ level: 'info', text: 'new' });
  assert.equal(events[0].gap, true);
  assert.equal(events[0].after, 0);
  assert.equal(events[1].entry.text, 'new');
});

test('paginated cursor reads advance from the oldest unread event without skipping the retained middle', () => {
  const activity = createActivity(0);
  const feed = createConsoleFeed(activity.console, () => 'generation');
  for (const text of ['first', 'second', 'third']) feed.append({ level: 'info', text });
  const result = readActivity(activity, { origin: '', kind: 'console', cursor: true, after: 0, limit: 2 });
  assert.deepEqual(
    result.entries.map(({ text }) => text),
    ['first', 'second'],
  );
  const cursor = feed.cursor(result);
  assert.deepEqual(cursor, { generation: 'generation', nextSequence: 2, highWaterMark: 3 });
  const rest = readActivity(activity, {
    origin: '',
    kind: 'console',
    cursor: true,
    after: cursor.nextSequence,
    limit: 2,
  });
  assert.deepEqual(
    rest.entries.map(({ text }) => text),
    ['third'],
  );
});

test('console diagnostic text masks nested sensitive containers and preserves the rest of the log message', () => {
  const body =
    'prefix {"password":{"value":"nested-secret","list":[{"code":"another-secret"}]},"label":"kept"} followed';
  const text = safeConsoleText(body);
  assert.ok(!text.includes('-secret'));
  assert.match(text, /prefix .*\[redacted\].*kept.* followed/);
  assert.deepEqual(JSON.parse(safeConsoleText('{"token":{"value":"nested-secret"},"plain":"kept"}')), {
    token: '[redacted]',
    plain: 'kept',
  });
  const ordinary = ' { "label": "kept with original spacing" } ';
  assert.equal(safeConsoleText(ordinary), ordinary);
  const compact = "prefix password:{value:'secret } still inside', nested:[1]} rest";
  assert.equal(safeConsoleText(compact), 'prefix password:"[redacted]" rest');
});

test('a dropped worker batch creates a cursor gap in sequence order', () => {
  const { console } = createActivity(0);
  const feed = createConsoleFeed(console, () => 'id');
  const events = [];
  feed.subscribe({ emit: (event) => events.push(event) });
  feed.append({ text: 'before' });
  feed.skip(5);
  feed.append({ text: 'after' });
  assert.deepEqual(
    events.map(({ sequence }) => sequence),
    [1, 6, 7],
  );
  assert.equal(events[1].gap, true);
  assert.deepEqual(feed.cursor().lastGap, { after: 1, sequence: 6 });
});

test('console cursor source filters include worker events only when requested and keep legacy logpoint metadata', () => {
  const activity = createActivity(0);
  const feed = createConsoleFeed(activity.console, () => 'generation');
  const options = { origin: 'https://fixture.test', level: 'debug' };
  feed.append({ ...options, text: 'page' });
  feed.append({ ...options, text: 'worker', source: 'service_worker' });
  feed.append({ ...options, text: 'logpoint', source: 'logpoint', logpointId: 'point' });
  const legacy = readActivity(activity, { kind: 'console', origin: options.origin });
  assert.deepEqual(
    legacy.entries.map(({ source, text }) => [source, text]),
    [
      [undefined, 'page'],
      ['logpoint', 'logpoint'],
    ],
  );
  const read = (source) => readActivity(activity, { kind: 'console', cursor: true, after: 0, source });
  assert.deepEqual(
    read('service_worker').entries.map(({ sequence }) => sequence),
    [2],
  );
  assert.deepEqual(
    read('all').entries.map(({ sequence }) => sequence),
    [1, 2, 3],
  );
});

test('live events cut a very long message and address that a read still returns whole', () => {
  const activity = createActivity(0);
  const feed = createConsoleFeed(activity.console, () => 'generation');
  const events = [];
  feed.subscribe({ emit: (event) => events.push(event) });
  const text = 'x'.repeat(maxLogReplyBytes + 1);
  const url = `https://fixture.test/${'a'.repeat(maxLogReplyBytes)}`;
  feed.append({ level: 'info', text: 'older', origin: '' });
  feed.append({ level: 'info', text, url, origin: '' });
  const live = events[1].entry;
  assert.ok(live.text.endsWith('…') && live.text.length < text.length);
  assert.ok(live.url.endsWith('…') && live.url.length < url.length);
  const { entries, truncated } = readActivity(activity, { origin: '', kind: 'console' });
  assert.deepEqual(entries, [{ level: 'info', text, url }]);
  assert.equal(truncated, true);
});
