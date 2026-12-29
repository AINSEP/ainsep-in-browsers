import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { childRef, controllerFixture, origin, otherOrigin, ref, tabId } from './fixture.mjs';

// Lets pending promise chains settle until the code under test schedules its next poll.
async function nextTimer(timers, pending) {
  let settled;
  pending?.then(
    (value) => (settled = `returned ${JSON.stringify(value)}`),
    (error) => (settled = `failed: ${error.message}`),
  );
  for (let turn = 0; turn < 50 && timers.size === 0; turn += 1) await setImmediate();
  assert.ok(timers.size > 0, `the wait schedules its next poll (the call ${settled ?? 'is still pending'})`);
  return [...timers][0];
}

test('snapshot skips revoked and detached frames', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  const local = { ...child, frameId: 4, documentId: 'local', url: origin + '/iframe' };
  state.frames = [
    { ...child, frameId: 9, documentId: undefined },
    { ...child, frameId: 10, parentDocumentId: 'old', documentId: 'detached' },
    root,
    child,
    local,
  ];
  browser.hasAccess = async (url) => url.origin !== otherOrigin;
  const revoked = await call('browser_snapshot');
  assert.deepEqual(
    revoked.frames.map(({ frameId }) => frameId),
    [root.frameId, local.frameId],
    'omit revoked and detached frames but retain the same-origin frame',
  );
  assert.equal(revoked.skippedFrames, 3, 'count ineligible and permission-denied frames');
  assert.equal(revoked.nextCursor, undefined, 'a whole outline needs no cursor');
});

test('snapshot skips child documents that navigated or detached while reads were pending', async (t) => {
  const { browser, controller, state, root, child, call } = await controllerFixture(t);
  state.frames.push({ ...child, frameId: child.frameId + 1, documentId: 'detached' });
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const run = browser.runInPage;
  browser.runInPage = async (id, documentId, operation) => {
    const result = await run(id, documentId, operation);
    if (documentId === child.documentId) {
      entered.resolve();
      await answer.promise;
    }
    return result;
  };
  const reading = call('browser_snapshot');
  await entered.promise;
  const next = { ...child, documentId: 'replacement' };
  state.frames = [root, next];
  controller.frameChanged({ tabId, ...next });
  answer.resolve();
  const result = await reading;
  assert.deepEqual(
    result.frames.map(({ frameId }) => frameId),
    [root.frameId],
  );
  assert.equal(result.skippedFrames, 2);
  await assert.rejects(call('browser_element', { ref: childRef }), /Stale or unknown/);
});

test('snapshot continues a long outline with its cursor', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  state.frames = [root, child];
  const operations = [];
  const second = ref.replace(':1', ':2');
  const third = ref.replace(':1', ':3');
  browser.runInPage = async (_id, documentId, operation) => {
    operations.push(operation);
    if (documentId !== root.documentId) return { title: 'Embedded', text: 'z'.repeat(9000), elements: [] };
    const elements = [ref, second, third].map((entry) => ({ ref: entry, label: 'x'.repeat(100_000) }));
    return { title: 'Main', text: 'x'.repeat(70_000), elements: elements.slice(operation.offset), omitted: false };
  };
  const first = await call('browser_snapshot', { includeText: true });
  assert.deepEqual(
    first.frames.map(({ text, omitted, textTruncated }) => [text.length, omitted, textTruncated]),
    [
      [64_000, true, true],
      [8_000, false, true],
    ],
  );
  assert.deepEqual(
    first.frames[0].elements.map((element) => element.ref),
    [ref],
  );

  operations.length = 0;
  const rest = await call('browser_snapshot', { cursor: first.nextCursor });
  assert.deepEqual(
    rest.frames[0].elements.map((element) => element.ref),
    [second, third],
  );
  assert.deepEqual(
    operations.map(({ offset, includeText }) => [offset, includeText]),
    [[1, false]],
    'read only the unfinished frame, from its next element and without its text again',
  );
  assert.equal(rest.frames[0].text, undefined);
  assert.equal(rest.frames[0].omitted, false);
  assert.equal(rest.nextCursor, undefined);
  await assert.rejects(call('browser_snapshot', { cursor: first.nextCursor }), /snapshot expired/);
  await assert.doesNotReject(call('browser_element', { ref }), 'an earlier reference stays valid');
  const fresh = await call('browser_snapshot');
  await assert.rejects(call('browser_snapshot', { cursor: first.nextCursor }), /snapshot expired/);
  assert.ok(fresh.nextCursor);
  await assert.rejects(call('browser_snapshot', { cursor: fresh.nextCursor, includeText: true }), /only its cursor/);
});

