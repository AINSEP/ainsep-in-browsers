import assert from 'node:assert/strict';
import test from 'node:test';
import { sidebarCheckpoint, restoreSidebar } from '../../../../src/core/controller/sidebar-session.js';

const origin = 'https://fixture.test';
const owner = 'panel:run';
const handoff = { id: 'handoff', reason: 'manual' };
const grant = {
  tabId: 7,
  popups: [101],
  downloadIds: [92],
  committedUrl: origin + '/first',
  origin,
  refs: [['ref', { documentId: 'page' }]],
  files: [],
  handoff,
};

function context(onChange = () => {}) {
  return {
    tabs: new Map(),
    retiringGrants: new Map(),
    newGrantId: () => crypto.randomUUID(),
    approvals: new Map(),
    clients: new Map([[owner, 'Sidebar']]),
    activity: [],
    requests: new Map(),
    taskPauses: new Map(),
    iconWatchers: new Set(),
    browser: {
      tab: async (id) => ({ id, url: id === 9 ? 'https://replacement.test' : origin }),
      hasAccess: async () => true,
    },
    now: () => 1,
    onChange,
  };
}

test('restore rechecks each tab and reconstructs handoff and pause without inheriting unrelated shares', async () => {
  const restored = context();
  restored.tabs.set(6, { owner: 'another' });
  await restoreSidebar(restored, owner, {
    paused: true,
    grants: [grant, { ...grant, handoff: undefined, tabId: 8 }, { ...grant, tabId: 9 }],
  });
  assert.deepEqual([...restored.tabs.keys()], [6, 7, 8]);
  assert.equal(restored.tabs.get(7).handoff, handoff);
  assert.equal(restored.tabs.get(7).developer.lifetime.signal.aborted, false);
  assert.notEqual(restored.tabs.get(7).developer.generation, restored.tabs.get(8).developer.generation);
  const wait = restored.tabs.get(7).handoffWait;
  assert.ok(wait.promise instanceof Promise);
  const marker = Symbol('handoff resumed');
  wait.resolve(marker);
  assert.equal(await wait.promise, marker, 'restore creates a resolvable handoff waiter');
  assert.equal(restored.tabs.get(8).handoffWait, undefined);
  assert.deepEqual(sidebarCheckpoint(restored, owner), {
    paused: true,
    grants: [grant, { ...grant, handoff: undefined, tabId: 8 }],
  });
});

test('the alert of a restored handoff still goes away when the wait ends', async (t) => {
  const clear = t.mock.fn(async () => {});
  const restored = { ...context(), notifications: { clear } };
  await restoreSidebar(restored, owner, { grants: [grant] });
  assert.equal(clear.mock.callCount(), 0);
  restored.tabs.get(7).handoffWait.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    clear.mock.calls.map(({ arguments: args }) => args),
    [['ainsep.handoff.7']],
  );
});

test('grant hydration does not reclaim a tab released while sharing', async () => {
  const released = [];
  const restored = context(() => {
    if (!restored.tabs.has(grant.tabId)) return;
    released.push(grant.tabId);
    restored.tabs.delete(grant.tabId);
  });
  await restoreSidebar(restored, owner, { paused: false, grants: [grant] });
  assert.deepEqual(released, [grant.tabId], 'the tab was granted before the simulated release');
  assert.deepEqual(sidebarCheckpoint(restored, owner), { paused: false, grants: [] });
});

test('older grants inherit the freshly checked tab URL', async () => {
  const restored = context();
  await restoreSidebar(restored, owner, { grants: [{ tabId: 7, origin }] });
  assert.equal(restored.tabs.get(7).committedUrl, origin);
});
