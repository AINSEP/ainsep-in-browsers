import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, owner, ref, runTimers, tabId } from './fixture.mjs';

const reloaded = /unloaded this page .* loaded it again/;

// The browser unloads the shared tab after the agent has read it.
async function sleepingFixture(t, wakes) {
  const reload = t.mock.fn(async () => {});
  const env = await controllerFixture(t, { browser: { reload } }, { reviewActions: false });
  const { tab, root, state, timers } = env;
  tab.status = 'complete';
  await env.call('browser_snapshot');
  state.reads.length = 0;
  Object.assign(tab, { discarded: true });
  // What the browser does between the lookups, one step each time.
  const steps = [];
  reload.mock.mockImplementation(async () => wakes?.({ ...env, steps }));
  // Runs a call to its end while moving the clock with each timer.
  async function settle(name, args, signal) {
    const reply = env.call(name, args, signal).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await runTimers(timers, ({ delay }) => {
      state.now += delay;
      steps.shift()?.();
    });
    return reply;
  }
  return { ...env, reload, settle, root };
}

function finishLoading({ controller, tab, root }) {
  controller.tabChanged(tabId, { status: 'loading' });
  Object.assign(tab, { discarded: false, status: 'complete' });
  root.documentId = 'reloaded';
}

test('a tool wakes a tab that fell asleep and says that the page was loaded again', async (t) => {
  const { settle, reload, state } = await sleepingFixture(t, finishLoading);
  const { value } = await settle('browser_snapshot');
  assert.equal(value.frames[0].title, 'reloaded', 'the snapshot reads the new document');
  assert.match(value.pageReloaded, reloaded);
  assert.deepEqual(
    reload.mock.calls.map(({ arguments: args }) => args),
    [[tabId]],
  );
  assert.equal(state.reads[0].documentId, 'reloaded');
  const next = await settle('browser_snapshot');
  assert.equal('pageReloaded' in next.value, false, 'a page that is awake is left alone');
  assert.equal(reload.mock.callCount(), 1);
});

test('a reference from before the page was unloaded is refused with the reason', async (t) => {
  const { settle, reload } = await sleepingFixture(t, finishLoading);
  const { error } = await settle('browser_click', { ref });
  assert.match(error.message, reloaded);
  assert.match(error.message, /Take a fresh snapshot\.$/);
  assert.equal(error.failure.code, 'STALE_REF');
  assert.equal(reload.mock.callCount(), 1);
});

test('waking waits until the same document has finished loading twice in a row', async (t) => {
  const lookups = [];
  const { settle, browser, state } = await sleepingFixture(t, ({ controller, tab, root }) => {
    controller.tabChanged(tabId, { status: 'loading' });
    Object.assign(tab, { discarded: false, status: 'loading' });
    const steps = [
      () => (tab.status = 'complete'),
      () => (root.documentId = 'provisional'),
      () => (root.documentId = 'reloaded'),
      () => {},
    ];
    browser.frames = async () => {
      lookups.push(root.documentId);
      return state.frames;
    };
    const { tab: read } = browser;
    browser.tab = async (id) => {
      steps.shift()?.();
      return read(id);
    };
  });
  const { value } = await settle('browser_snapshot');
  assert.equal(value.frames[0].title, 'reloaded');
  assert.deepEqual(lookups.slice(0, 4), ['root', 'provisional', 'reloaded', 'reloaded']);
});

// Firefox fills the tab with an empty document under the page's address, says that it is complete, and then loads the page.
function restoreThenLoad({ controller, tab, root, steps }) {
  const commit = (documentId) => {
    root.documentId = documentId;
    controller.frameChanged({ tabId, frameId: 0, documentId, url: tab.url });
  };
  Object.assign(tab, { discarded: false, status: 'complete' });
  commit('empty');
  controller.tabChanged(tabId, { status: 'complete', url: tab.url });
  steps.push(
    () => {},
    () => {},
    () => {},
    () => {
      controller.tabChanged(tabId, { status: 'loading' });
      tab.status = 'loading';
    },
    () => {
      commit('reloaded');
      tab.status = 'complete';
    },
  );
}

test('the empty document that a browser shows before it loads the page again is not taken for the page', async (t) => {
  const read = await sleepingFixture(t, restoreThenLoad);
  assert.equal((await read.settle('browser_snapshot')).value.frames[0].title, 'reloaded');
  assert.equal(
    read.state.reads.some(({ documentId }) => documentId === 'empty'),
    false,
  );

  const click = await sleepingFixture(t, restoreThenLoad);
  const { error } = await click.settle('browser_click', { ref });
  assert.equal(error.failure.code, 'STALE_REF');
  assert.equal(click.root.documentId, 'reloaded', 'the click waits for the page');
});