test('snapshot leaves the frames that one reply cannot hold for the next', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  const children = Array.from({ length: 60 }, (_, index) => ({
    ...child,
    frameId: index + 1,
    documentId: `c${index}`,
  }));
  state.frames = [root, ...children];
  browser.hasAccess = async () => true;
  let failing;
  browser.runInPage = async (_id, documentId) => {
    if (documentId === failing) throw new Error('The frame closed.');
    return { title: 'Frame', elements: [{ ref, label: 'Field' }], omitted: false };
  };
  const first = await call('browser_snapshot');
  assert.equal(first.frames.length, 50);
  failing = 'c59';
  const rest = await call('browser_snapshot', { cursor: first.nextCursor });
  assert.equal(rest.frames.length, 10);
  assert.equal(rest.skippedFrames, 1, 'count a frame that closed between the replies');
  assert.equal(rest.nextCursor, undefined);

  failing = undefined;
  browser.runInPage = async () => ({ title: 'x'.repeat(140_000), elements: [], omitted: false });
  state.frames = [root, { ...child, url: origin + '/iframe' }];
  const long = await call('browser_snapshot', { includeText: false });
  assert.equal(long.frames.length, 1, 'a frame header that does not fit waits for the next reply');
  assert.equal((await call('browser_snapshot', { cursor: long.nextCursor })).frames.length, 1);
});

test('snapshot keeps as many dropdown choices as a reply holds', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const options = Array.from({ length: 20_000 }, (_, index) => `Choice ${index}`);
  browser.runInPage = async () => ({ title: 'Frame', elements: [{ ref, label: 'Pick', options }], omitted: false });
  let reply = await call('browser_snapshot');
  const [first] = reply.frames[0].elements;
  assert.equal(first.options.length + first.moreOptions, options.length);
  assert.ok(first.options.length > 1_000);
  const seen = [...first.options];
  while (reply.nextCursor) {
    reply = await call('browser_snapshot', { cursor: reply.nextCursor });
    const [part] = reply.frames[0].elements;
    assert.equal(part.optionsFrom, seen.length, 'the next reply continues the same dropdown');
    seen.push(...part.options);
  }
  assert.deepEqual(seen, options);
});

test('snapshot rejects missing and stale main frames and a replacement grant during the read', async (t) => {
  const { browser, state, root, child, share, call } = await controllerFixture(t);
  for (const frames of [undefined, [child], [{ ...root, documentId: '' }], [{ ...root, url: origin + '/stale' }]]) {
    state.frames = frames;
    await assert.rejects(call('browser_snapshot'), /page is still changing/, 'require the active committed main frame');
  }
  state.frames = [root];
  browser.runInPage = async () => {
    await share();
    return { title: 'Stale page', elements: [] };
  };
  await assert.rejects(call('browser_snapshot'), /page changed during the snapshot/, 'reject refs from another grant');
});

