import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { maxTimerDelayMs } from '../../../../src/protocol/limits.js';
import { validateCall } from '../../../../src/protocol/tools.js';
import { controllerFixture, origin, ref, tabId } from './fixture.mjs';

async function poll({ timers, state }) {
  await setImmediate();
  const entry = [...timers].find(([timer]) => timer.delay <= 200);
  assert.ok(entry, 'the wait scheduled a poll');
  timers.delete(entry[0]);
  state.now += entry[0].delay;
  entry[1]();
}

test('navigation waits only match an active top-level document at the intended destination', async (t) => {
  const env = await controllerFixture(t);
  const { call, root, child, state, tab, controller } = env;
  const until = 'navigation_committed';
  await assert.rejects(call('browser_wait', { until, url: 'chrome://settings' }), /destination URL the browser allows/);
  const destination = origin + '/next?private=value';
  state.frames = null;
  const waiting = call('browser_wait', { until, url: destination });
  for (const candidates of [
    [child, { ...root, documentLifecycle: 'cached' }],
    [{ ...root, documentId: '' }],
    [{ ...root, url: destination }],
    [root],
  ]) {
    await setImmediate();
    state.frames = candidates;
    await poll(env);
  }
  await setImmediate();
  tab.url = destination;
  state.frames = [{ ...root, url: destination }];
  await poll(env);
  await setImmediate();
  state.frames = [{ ...root, url: destination, documentId: 'new-root' }];
  controller.frameChanged({ tabId, ...state.frames[0] });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, url: destination });

  const reload = call('browser_wait', { until });
  await setImmediate();
  // A process swap can list a provisional document before the reload commits.
  state.frames = [{ ...state.frames[0], documentId: 'provisional' }];
  await poll(env);
  await setImmediate();
  state.frames = [{ ...state.frames[0], documentId: 'reload' }];
  controller.frameChanged({ tabId, ...state.frames[0] });
  await poll(env);
  assert.deepEqual(await reload, { tabId, until, conditionMet: true, url: destination });
});

test('navigation waits tolerate provisional pages while other tab waits keep their existing error', async (t) => {
  const env = await controllerFixture(t);
  const { call, tab, state, root, controller } = env;
  tab.url = 'about:blank';
  tab.status = 'loading';
  state.frames = undefined;
  await assert.rejects(call('browser_wait', { until: 'url_changed' }), /page is still changing/);
  const until = 'navigation_committed';
  const waiting = call('browser_wait', { until });
  await setImmediate();
  tab.url = root.url;
  tab.status = 'complete';
  state.frames = [root];
  controller.frameChanged({ tabId, ...root });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, url: root.url });
});

