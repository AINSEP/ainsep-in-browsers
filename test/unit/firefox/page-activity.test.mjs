import assert from 'node:assert/strict';
import test from 'node:test';
import { hookPageConsole, relayPageConsole } from '../../../src/core/page/console-hook.js';
import { createPageActivity } from '../../../src/firefox/page-activity.js';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
const scope = { tabId, origin, documentId: 'doc' };

function eventSource() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].forEach((listener) => listener(...args)),
    size: () => listeners.size,
  };
}

function fakeFirefox(inject = async () => [{ documentId: 'doc', frameId: 0, result: undefined }]) {
  // The Firefox ports add the active lifecycle that webNavigation omits; tests that call the activity directly need it.
  const state = { frames: [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: `${origin}/` }] };
  const injections = [];
  const webRequest = Object.fromEntries(
    ['onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'].map((name) => [name, eventSource()]),
  );
  const api = {
    runtime: { id: 'ainsep', onMessage: eventSource() },
    webNavigation: { getAllFrames: async () => state.frames, onCommitted: eventSource() },
    webRequest,
    scripting: {
      async executeScript(options) {
        injections.push(options);
        return inject(options, state);
      },
    },
  };
  const sender = (extra = {}) => ({ id: 'ainsep', frameId: 0, tab: { id: tabId }, url: `${origin}/page`, ...extra });
  const message = (entry) => ({ type: 'ainsep-console-entry', entry });
  return { api, state, injections, sender, message };
}

const read = (devtools, kind, query = {}) => devtools.readLog(tabId, { origin, kind, ...query });

test('Firefox starts tracking by watching requests and hooking the page console', async () => {
  const firefox = fakeFirefox();
  const { devtools } = createFirefoxPorts(firefox.api);
  const getAllFrames = test.mock.method(firefox.api.webNavigation, 'getAllFrames');
  assert.equal(devtools.tracking(tabId), false);
  const started = await devtools.startLog(scope);
  assert.equal(started.tracking, true);
  assert.equal(getAllFrames.mock.callCount(), 2, 'the document is checked before and after the hook');
  assert.deepEqual(await devtools.startLog(scope), started, 'a second start keeps the same log');
  assert.equal(devtools.tracking(tabId), true);
  const target = { tabId, documentIds: ['doc'] };
  assert.deepEqual(firefox.injections, [
    { target, injectImmediately: true, args: ['ainsep-console-entry', 'ainsep-console-entry'], func: relayPageConsole },
    {
      target,
      injectImmediately: true,
      args: ['ainsep-console-entry', 'ainsep-console-entry'],
      world: 'MAIN',
      func: hookPageConsole,
    },
  ]);
  assert.equal(firefox.api.webRequest.onCompleted.size(), 1);
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  assert.equal(firefox.api.webNavigation.onCommitted.size(), 1);

  firefox.api.webRequest.onBeforeRequest.emit({
    requestId: '1',
    url: `${origin}/api`,
    method: 'GET',
    type: 'xmlhttprequest',
    documentUrl: `${origin}/page`,
    timeStamp: 5,
  });
  assert.deepEqual(read(devtools, 'network').entries, [{ url: `${origin}/api`, method: 'GET', type: 'XHR' }]);

  await devtools.stopLog(tabId);
  await devtools.stopLog(tabId);
  assert.equal(devtools.tracking(tabId), false);
  assert.throws(() => read(devtools, 'console'), /tracking stopped/);
  assert.equal(firefox.api.webRequest.onCompleted.size(), 0);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webNavigation.onCommitted.size(), 0);
});