test('frame reads use current scopes for find, extract, verify and wait', async (t) => {
  const { browser, child, call } = await controllerFixture(t);
  await call('browser_snapshot');
  const operations = [];
  browser.runInPage = async (_id, documentId, operation) => {
    operations.push({ documentId, ...operation });
    if (operation.kind === 'rank-find')
      return {
        matches: [
          { value: 'Fixture', score: 4, ref: childRef },
          { value: 'Other', score: 0 },
        ],
      };
    if (operation.kind === 'extract') return { fields: { topic: 'Fixture' } };
    return { matched: operation.kind !== 'verify-ref', omitted: false };
  };
  const frameInput = { frameId: child.frameId };
  assert.deepEqual(
    (await call('browser_find', { ...frameInput, query: 'Fixture' })).matches,
    [
      { value: 'Fixture', score: 4, ref: childRef, frameId: child.frameId },
      { value: 'Other', score: 0, frameId: child.frameId },
    ],
    'return only current embedded references',
  );
  const fields = [{ name: 'topic', kind: 'title' }];
  assert.deepEqual(
    (await call('browser_extract', { ...frameInput, fields })).fields,
    { topic: 'Fixture' },
    'read from the embedded frame ID',
  );
  assert.deepEqual(
    (await call('browser_extract', { ref: childRef, fields })).fields,
    { topic: 'Fixture' },
    'read from the embedded reference',
  );
  assert.equal(
    (await call('browser_verify', { ...frameInput, query: 'Fixture', condition: 'text_absent' })).conditionMet,
    false,
    'reject absence when the text matches',
  );
  assert.equal(
    (await call('browser_wait', { ...frameInput, query: 'Fixture' })).conditionMet,
    true,
    'wait for matching content in the selected frame',
  );
  assert.equal(
    (await call('browser_wait', { ref: childRef, timeoutMs: 50 })).conditionMet,
    true,
    'wait for a current embedded reference',
  );
  assert.ok(
    operations.every(({ documentId, origin: url }) => documentId === child.documentId && url === otherOrigin),
    'run every probe in the embedded document and origin',
  );
  browser.runInPage = async () => ({ matched: false, omitted: false });
  assert.equal(
    (await call('browser_verify', { query: 'Gone', condition: 'text_absent' })).conditionMet,
    true,
    'confirm absence only with a complete negative scan',
  );
  await assert.rejects(
    call('browser_verify', { ref: ref.replace(':1', ':9'), condition: 'visible' }),
    /Stale or unknown/,
    'reject verification with an unknown reference',
  );
});

test('wait uses bounded polling and honors late success and cancellation without real time', async (t) => {
  const { browser, root, state, timers, call } = await controllerFixture(t);
  state.frames = [root];
  // Under until: 'absent', a limited scan or a present match keeps the wait polling.
  const outcomes = [{ matched: false, omitted: true }, { matched: true }, { matched: true }];
  browser.runInPage = async () => outcomes.shift();
  const waiting = call('browser_wait', { query: 'Fixture', until: 'absent', timeoutMs: 225 });
  for (const delay of [200, 25]) {
    const [timer, fire] = await nextTimer(timers, waiting);
    assert.equal(timer.delay, delay, 'bound polling by the remaining deadline');
    timers.delete(timer);
    state.now += delay;
    fire();
  }
  assert.deepEqual(
    await waiting,
    { tabId, conditionMet: false, until: 'absent', timedOut: true, scanLimited: true },
    'preserve an earlier limited probe and stop at deadline',
  );

  const matching = [{ matched: false }, { matched: true }];
  browser.runInPage = async () => matching.shift();
  const late = call('browser_wait', { query: 'Fixture' });
  const [retry, poll] = await nextTimer(timers, late);
  timers.delete(retry);
  state.now += retry.delay;
  poll();
  assert.deepEqual(await late, { tabId, conditionMet: true, until: 'present' }, 'recognize a match on a later poll');

  const abort = new AbortController();
  browser.runInPage = async () => ({ matched: false });
  const rejected = assert.rejects(
    call('browser_wait', { query: 'Fixture' }, abort.signal),
    /stop waiting/,
    'honor cancellation on the next poll',
  );
  const [timer, fire] = await nextTimer(timers);
  timers.delete(timer);
  abort.abort(new Error('stop waiting'));
  fire();
  await rejected;
});