test('download waits track exact IDs on the owning tab and report completion, timeouts and failures', async (t) => {
  const file = {
    path: '/fixture/report.csv',
    filename: 'report.csv',
    bytes: 8,
    mimeType: 'application/octet-stream',
    complete: true,
  };
  const id = 7;
  let downloadState = { state: 'in_progress', filename: file.filename };
  const files = {
    download: t.mock.fn(async () => ({ downloadId: id, started: true })),
    readDownload: t.mock.fn(async () => downloadState),
  };
  const env = await controllerFixture(t, { files });
  const { call } = env;
  const until = 'download_complete';
  const wait = (downloadId = id, timeoutMs) =>
    call('browser_wait', { until, downloadId, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  await assert.rejects(wait(), /downloadId from browser_download or a click receipt in this shared tab/);
  assert.deepEqual(await call('browser_download', { url: origin + '/file', startOnly: true }), {
    tabId,
    downloadId: id,
    started: true,
  });
  assert.equal(files.download.mock.calls[0].arguments[0].startOnly, true);
  await assert.rejects(wait(id + 1), /downloadId from browser_download or a click receipt in this shared tab/);
  const elapsed = wait(id, 50);
  await poll(env);
  assert.deepEqual(await elapsed, {
    tabId,
    conditionMet: false,
    until,
    timedOut: true,
    scanLimited: false,
    downloadId: id,
    filename: file.filename,
    complete: false,
  });

  const pending = wait();
  await setImmediate();
  downloadState = { state: 'complete', ...file };
  await poll(env);
  assert.deepEqual(await pending, { tabId, conditionMet: true, until, downloadId: id, ...file });
  const mimeType = 'text/csv';
  files.download.mock.mockImplementationOnce(async ({ artifact }) => ({
    downloadId: id,
    fileId: artifact.started({ filename: file.filename, mimeType, downloadId: id }),
  }));
  const { fileId } = await call('browser_download', { url: origin + '/file', startOnly: true });
  assert.ok(fileId);
  assert.deepEqual(await wait(), { tabId, conditionMet: true, until, downloadId: id, ...file, fileId, mimeType });
  assert.ok(files.readDownload.mock.calls.every(({ arguments: args }) => args[0] === id));
  downloadState = { state: 'interrupted' };
  await assert.rejects(wait(), { message: 'Download 7 was interrupted.' });
  downloadState = { state: undefined };
  await assert.rejects(wait(), { message: 'Download 7 is no longer available.' });
});

test('selector waits keep probing the same scoped document and return a fresh ref', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call } = env;
  const ops = [];
  const freshRef = '00000000-0000-4000-8000-000000000002:1';
  browser.runInPage = async (id, documentId, operation) => {
    ops.push({ id, documentId, operation });
    return ops.length === 2 ? { matched: true, ref: freshRef, label: 'Late control' } : { matched: false };
  };
  const until = 'enabled';
  const selector = '#late';
  const pending = call('browser_wait', { until, selector });
  await poll(env);
  assert.deepEqual(await pending, { tabId, conditionMet: true, until, ref: freshRef, label: 'Late control' });
  const expected = {
    id: tabId,
    documentId: 'root',
    operation: {
      kind: 'verify-selector',
      selector,
      condition: until,
      origin,
      matchRef: '00000000-0000-4000-8000-000000000001:1',
    },
  };
  assert.deepEqual(ops, [expected, expected]);
  browser.runInPage = async (_id, documentId, operation) => {
    assert.deepEqual(
      { documentId, kind: operation.kind, ref: operation.ref },
      { documentId: 'root', kind: 'verify-ref', ref: freshRef },
    );
    return { matched: true };
  };
  assert.deepEqual(await call('browser_verify', { ref: freshRef, condition: 'visible' }), {
    tabId,
    condition: 'visible',
    conditionMet: true,
  });
});

test('extended wait validation preserves the distinct targets and rejects mixed inputs', () => {
  const url = origin + '/next';
  const query = 'text';
  const frameId = 0;
  const value = '';
  const selector = '#field';
  const downloadId = 0;
  const invalidWaits = [
    { until: 'network_idle', downloadId },
    ...[{ query }, { ref }, { url }, { value }].map((extra) => ({ until: 'visible', selector, ...extra })),
    { until: 'present', selector },
    ...[{ query }, { ref }, { frameId }, { value }].map((extra) => ({ until: 'navigation_committed', ...extra })),
    { until: 'download_complete' },
    ...[{ query }, { ref }, { frameId }, { value }, { url }].map((extra) => ({
      until: 'download_complete',
      downloadId,
      ...extra,
    })),
  ];
  for (const args of invalidWaits)
    assert.throws(() => validateCall('browser_wait', { tabId, ...args }), /wait|selector|downloadId/i);
  for (const args of [
    { until: 'visible', selector, frameId },
    { until: 'download_complete', downloadId },
    { until: 'navigation_committed', url },
  ]) {
    assert.deepEqual(validateCall('browser_wait', { tabId, ...args }), { tabId, ...args });
  }
});

test('a missed initial root needs a real commit before the deadline', async (t) => {
  const env = await controllerFixture(t);
  const { call, state, controller, root } = env;
  state.frames = null;
  const waiting = call('browser_wait', { until: 'navigation_committed', timeoutMs: 450 });
  await setImmediate();
  state.frames = [root];
  await poll(env);
  await setImmediate();
  controller.frameChanged({ tabId, ...root });
  await poll(env);
  assert.ok((await waiting).conditionMet);
});

