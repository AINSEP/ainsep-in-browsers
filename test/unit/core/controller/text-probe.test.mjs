import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { childRef, controllerFixture, origin, otherOrigin, ref, tabId } from './fixture.mjs';

const query = 'Fixture';

// Answers text probes by document. A missing entry fails like a document that has gone away.
function answer(browser, results) {
  const operations = [];
  browser.runInPage = async (_id, documentId, operation) => {
    operations.push({ documentId, ...operation });
    if (!results[documentId]) throw new Error('No document with that id.');
    return results[documentId];
  };
  return operations;
}

const miss = { matched: false, omitted: false };
const hit = { matched: true, omitted: false };

test('page text is looked up in readable frames that were never shared', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const operations = answer(browser, { root: miss, child: hit });
  assert.deepEqual(await call('browser_verify', { query, condition: 'text_present' }), {
    tabId,
    condition: 'text_present',
    conditionMet: true,
  });
  assert.deepEqual(operations, [
    { documentId: 'root', kind: 'wait-probe', query, origin },
    { documentId: 'child', kind: 'wait-probe', query, origin: otherOrigin, embedded: true },
  ]);
  assert.equal((await call('browser_verify', { query, condition: 'text_absent' })).conditionMet, false);
  assert.deepEqual(await call('browser_wait', { query }), { tabId, conditionMet: true, until: 'present' });
});

test('absence is claimed only when every frame was read to its end', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const verify = () => call('browser_verify', { query, condition: 'text_absent' });
  const receipt = { tabId, condition: 'text_absent', conditionMet: false };
  answer(browser, { root: miss, child: miss });
  assert.deepEqual(await verify(), { ...receipt, conditionMet: true });
  assert.equal((await call('browser_wait', { query, until: 'absent' })).conditionMet, true);
  answer(browser, { root: miss, child: { matched: false, omitted: true } });
  assert.deepEqual(await verify(), { ...receipt, scanLimited: true });
  answer(browser, { root: miss });
  assert.deepEqual(await verify(), { ...receipt, unreadFrames: [3] });
  browser.hasAccess = async (url) => url.origin === origin;
  const operations = answer(browser, { root: miss, child: miss });
  assert.deepEqual(await verify(), { ...receipt, unreadFrames: [3] }, 'a frame without access is unread');
  assert.equal(operations.length, 1, 'a frame without access is not probed');
});

test('a frame that changes during the search counts as unread', async (t) => {
  const { browser, call, state, root, child } = await controllerFixture(t);
  browser.runInPage = async (_id, documentId) => {
    if (documentId === child.documentId) state.frames = [root, { ...child, documentId: 'replacement' }];
    return miss;
  };
  const result = await call('browser_verify', { query, condition: 'text_absent' });
  assert.deepEqual(result.unreadFrames, [child.frameId]);
  browser.runInPage = async () => {
    state.frames = undefined;
    return miss;
  };
  await assert.rejects(call('browser_verify', { query, condition: 'text_absent' }), /page or session changed/);
});

test('a main document that goes away while frames are listed fails the search', async (t) => {
  const { browser, call, state } = await controllerFixture(t);
  browser.runInPage = async (_id, documentId) => {
    if (documentId === 'child') state.frames = undefined;
    return miss;
  };
  await assert.rejects(
    call('browser_verify', { query, condition: 'text_absent' }),
    /main document changed during the search/,
  );
});

test('blank and srcdoc frames are read through the page that owns them', async (t) => {
  const { browser, call, state, root, child } = await controllerFixture(t);
  const inside = (frameId, url, parent = root) => ({
    ...child,
    frameId,
    documentId: `frame-${frameId}`,
    parentFrameId: parent.frameId,
    parentDocumentId: parent.documentId,
    url,
  });
  const srcdoc = inside(4, 'about:srcdoc');
  state.frames = [
    root,
    srcdoc,
    inside(5, 'about:blank', srcdoc),
    inside(6, 'data:text/html,Fixture'),
    { ...inside(7, 'about:blank'), documentLifecycle: 'prerender' },
  ];
  const operations = answer(browser, { root: miss, 'frame-4': miss, 'frame-5': miss });
  const result = await call('browser_verify', { query, condition: 'text_absent' });
  assert.deepEqual(result.unreadFrames, [6]);
  assert.deepEqual(
    operations.map((operation) => [operation.documentId, operation.origin]),
    [
      ['root', origin],
      ['frame-4', 'null'],
      ['frame-5', 'null'],
      ['frame-6', 'null'],
    ],
  );
});

test('a stalled frame does not hold up the answer, and a timeout lists it', async (t) => {
  const { browser, call, state, timers } = await controllerFixture(t);
  browser.runInPage = async (_id, documentId) => (documentId === 'root' ? miss : new Promise(() => {}));
  const waiting = call('browser_wait', { query, until: 'absent', timeoutMs: 1050 });
  await setImmediate();
  const [, expire] = [...timers].find(([timer]) => timer.delay === 10_000);
  // The renderer's shorter frame timer can complete the scan as the overall deadline arrives.
  state.now = 1050;
  expire();
  assert.deepEqual(await waiting, {
    tabId,
    conditionMet: false,
    until: 'absent',
    timedOut: true,
    scanLimited: false,
    unreadFrames: [3],
  });
  assert.equal(timers.size, 0, 'the frame timer is cleared');
});

test('the overall wait deadline also clears a stalled child frame timer', async (t) => {
  const { browser, call, timers } = await controllerFixture(t);
  browser.runInPage = async (_id, documentId) => (documentId === 'root' ? miss : new Promise(() => {}));
  const waiting = call('browser_wait', { query, until: 'absent', timeoutMs: 50 });
  await setImmediate();
  const [, expire] = [...timers].find(([timer]) => timer.delay === 50);
  expire();
  assert.equal((await waiting).timedOut, true);
  assert.equal(timers.size, 0, 'the unfinished frame has no timer left');
});

test('an explicit main frame or reference reads one document', async (t) => {
  const { browser, call } = await controllerFixture(t);
  await call('browser_snapshot');
  const operations = answer(browser, { root: miss, child: miss });
  assert.deepEqual(await call('browser_verify', { query, frameId: 0, condition: 'text_absent' }), {
    tabId,
    condition: 'text_absent',
    conditionMet: true,
  });
  assert.equal((await call('browser_wait', { ref, until: 'absent' })).conditionMet, true);
  assert.equal((await call('browser_wait', { ref: childRef, until: 'absent' })).conditionMet, true);
  assert.deepEqual(
    operations.map(({ documentId }) => documentId),
    ['root', 'root', 'child'],
  );
});