test('ranked find merges available frames and binds references to their live documents', async (t) => {
  const { browser, call, child, state, root } = await controllerFixture(t);
  const local = { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' };
  state.frames.push(local);
  const matches = [{ ref: childRef, score: 9 }];
  browser.runInFrames = async (_id, targets) => {
    assert.deepEqual(
      targets.map(({ documentId }) => documentId),
      ['root', 'child', 'local'],
    );
    return [
      { documentId: 'root', result: { matches: [{ ref, score: 6 }] } },
      { documentId: 'child', result: { matches } },
    ];
  };
  const result = await call('browser_find', { query: 'Continue shipping' });
  assert.deepEqual(result.best, { ref: childRef, score: 9, frameId: child.frameId });
  assert.equal(result.omitted, true);
  browser.runInPage = async (_tabId, documentId, operation) => {
    assert.equal(documentId, 'root');
    assert.equal(operation.ref, ref);
    return { matches: [{ ref, score: 1 }] };
  };
  const scoped = await call('browser_find', { query: 'Continue', ref });
  assert.equal(scoped.best, undefined);
  assert.equal(scoped.matches[0].frameId, 0);
  browser.runInFrames = async () => [{ documentId: child.documentId, result: { matches } }];
  await assert.rejects(call('browser_find', { query: 'Continue' }), /main document changed/);
  state.frames = [root];
});

test('pattern find scans frames and returns context matches without a best pick', async (t) => {
  const { browser, call, root } = await controllerFixture(t);
  browser.runInFrames = async (_id, targets, operation) => {
    assert.equal(operation.kind, 'pattern-find');
    assert.equal(operation.pattern, 'Item\\s+\\d+');
    return targets.map(({ documentId }) => ({
      documentId,
      result: { matches: [{ text: 'Item 4', context: 'Orders' }], omitted: documentId === root.documentId },
    }));
  };
  const result = await call('browser_find', { pattern: 'Item\\s+\\d+' });
  assert.equal(result.best, undefined);
  assert.equal(result.omitted, true);
  assert.deepEqual(result.matches, [
    { text: 'Item 4', context: 'Orders', frameId: 0 },
    { text: 'Item 4', context: 'Orders', frameId: 3 },
  ]);
});

test('find pages through the matches of all frames with its offset', async (t) => {
  const { browser, call, root } = await controllerFixture(t);
  const operations = [];
  browser.frames = async () => [root];
  browser.runInFrames = async (_id, _targets, operation) => {
    operations.push(operation);
    const matches = Array.from({ length: 60 }, (_, index) => ({ text: `Item ${index}`, score: 60 - index, ref }));
    return [{ documentId: root.documentId, result: { matches: matches.slice(0, operation.limit), omitted: false } }];
  };
  const first = await call('browser_find', { pattern: 'Item' });
  assert.deepEqual([first.matches.length, first.nextOffset, first.omitted], [50, 50, false]);
  const rest = await call('browser_find', { query: 'Item', offset: first.nextOffset });
  assert.deepEqual(
    [rest.matches.length, rest.matches[0].text, rest.nextOffset, rest.best],
    [10, 'Item 50', undefined, undefined],
  );
  assert.deepEqual(
    operations.map(({ limit }) => limit),
    [51, 101],
  );
  await assert.rejects(call('browser_find', { selector: 'button', offset: 1 }), /only with a query or pattern/);
});

test('waits observe element state and URL changes', async (t) => {
  const { browser, call, tab, timers } = await controllerFixture(t);
  const snapshot = await call('browser_snapshot');
  const [
    {
      elements: [{ ref }],
    },
  ] = snapshot.frames;
  browser.runInPage = async (_tabId, _documentId, { kind, condition, value }) => {
    assert.deepEqual({ kind, condition, value }, { kind: 'verify-ref', condition: 'value', value: 'Ada' });
    return { matched: true };
  };
  assert.equal((await call('browser_wait', { ref, until: 'value', value: 'Ada' })).conditionMet, true);
  const initial = tab.url;
  const waiting = call('browser_wait', { until: 'url_changed', url: initial });
  const [timer, callback] = await nextTimer(timers, waiting);
  timers.delete(timer);
  tab.url = origin + '/new';
  callback();
  assert.equal((await waiting).conditionMet, true);
  assert.equal((await call('browser_wait', { until: 'url_changed', url: initial })).conditionMet, true);
});

test('network idle requires zero pending requests for the entire quiet interval', async (t) => {
  const { browser, call, state, share, timers } = await controllerFixture(t);
  let activity = { pending: 1, changedAt: 0 };
  browser.observeNetwork = () => ({ read: () => activity, stop() {} });
  await share();
  // An old active request still blocks idle. Its completion starts a fresh quiet interval.
  state.now = 600;
  const idle = call('browser_wait', { until: 'network_idle' });
  const [pendingTimer, pendingPoll] = await nextTimer(timers, idle);
  activity = { pending: 0, changedAt: state.now };
  timers.delete(pendingTimer);
  state.now += 499;
  pendingPoll();
  const [quietTimer, quietPoll] = await nextTimer(timers, idle);
  timers.delete(quietTimer);
  state.now += 1;
  quietPoll();
  assert.deepEqual(await idle, { tabId, conditionMet: true, until: 'network_idle' });
});

test('network idle reports the open streams it left out', async (t) => {
  const { browser, call, state, share, timers } = await controllerFixture(t);
  browser.observeNetwork = () => ({ read: () => ({ pending: 0, streams: 2, changedAt: 0 }), stop() {} });
  await share();
  const idle = call('browser_wait', { until: 'network_idle' });
  const [timer, poll] = await nextTimer(timers, idle);
  timers.delete(timer);
  state.now += 500;
  poll();
  assert.deepEqual(await idle, { tabId, conditionMet: true, until: 'network_idle', openRequests: 2 });
});

test('network idle ignores quiet time from before the wait', async (t) => {
  const { browser, call, state, share, timers } = await controllerFixture(t);
  let activity = { pending: 0, changedAt: 0 };
  browser.observeNetwork = () => ({ read: () => activity, stop() {} });
  await share();
  state.now = 5000;
  const idle = call('browser_wait', { until: 'network_idle' });
  const [firstTimer, firstPoll] = await nextTimer(timers, idle);
  // The browser reports the page's request only after the first probe.
  activity = { pending: 1, changedAt: state.now };
  timers.delete(firstTimer);
  state.now += 600;
  firstPoll();
  const [pendingTimer, pendingPoll] = await nextTimer(timers, idle);
  activity = { pending: 0, changedAt: state.now };
  timers.delete(pendingTimer);
  state.now += 500;
  pendingPoll();
  assert.deepEqual(await idle, { tabId, conditionMet: true, until: 'network_idle' });
});

test('find detects a frame that detaches after scope resolution and waits respect share changes', async (t) => {
  const { browser, call, state, child, timers, share } = await controllerFixture(t);
  let frameChecks = 0;
  browser.hasAccess = async (url) => url.origin !== otherOrigin || ++frameChecks === 1;
  await assert.rejects(call('browser_find', { query: 'Find', frameId: child.frameId }), /frame is no longer readable/);
  browser.hasAccess = async () => true;
  const waiting = call('browser_wait', { until: 'url_changed' });
  const [timer, callback] = await nextTimer(timers, waiting);
  await share();
  timers.delete(timer);
  state.now = 100;
  callback();
  await assert.rejects(waiting, /tab share changed/);
});

test('host-permitted embedded references support reads without a write grant', async (t) => {
  const { browser, call, child, root, state } = await controllerFixture(t);
  browser.runInFrames = async () => [
    { documentId: root.documentId, result: { matches: [] } },
    { documentId: child.documentId, result: { matches: [{ ref: childRef, score: 8 }] } },
  ];
  await call('browser_find', { query: 'Topic' });
  browser.runInPage = async (_tab, id, op) => {
    assert.equal(id, child.documentId);
    assert.equal(op.ref, childRef);
    return { matched: true, fields: { topic: 'Title' } };
  };
  const fields = [{ name: 'topic', kind: 'title' }];
  assert.deepEqual((await call('browser_extract', { ref: childRef, fields })).fields, { topic: 'Title' });
  assert.ok((await call('browser_verify', { ref: childRef, condition: 'visible' })).conditionMet);
  assert.ok((await call('browser_wait', { ref: childRef })).conditionMet);
  state.frames = [root];
  await assert.rejects(call('browser_wait', { ref: childRef }), /no longer active/);
});

test('an element that no longer fits after another frame waits for the next reply', async (t) => {
  const { browser, call } = await controllerFixture(t);
  // The two labels together are longer than one reply, and each alone fits.
  browser.runInPage = async (_id, documentId) => ({
    title: documentId,
    elements: [{ ref: documentId === 'root' ? ref : childRef, label: 'x'.repeat(150_000) }],
    omitted: false,
  });
  const first = await call('browser_snapshot', { includeText: false });
  assert.deepEqual(
    first.frames.map((frame) => [frame.elements.length, frame.omitted]),
    [
      [1, false],
      [0, true],
    ],
  );
  const rest = await call('browser_snapshot', { cursor: first.nextCursor });
  assert.deepEqual(
    rest.frames.map((frame) => frame.elements[0].ref),
    [childRef],
  );
  assert.equal(rest.nextCursor, undefined);
});