test('a page that never finishes loading is used as it is after the wait', async (t) => {
  const { settle, state } = await sleepingFixture(t, ({ controller, tab }) => {
    controller.tabChanged(tabId, { status: 'loading' });
    Object.assign(tab, { discarded: false, status: 'loading' });
  });
  const { value } = await settle('browser_snapshot');
  assert.match(value.pageReloaded, reloaded);
  assert.equal(state.now, 10_000);
});

test('waking stops with the call or with the share', async (t) => {
  const cancel = new AbortController();
  const cancelled = await sleepingFixture(t, () => cancel.abort(new Error('Cancelled by the test.')));
  assert.match((await cancelled.settle('browser_snapshot', {}, cancel.signal)).error.message, /Cancelled by the test/);

  const released = await sleepingFixture(t, ({ controller }) => controller.release(tabId));
  assert.match((await released.settle('browser_snapshot')).error.message, /The tab was released/);
  assert.equal(released.state.now, 0, 'a released tab is not waited for');
});

test('a tab whose share ends during the lookup is not loaded', async (t) => {
  const { settle, reload, browser, controller, tab } = await sleepingFixture(t);
  browser.tab = async () => {
    controller.release(tabId);
    return tab;
  };
  assert.match((await settle('browser_snapshot')).error.message, /The tab was released/);
  assert.equal(reload.mock.callCount(), 0);
});

test('a tab that cannot be looked up is left to the tool to report', async (t) => {
  const { settle, reload, browser } = await sleepingFixture(t);
  browser.tab = async () => {
    throw new Error('No tab with that ID.');
  };
  assert.match((await settle('browser_snapshot')).error.message, /No tab with that ID|closed/);
  assert.equal(reload.mock.callCount(), 0);
});

test('calls that do not need the page leave the tab asleep', async (t) => {
  const { settle, reload, browser, controller } = await sleepingFixture(t);
  browser.navigate = async () => {};
  assert.equal((await settle('browser_navigate', { url: 'https://fixture.test/next' })).value.dispatched, true);
  assert.equal(reload.mock.callCount(), 0);
  assert.equal((await settle('browser_history', { direction: 'reload' })).value.dispatched, true);
  assert.equal(reload.mock.callCount(), 1, 'the reload itself wakes the tab');

  controller.connect('agent:other', 'Another agent');
  await assert.rejects(controller.call('agent:other', 'browser_snapshot', { args: { tabId } }), /not shared/);
  assert.equal(reload.mock.callCount(), 1, 'another session cannot reload the tab');
  controller.stop();
  await assert.rejects(controller.call(owner, 'browser_snapshot', { args: { tabId } }), /not shared/);
  assert.equal(reload.mock.callCount(), 1);
});

test('a sleeping tab is never reloaded for a replacement grant', async (t) => {
  const { settle, reload, browser, controller, share } = await sleepingFixture(t);
  const read = browser.tab;
  browser.tab = async (id) => {
    browser.tab = read;
    controller.release(tabId);
    await share();
    return read(id);
  };
  assert.match((await settle('browser_snapshot')).error?.message ?? '', /The tab was released/);
  assert.equal(reload.mock.callCount(), 0);
});

test('a wake reports release if the grant changes during reload', async (t) => {
  const { settle, reload, controller, share, state } = await sleepingFixture(t);
  reload.mock.mockImplementation(async () => {
    controller.release(tabId);
    await share();
  });
  assert.match((await settle('browser_snapshot')).error?.message ?? '', /The tab was released/);
  assert.deepEqual(state.reads, []);
});

test('waking skips the reload if document invalidation releases the grant', async (t) => {
  let invalidate = () => {};
  const reload = t.mock.fn(async () => {});
  const { call, controller, tab } = await controllerFixture(
    t,
    { browser: { reload } },
    { onInvalidated: (_id, reason) => invalidate(reason) },
  );
  tab.discarded = true;
  invalidate = (reason) => {
    if (reason === 'navigating') controller.release(tabId);
  };
  await assert.rejects(call('browser_snapshot'), /The tab was released/);
  assert.equal(reload.mock.callCount(), 0);
});