test('console entries come only from the extension relay in the tracked top-level page', async () => {
  const firefox = fakeFirefox();
  const activity = createPageActivity(firefox.api, { now: () => 42 });
  await activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  const { sender, message } = firefox;
  const emit = (...args) => firefox.api.runtime.onMessage.emit(...args);
  emit(
    message({ level: 'warning', text: 'kept', url: `${origin}/app.js`, line: 3, timestamp: 9, exception: true }),
    sender(),
  );
  emit(
    message({ level: 'nonsense', text: 'x'.repeat(2500), url: 'u'.repeat(1500), line: 1.5, timestamp: 'later' }),
    sender(),
  );
  emit(message(null), sender());
  emit(message({ text: 'empty url', url: '' }), sender());
  emit({ type: 'other', entry: { text: 'wrong type' } }, sender());
  emit(undefined, sender());
  emit(message({ text: 'foreign' }), sender({ id: 'other-extension' }));
  emit(message({ text: 'frame' }), sender({ frameId: 3 }));
  emit(message({ text: 'other tab' }), sender({ tab: { id: 8 } }));
  emit(message({ text: 'no tab' }), sender({ tab: undefined }));
  emit(message({ text: 'no url' }), sender({ url: 'not a url' }));
  emit(message({ text: 'other site' }), sender({ url: 'https://other.test/' }));
  const entries = activity.read(tabId, { origin, kind: 'console' }).entries;
  assert.deepEqual(entries[0], {
    level: 'warning',
    exception: true,
    text: 'kept',
    url: `${origin}/app.js`,
    line: 3,
    timestamp: 9,
  });
  assert.deepEqual(
    { ...entries[1], text: entries[1].text.length, url: entries[1].url.length },
    { level: 'other', text: 2001, url: 1001, timestamp: 42 },
  );
  assert.deepEqual(entries[2], { level: 'other', text: '', timestamp: 42 });
  assert.deepEqual(entries[3], { level: 'other', text: 'empty url', timestamp: 42 });
  assert.equal(entries.length, 4);
  assert.equal(activity.read(tabId, { origin: 'https://other.test', kind: 'console' }).entries.length, 1);
});

test('later top-level pages of a tracked tab are hooked as soon as they commit', async () => {
  let fail = false;
  const firefox = fakeFirefox(async () => {
    if (fail) throw new Error('Missing host permission for the tab');
    return [];
  });
  const activity = createPageActivity(firefox.api);
  await activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  const commit = (details) => firefox.api.webNavigation.onCommitted.emit(details);
  commit({ tabId, frameId: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  commit({ tabId, frameId: 2 });
  commit({ tabId: 8, frameId: 0 });
  fail = true;
  commit({ tabId, frameId: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const later = firefox.injections.slice(2).map(({ target, world }) => ({ target, world }));
  assert.deepEqual(later, [
    { target: { tabId, frameIds: [0] }, world: undefined },
    { target: { tabId, frameIds: [0] }, world: 'MAIN' },
    { target: { tabId, frameIds: [0] }, world: undefined },
  ]);
});

test('a failed start forgets the tab and its listeners', async () => {
  const firefox = fakeFirefox(async () => {
    throw new Error('Missing host permission for the tab');
  });
  const activity = createPageActivity(firefox.api);
  const target = { ...scope, getFrames: firefox.api.webNavigation.getAllFrames };
  await assert.rejects(activity.start(target), /Missing host permission/);
  assert.equal(activity.tracking(tabId), false);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webRequest.onBeforeRequest.size(), 0);

  const changed = fakeFirefox(async (_options, state) => {
    state.frames = [{ frameId: 0, documentId: 'next', documentLifecycle: 'active', url: `${origin}/` }];
    return [];
  });
  const next = createPageActivity(changed.api);
  await assert.rejects(
    next.start({ ...scope, getFrames: changed.api.webNavigation.getAllFrames }),
    /shared page changed/,
  );
  assert.equal(next.tracking(tabId), false);
});

test('two tracked tabs share the listeners until the last one stops', async () => {
  const firefox = fakeFirefox();
  const activity = createPageActivity(firefox.api);
  const getFrames = firefox.api.webNavigation.getAllFrames;
  await activity.start({ ...scope, getFrames });
  await activity.start({ ...scope, tabId: 8, getFrames });
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  await activity.stop(tabId);
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  assert.equal(firefox.api.webRequest.onBeforeRequest.size(), 1);
  await activity.stop(8);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webNavigation.onCommitted.size(), 0);
});

test('a start that fails after the tab was released leaves the release in place', async () => {
  let fail;
  const firefox = fakeFirefox(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  const activity = createPageActivity(firefox.api);
  const starting = activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activity.tracking(tabId), true);
  await activity.stop(tabId);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  fail(new Error('The tab closed.'));
  await assert.rejects(starting, /tab closed/);
  assert.equal(activity.tracking(tabId), false);
});

test('concurrent starts for one Firefox tab register a single set of request listeners', async () => {
  const { api, injections } = fakeFirefox();
  const { devtools } = createFirefoxPorts(api);
  const [first, second] = await Promise.all([devtools.startLog(scope), devtools.startLog(scope)]);
  assert.deepEqual(second, first);
  assert.equal(injections.length, 2, 'only one relay and one console hook were injected');
  assert.equal(api.webRequest.onCompleted.size(), 1);
  await devtools.stopLog(tabId);
  assert.equal(api.webRequest.onCompleted.size(), 0);
});
