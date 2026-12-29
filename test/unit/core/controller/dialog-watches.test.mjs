import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { bindDialogWatches } from '../../../../src/core/controller/dialog-watches.js';
import { createTabFeatures } from '../../../../src/core/controller/tab-features.js';

const tabId = 7;

function watches() {
  const state = { watching: false, stops: 0 };
  const open = async () => {
    state.watching = true;
    return { watching: true };
  };
  const dialogs = {
    watch: open,
    watchLeaving: open,
    status: () => ({ watching: state.watching }),
    opening: () => undefined,
    stop: () => {
      state.watching = false;
      state.stops++;
    },
  };
  const grant = new AbortController();
  const page = new AbortController();
  const features = createTabFeatures(grant.signal);
  const tabs = new Map([[tabId, { developer: { features } }]]);
  const scope = { tabId, features, pageSignal: page.signal };
  return { bound: bindDialogWatches(dialogs, tabs), state, grant, page, scope, tabs };
}

test("a leave prompt's watch ends with its page", async () => {
  const { bound, state, page, scope } = watches();
  const stop = await bound.watchLeaving(scope);
  assert.equal(typeof stop, 'function');
  assert.equal(await bound.watchLeaving(scope).then(Boolean), true);
  page.abort();
  await nextTurn();
  assert.equal(state.watching, false);
});

test("the agent's watch outlasts its page and a leave prompt cannot stop it", async () => {
  const { bound, state, grant, page, scope } = watches();
  assert.deepEqual(await bound.watch(scope), { watching: true });
  assert.deepEqual(await bound.watch(scope), { watching: true });
  assert.equal(await bound.watchLeaving(scope), undefined);
  page.abort();
  await nextTurn();
  assert.equal(state.watching, true);
  grant.abort();
  await nextTurn();
  assert.equal(state.watching, false);
});

test("asking for a watch keeps a leave prompt's watch past its page", async () => {
  const { bound, state, page, scope } = watches();
  await bound.watchLeaving(scope);
  await bound.watch(scope);
  page.abort();
  await nextTurn();
  assert.equal(state.watching, true);
  assert.equal(state.stops, 0);
  await bound.stop(tabId);
  assert.equal(state.watching, false);
});

test('stopping a watch after the share is removed leaves its grant cleanup in charge', async () => {
  const { bound, state, grant, scope, tabs } = watches();
  await bound.watchShared({ ...scope, signal: grant.signal });
  tabs.delete(tabId);
  grant.abort();
  assert.equal(await bound.stop(tabId), undefined);
  await scope.features.drain();
  assert.deepEqual(state, { watching: false, stops: 1 });
});
