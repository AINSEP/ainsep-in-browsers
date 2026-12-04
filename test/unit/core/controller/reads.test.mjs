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

test('snapshot skips revoked and detached frames and enforces the serialized observation budget', async (t) => {
  const { controller, browser, state, root, child, call } = await controllerFixture(t);
  const [frame] = await controller.embeddedFrames(tabId);
  await controller.shareEmbedded({ ...frame, tabId, enabled: true });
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
  await controller.shareEmbedded({ ...frame, tabId, enabled: true });
  await call('browser_snapshot');
  const operations = [];
  browser.runInPage = async (_id, documentId, operation) => {
    operations.push({ documentId, ...operation });
    if (operation.kind === 'read-find') return { matches: [{ value: 'Fixture', ref: childRef }, { value: 'Other' }] };
    if (operation.kind === 'extract') return { fields: { topic: 'Fixture' } };
    return { matched: operation.kind !== 'verify-ref', omitted: false };
  };
  const frameInput = { frameId: child.frameId };
  assert.deepEqual(
    (await call('browser_find', { ...frameInput, query: 'Fixture' })).matches,
    [{ value: 'Fixture', ref: childRef }, { value: 'Other' }],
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
});

test('wait uses bounded polling and honors late success and cancellation without real time', async (t) => {
  const { browser, state, timers, call } = await controllerFixture(t);
  // Under until: 'absent', a limited scan or a present match keeps the wait polling.
  const outcomes = [{ matched: false, omitted: true }, { matched: true }];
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