test('URL change waits reject invalid starting URLs instead of waiting from the current URL', async (t) => {
  const { call } = await controllerFixture(t);
  for (const url of ['not a URL', 'https://[']) {
    const pending = call('browser_wait', { until: 'url_changed', url });
    // Validation must reject before the first poll, which would otherwise wait on the fixture clock.
    await assert.rejects(Promise.race([pending, setImmediate()]), {
      message: 'Use a valid starting URL for a URL change wait.',
      failure: { code: 'NAVIGATION_CHANGED', retryable: false },
    });
  }
});

test('URL waits normalize the initial URL and release a sleeping timer on abort', async (t) => {
  const { call, tab, timers } = await controllerFixture(t);
  tab.url = origin + '/';
  const abort = new AbortController();
  const pending = call('browser_wait', { until: 'url_changed', url: origin }, abort.signal);
  await setImmediate();
  assert.ok(timers.size);
  abort.abort(new Error('Cancelled'));
  await assert.rejects(pending, /Cancelled/);
  assert.equal(timers.size, 0);
});

test('URL change compares any parseable starting location without navigating to it', async (t) => {
  const { call } = await controllerFixture(t);
  const until = 'url_changed';
  for (const url of ['file:///fixture', 'about:blank', 'data:text/plain,fixture', 'custom:page']) {
    assert.deepEqual(await call('browser_wait', { until, url }), { tabId, until, conditionMet: true });
  }
});

test('URL match waits resolve only at the exact destination and honor timeout and cancellation', async (t) => {
  const env = await controllerFixture(t);
  const { call, tab, timers } = env;
  const until = 'url_matches';
  const destination = origin + '/destination';
  await assert.rejects(call('browser_wait', { until, url: 'chrome://settings' }), /destination URL the browser allows/);
  tab.url = origin + '/redirect-start';
  const waiting = call('browser_wait', { until, url: destination, timeoutMs: 850 });
  await setImmediate();
  // Redirect hops and a longer path are not the requested destination.
  for (const url of [origin + '/redirect-start', origin + '/redirect-middle', destination + '/extra']) {
    tab.url = url;
    await poll(env);
    // Let the fired poll finish its probe before choosing the next location.
    await setImmediate();
  }
  tab.url = destination;
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, url: destination });

  tab.url = 'about:blank';
  tab.status = 'loading';
  const provisional = call('browser_wait', { until, url: origin + '/dest*', timeoutMs: 850 });
  await setImmediate();
  tab.url = destination;
  tab.status = 'complete';
  await poll(env);
  assert.deepEqual(await provisional, { tabId, until, conditionMet: true, url: destination });

  const expired = call('browser_wait', { until, url: origin + '/never', timeoutMs: 50 });
  await poll(env);
  assert.deepEqual(await expired, { tabId, conditionMet: false, until, timedOut: true, scanLimited: false });

  const abort = new AbortController();
  const pending = call('browser_wait', { until, url: origin + '/never' }, abort.signal);
  await setImmediate();
  abort.abort(new Error('Cancelled match'));
  await assert.rejects(pending, /Cancelled match/);
  assert.equal(timers.size, 0);
});

test('waits resolve a frame that appears later and register the returned ref', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root, child } = env;
  const local = { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' };
  const freshRef = '00000000-0000-4000-8000-000000000003:1';
  browser.runInPage = async (_id, documentId, operation) => {
    assert.equal(documentId, 'local');
    if (operation.kind === 'verify-ref') return { matched: true };
    assert.equal(operation.kind, 'verify-selector');
    return { matched: true, ref: freshRef, label: 'Late control' };
  };
  const until = 'visible';
  const selector = '#late';
  const waiting = call('browser_wait', { until, selector, frameId: local.frameId });
  await setImmediate();
  state.frames = null;
  await poll(env);
  await setImmediate();
  state.frames = [root, { ...local, documentLifecycle: 'cached' }, { ...child, frameId: 9, documentId: undefined }];
  await poll(env);
  await setImmediate();
  state.frames = [root, local];
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, ref: freshRef, label: 'Late control' });
  assert.deepEqual(await call('browser_verify', { ref: freshRef, condition: 'visible' }), {
    tabId,
    condition: 'visible',
    conditionMet: true,
  });
});

