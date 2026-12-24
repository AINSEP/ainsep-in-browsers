import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { childRef, controllerFixture, origin, otherOrigin, ref, owner, tabId } from './fixture.mjs';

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

test('snapshot skips revoked and detached frames and enforces the serialized observation budget', async (t) => {
  const { controller, browser, state, root, child, call } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: true });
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

  browser.hasAccess = async () => true;
  browser.runInPage = async (_id, documentId) => {
    if (documentId === root.documentId) {
      return {
        title: 'Main',
        text: 'x'.repeat(1500),
        elements: [
          { ref, label: 'x'.repeat(3200) },
          { ref: ref.replace(':1', ':2'), label: 'y'.repeat(1024) },
        ],
      };
    }
    return { title: 'Embedded', text: 'z'.repeat(400), elements: [] };
  };
  const bounded = await call('browser_snapshot', { includeText: true });
  assert.equal(bounded.frames.length, 1, 'stop when the next frame header would exceed the byte budget');
  assert.equal(bounded.skippedFrames, 4, 'count all remaining frames once the budget is exhausted');
  assert.equal(bounded.frames[0].text.length, 1100, 'truncate main text before computing bytes');
  assert.deepEqual(
    bounded.frames[0].elements.map((element) => element.ref),
    [ref],
    'retain only fitting elements',
  );
  assert.equal(bounded.frames[0].omitted, true, 'flag a truncated element list');

  browser.runInPage = async () => ({ title: 'Frame', text: 'x'.repeat(2000), elements: [] });
  const text = await call('browser_snapshot', { includeText: true });
  assert.deepEqual(
    text.frames.map((entry) => entry.text.length),
    [1100, 160, 160],
    'apply the smaller child text limit',
  );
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
  const { controller, browser, child, call } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: true });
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
    'run every probe in the granted document and origin',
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
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: false });
  await assert.rejects(call('browser_find', { ...frameInput, query: 'Fixture' }), {
    message: 'The embedded document access was released.',
  });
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

test('pattern find says when the matches from all frames exceed one reply', async (t) => {
  const { browser, call, root } = await controllerFixture(t);
  browser.runInFrames = async () => [
    {
      documentId: root.documentId,
      result: { matches: Array.from({ length: 11 }, (_, index) => ({ text: `Item ${index}` })), omitted: false },
    },
  ];
  browser.frames = async () => [root];
  const result = await call('browser_find', { pattern: 'Item' });
  assert.equal(result.matches.length, 10);
  assert.equal(result.omitted, true);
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
  const { browser, call, controller, state, child, timers, share } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, owner, enabled: true });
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
