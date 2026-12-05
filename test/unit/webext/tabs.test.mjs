import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabActions } from '../../../src/webext/tabs.js';

function fixture() {
  const calls = [];
  const groups = new Map();
  const tabs = new Map();
  const state = { next: 41, failGroup: false, windowId: 2 };
  const actions = createTabActions({
    tabs: {
      async create(args) { calls.push(['createTab', args]); return { id: 7 }; },
      async update(tabId, change) { calls.push(['updateTab', tabId, change]); return { id: tabId, windowId: state.windowId }; },
      async get(id) { return tabs.get(id); },
      async query(query) {
        return [...tabs.values()].filter((tab) => Object.entries(query).every(([key, value]) => tab[key] === value));
      },
      async group(args) {
        calls.push(['group', args]);
        if (state.failGroup) throw new Error('Unable to group fixture tab');
        const id = args.groupId ?? state.next++;
        for (const tabId of args.tabIds) tabs.get(tabId).groupId = id;
        return id;
      },
      async ungroup(ids) {
        calls.push(['ungroup', ids]);
        for (const id of ids) tabs.get(id).groupId = -1;
      },
    },
    windows: { async update(...args) { calls.push(['updateWindow', ...args]); throw new Error('Window was closed'); } },
    tabGroups: {
      async update(groupId, change) {
        calls.push(['updateGroup', groupId, change]);
        await state.onGroupUpdate?.(groupId);
        groups.set(groupId, change);
      },
    },
  });
  const add = (id, index, change = {}) => {
    const tab = { id, index, windowId: 2, groupId: -1, ...change };
    tabs.set(id, tab);
    return tab;
  };
  return { actions, calls, groups, state, add, tabs };
}

test('tab creation retains the opener and window and focus tolerates a closed window', async () => {
  const { actions, calls, state } = fixture();
  const url = 'https://fixture.test/page';
  assert.deepEqual(await actions.openTab(url, { id: 1, windowId: 2 }), { id: 7 });
  assert.deepEqual(await actions.focusTab(7), { id: 7, windowId: 2 });
  state.windowId = undefined;
  assert.equal((await actions.focusTab(8)).id, 8);
  assert.deepEqual(calls, [
    ['createTab', { url, active: false, windowId: 2, openerTabId: 1 }],
    ['updateTab', 7, { active: true }], ['updateWindow', 2, { focused: true }],
    ['updateTab', 8, { active: true }],
  ]);
});

test('adjacent active tabs share one short yellow group until the last tab idles', async () => {
  const { actions, calls, groups, add } = fixture();
  const first = add(1, 0);
  const second = add(2, 1);
  const group = (tab) => actions.groupTab(tab, 'owner-with-a-long-name');
  assert.deepEqual(await Promise.all([group(first), group(second)]), [true, true]);
  assert.deepEqual(calls, [
    ['group', { tabIds: [1], createProperties: { windowId: 2 } }],
    ['updateGroup', 41, { title: 'AINSEP', color: 'yellow' }],
    ['group', { tabIds: [2], groupId: 41 }],
  ]);
  await actions.ungroupTab(1);
  assert.equal(second.groupId, 41);
  assert.equal(calls.length, 3);
  await actions.ungroupTab(2);
  assert.deepEqual(calls.at(-1), ['ungroup', [1, 2]]);
  assert.deepEqual([first.index, second.index], [0, 1], 'ungrouping keeps the tabs in order');
  assert.equal(await group(first), true);
  assert.deepEqual(groups.get(42), { title: 'AINSEP', color: 'yellow' });
});

test('existing user groups, pinned tabs, other clients and gaps never move', async () => {
  const { actions, calls, add } = fixture();
  const first = add(1, 0);
  const next = add(2, 1);
  add(3, 2, { groupId: 99 });
  const pinned = add(4, 3, { pinned: true });
  const existing = add(5, 4, { groupId: 99 });
  const pastGap = add(6, 5);
  const window = add(7, 0, { windowId: 3 });
  assert.equal(await actions.groupTab(pinned, 'a'), false);
  assert.equal(await actions.groupTab(existing, 'a'), false);
  assert.equal(await actions.groupTab(first, 'a'), true);
  assert.equal(await actions.groupTab(first, 'b'), false, 'do not rebrand a different active client group');
  assert.equal(await actions.groupTab(next, 'b'), true);
  assert.equal(await actions.groupTab(pastGap, 'a'), true);
  assert.equal(await actions.groupTab(window, 'a'), true);
  assert.deepEqual(calls.filter(([type]) => type === 'group').map(([, args]) => args), [
    { tabIds: [1], createProperties: { windowId: 2 } },
    { tabIds: [2], createProperties: { windowId: 2 } },
    { tabIds: [6], createProperties: { windowId: 2 } },
    { tabIds: [7], createProperties: { windowId: 3 } },
  ]);
});

test('neutralize branding if users add tabs to a managed group, then restore it on action', async () => {
  const { actions, calls, add, tabs } = fixture();
  const tab = add(1, 0);
  assert.equal(await actions.groupTab(tab, 'a'), true);
  const user = add(5, 1, { groupId: 41 });
  const moved = add(7, 1);
  user.index = 2;
  assert.equal(await actions.groupTab(moved, 'a'), true, 'never insert a tab inside an existing group');
  assert.notEqual(moved.groupId, tab.groupId);
  const afterForeign = add(8, 3);
  assert.equal(await actions.groupTab(afterForeign, 'a'), true);
  assert.notEqual(afterForeign.groupId, tab.groupId, 'a user-added tab cannot anchor a group extension');
  await actions.ungroupTab(1);
  assert.deepEqual(calls.at(-1), ['updateGroup', 41, { title: '', color: 'grey' }]);
  assert.equal(user.groupId, 41);
  assert.equal(await actions.groupTab(tab, 'a'), true);
  assert.deepEqual(calls.at(-1), ['updateGroup', 41, { title: 'AINSEP', color: 'yellow' }]);
  tabs.delete(7);
  await actions.ungroupTab(7);
  assert.deepEqual(calls.at(-1), ['updateGroup', 41, { title: 'AINSEP', color: 'yellow' }], 'a closed group needs no changes');
});

test('group changes tolerate unsupported browsers, closed tabs and failed operations', async () => {
  const group = () => assert.fail('Grouping should be skipped');
  const tab = { id: 1, windowId: 2 };
  for (const api of [{ tabs: { group }, tabGroups: {} }, { tabs: { group, ungroup: group } }, { tabs: {} }]) {
    const { groupTab, ungroupTab } = createTabActions(api);
    assert.equal(await groupTab(tab, 'owner'), false);
    await ungroupTab(1);
  }
  const { actions, state, add } = fixture();
  await actions.ungroupTab(9);
  assert.equal(await actions.groupTab(tab, 'owner'), false);
  add(1, 0);
  state.failGroup = true;
  assert.equal(await actions.groupTab(tab, 'owner'), false);
});

test('disconnect cleanup waits for an in-flight group update and can never be overtaken by it', async () => {
  const { actions, calls, state, add } = fixture();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  state.onGroupUpdate = async () => {
    started.resolve();
    await pending.promise;
  };
  const showing = actions.groupTab(add(1, 0), 'agent:fixture');
  await started.promise;
  const hiding = actions.ungroupTab(1);
  pending.resolve();
  assert.equal(await showing, true);
  await hiding;
  assert.deepEqual(calls.at(-1), ['ungroup', [1]]);
});