test('a control in a missing or blank frame counts as hidden, not visible', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root, child } = env;
  browser.runInPage = async (_id, documentId, { origin: reported, condition }) => {
    assert.deepEqual([documentId, reported], ['blank', 'null']);
    return { matched: condition === 'hidden' };
  };
  const blank = { ...child, frameId: 4, documentId: 'blank', url: 'about:blank' };
  for (const frames of [[root], [root, blank]]) {
    state.frames = frames;
    const wait = (until) => call('browser_wait', { until, selector: '#late', frameId: blank.frameId, timeoutMs: 50 });
    assert.deepEqual(await wait('hidden'), { tabId, until: 'hidden', conditionMet: true });
    const visible = wait('visible');
    await poll(env);
    assert.equal((await visible).timedOut, true);
  }
});

test('a wait in a shared cross-site frame registers a frame reference', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, child } = env;
  const freshRef = '00000000-0000-4000-8000-000000000004:1';
  browser.runInPage = async (_id, documentId, operation) => {
    assert.equal(documentId, child.documentId);
    assert.equal(operation.kind, 'verify-selector');
    return { matched: true, ref: freshRef, label: 'Frame control' };
  };
  const until = 'visible';
  assert.deepEqual(await call('browser_wait', { frameId: child.frameId, selector: '#late', until }), {
    tabId,
    until,
    conditionMet: true,
    ref: freshRef,
    label: 'Frame control',
  });
});

test('a failing page probe during a locator wait reports its error', async (t) => {
  const { browser, call } = await controllerFixture(t);
  browser.runInPage = async () => {
    throw new Error('Probe failed.');
  };
  await assert.rejects(call('browser_wait', { selector: '#late', until: 'visible', timeoutMs: 50 }), /Probe failed/);
});

test('frame waits retry when the target document is replaced during a probe', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root, child } = env;
  const first = { ...child, frameId: 5, documentId: 'first', url: origin + '/frame' };
  const second = { ...first, documentId: 'second' };
  let frames = [root, first];
  state.frames = frames;
  browser.frames = async () => frames;
  let probes = 0;
  browser.runInPage = async (_id, documentId) => {
    probes++;
    if (documentId !== 'first') return { matched: true };
    frames = [root, second];
    return { matched: false };
  };
  const waiting = call('browser_wait', { selector: '#late', frameId: first.frameId, until: 'visible', timeoutMs: 450 });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, conditionMet: true, until: 'visible' });
  assert.equal(probes, 2);
});

for (const [change, lookup] of [
  ['commits', (first) => first],
  ['is briefly unavailable', () => null],
])
  test(`frame waits retry when the frame ${change} between target lookup and scope resolution`, async (t) => {
    const env = await controllerFixture(t);
    const { browser, call, state, root, child } = env;
    const first = { ...child, frameId: 6, documentId: 'first', url: origin + '/frame' };
    const second = { ...first, documentId: 'second' };
    state.frames = [root, first];
    let reads = 0;
    browser.frames = async () => {
      reads++;
      // The first three reads are scope setup and the target lookup; the frame scope then sees the commit.
      if (reads === 3) return lookup([root, first]);
      return reads < 3 ? [root, first] : [root, second];
    };
    browser.runInPage = async (_id, documentId) => ({ matched: documentId === 'second' });
    const waiting = call('browser_wait', {
      selector: '#late',
      frameId: first.frameId,
      until: 'visible',
      timeoutMs: 450,
    });
    await poll(env);
    assert.deepEqual(await waiting, { tabId, conditionMet: true, until: 'visible' });
  });

test('frame waits report lost site access instead of timing out', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, child } = env;
  browser.runInPage = async () => ({ matched: false });
  const waiting = call('browser_wait', { selector: '#late', frameId: child.frameId, until: 'visible', timeoutMs: 450 });
  await poll(env);
  browser.hasAccess = async (url) => url.origin !== new URL(child.url).origin;
  const rejected = assert.rejects(waiting, /does not let AINSEP use this embedded document/);
  await setImmediate();
  // The poll already in flight can meet the lost access before another one is scheduled.
  while (env.timers.size) await poll(env);
  await rejected;
});

test('frame waits retry a document replaced during injection', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root, child } = env;
  const first = { ...child, frameId: 5, documentId: 'first', url: origin + '/frame' };
  const second = { ...first, documentId: 'second' };
  state.frames = [root, first];
  let probes = 0;
  browser.runInPage = async (_id, documentId) => {
    probes++;
    if (documentId !== 'first') return { matched: true };
    state.frames = [root, second];
    throw new Error('No document with that id.');
  };
  const waiting = call('browser_wait', { selector: '#late', frameId: first.frameId, until: 'visible', timeoutMs: 450 });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, conditionMet: true, until: 'visible' });
  assert.equal(probes, 2);
});

test('locator waits keep looking after the main document commits', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root } = env;
  let probes = 0;
  browser.runInPage = async () => {
    probes++;
    if (probes > 1) return { matched: true };
    state.frames = [{ ...root, documentId: 'next-root' }];
    return { matched: false };
  };
  const waiting = call('browser_wait', { selector: '#late', until: 'visible', timeoutMs: 450 });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, conditionMet: true, until: 'visible' });
  assert.equal(probes, 2);
});

test('locator waits rebuild the main scope after a replacement during injection', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root } = env;
  let probes = 0;
  browser.runInPage = async () => {
    probes++;
    if (probes > 1) return { matched: true };
    state.frames = [{ ...root, documentId: 'next-root' }];
    throw new Error('No document with that id.');
  };
  const waiting = call('browser_wait', { selector: '#late', until: 'visible', timeoutMs: 450 });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, conditionMet: true, until: 'visible' });
  assert.equal(probes, 2);
});

test('query waits surface a navigation instead of retrying it', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call, state, root } = env;
  browser.runInPage = async () => {
    state.frames = [{ ...root, documentId: 'next-root' }];
    return { matched: false };
  };
  const waiting = call('browser_wait', { query: 'late text', timeoutMs: 50 });
  const rejected = assert.rejects(waiting, /page or session changed/);
  await setImmediate();
  // A retried navigation would run to the timeout instead of rejecting.
  while (env.timers.size) await poll(env);
  await rejected;
});

test('a hanging wait ends at its deadline or cancellation and ignores a late selector match', async (t) => {
  for (const cancelled of [false, true]) {
    const { call, browser, timers } = await controllerFixture(t);
    const late = Promise.withResolvers();
    const started = Promise.withResolvers();
    const abort = new AbortController();
    const original = browser.runInPage;
    browser.runInPage = async (id, documentId, operation) => {
      if (operation.kind === 'page-metrics') return {};
      if (operation.kind !== 'verify-selector') return original(id, documentId, operation);
      started.resolve(operation.matchRef);
      return late.promise;
    };
    const waiting = call('browser_wait', { selector: '#late', until: 'visible', timeoutMs: 50 }, abort.signal);
    const matchRef = await started.promise;
    if (cancelled) {
      abort.abort(new Error('Wait cancelled'));
      await assert.rejects(waiting, /Wait cancelled/);
    } else {
      const expire = [...timers].find(([timer]) => timer.delay === 50)?.[1];
      assert.ok(expire, 'the deadline is armed while the probe is pending');
      expire();
      assert.equal((await waiting).timedOut, true);
    }
    assert.equal((await call('browser_page_metrics')).tabId, tabId);
    late.resolve({ matched: true, ref: matchRef, label: 'Late' });
    await setImmediate();
    await assert.rejects(call('browser_element', { ref: matchRef }), /fresh snapshot/);
  }
});

test('a long wait arms the deadline in chunks while the current page probe is stalled', async (t) => {
  const { call, browser, state, timers } = await controllerFixture(t);
  browser.runInPage = async () => new Promise(() => {});
  const waiting = call('browser_wait', { query: 'late', timeoutMs: maxTimerDelayMs + 50 });
  await setImmediate();
  for (const delay of [maxTimerDelayMs, 50]) {
    const [[timer, expire]] = timers;
    assert.equal(timer.delay, delay);
    timers.delete(timer);
    state.now += delay;
    expire();
  }
  assert.equal((await waiting).timedOut, true);
  assert.equal(timers.size, 0);
});
