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
        state.onTabQuery?.(query);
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
        const groupIds = ids.map((id) => tabs.get(id).groupId);
        for (const id of ids) tabs.get(id).groupId = -1;
        for (const groupId of groupIds) {
          if (![...tabs.values()].some((tab) => tab.groupId === groupId)) groups.delete(groupId);
        }
      },
    },
    windows: { async update(...args) { calls.push(['updateWindow', ...args]); throw new Error('Window was closed'); } },
    tabGroups: {
      async query() {
        await state.onGroupQuery?.();
        return [...groups].map(([id, style]) => ({ id, ...style }));
      },
      async get(id) {
        if (!groups.has(id)) throw new Error('Group was closed');
        return groups.get(id);
      },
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

test('activating a tab selects it without focusing its window', async () => {
  const { actions, calls } = fixture();
  assert.deepEqual(await actions.activateTab(7), { id: 7, windowId: 2 });
  assert.deepEqual(calls, [['updateTab', 7, { active: true }]]);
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

test('neutralize branding and relinquish ownership if users add tabs to a managed group', async () => {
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
  const cleared = calls.slice();
  assert.equal(await actions.groupTab(tab, 'a'), false);
  assert.equal(tab.groupId, 41);
  tabs.delete(7);
  await actions.ungroupTab(7);
  assert.deepEqual(calls, cleared, 'a relinquished group and a closed group need no vendor writes');
});

test('group changes tolerate unsupported browsers, closed tabs and failed operations', async () => {
  const group = () => assert.fail('Grouping should be skipped');
  const tab = { id: 1, windowId: 2 };
  for (const api of [{ tabs: { group }, tabGroups: {} }, { tabs: { group, ungroup: group } }, { tabs: {} }]) {
    const { clearOrphanedTabGroups, groupTab, ungroupTab } = createTabActions(api);
    await clearOrphanedTabGroups();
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

test('startup ungroups only orphan groups with current or legacy titles, across windows', async () => {
  const { actions, calls, groups, add, tabs } = fixture();
  const titles = ['AINSEP', 'AINSEP · MCP session 1', 'AINSEP - Notes', 'AINSEP notes', 'My AINSEP · Notes', undefined];
  const [current, dot, dash, ...userTabs] = titles.map((title, index) => {
    const id = 100 + index;
    groups.set(id, { title });
    return add(id, index, { groupId: id, windowId: index });
  });
  const extra = add(200, dot.index + 1, { groupId: dot.groupId, windowId: dot.windowId });
  await actions.clearOrphanedTabGroups();
  await actions.clearOrphanedTabGroups();
  assert.deepEqual(calls, [['ungroup', [current.id]], ['ungroup', [dot.id, extra.id]], ['ungroup', [dash.id]]]);
  assert.deepEqual([...groups.keys()], userTabs.map(({ id }) => id));
  assert.equal(tabs.size, titles.length + 1, 'cleanup does not close tabs');
});

test('orphan sweeps preserve live groups and tolerate groups closing or being renamed mid-scan', async () => {
  const { actions, calls, groups, state, add } = fixture();
  const active = add(1, 0);
  await actions.groupTab(active, 'owner');
  for (const id of [100, 101, 102, 103]) groups.set(id, { title: 'AINSEP' });
  const renamed = add(2, 1, { groupId: 101 });
  add(3, 2, { groupId: 102 });
  const stale = add(4, 3, { groupId: 103 });
  state.onTabQuery = ({ groupId }) => {
    if (groupId === 101) groups.set(groupId, { title: 'Notes' });
    if (groupId === 102) groups.delete(groupId);
  };
  await actions.clearOrphanedTabGroups();
  assert.equal(groups.get(active.groupId).title, 'AINSEP');
  assert.equal(groups.get(renamed.groupId).title, 'Notes');
  assert.equal(stale.groupId, -1, 'a closed group does not prevent cleanup of the next one');
  assert.deepEqual(calls.filter(([call]) => call === 'ungroup'), [['ungroup', [stale.id]]]);
  await actions.ungroupTab(active.id);
  assert.equal(active.groupId, -1, 'the active group is still tracked');
});

test('orphan cleanup is optional and serialized before new agent grouping', async () => {
  const { actions, groups, state, add } = fixture();
  const missingQuery = createTabActions({ tabs: { group() {}, ungroup() {} }, tabGroups: {} });
  await missingQuery.clearOrphanedTabGroups();
  const tab = add(1, 0, { groupId: 100 });
  groups.set(tab.groupId, { title: 'AINSEP · MCP session 1' });
  const scan = Promise.withResolvers();
  state.onGroupQuery = () => scan.promise;
  const cleanup = actions.clearOrphanedTabGroups();
  const grouping = actions.groupTab(tab, 'owner');
  scan.resolve();
  await cleanup;
  assert.equal(await grouping, true, 'a new action can group the tab after the stale label is cleared');
  assert.notEqual(tab.groupId, 100);
  assert.equal(groups.get(tab.groupId).title, 'AINSEP');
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

test('ungrouping an unknown tab issues no browser group commands', async () => {
  const { actions, calls, state } = fixture();
  state.onTabQuery = () => assert.fail('Unknown tab reached the vendor');
  assert.equal(await actions.ungroupTab(99), undefined);
  assert.deepEqual(calls, []);
});

test('a failed neutralization still relinquishes the group', async () => {
  const { actions, add, calls, state } = fixture();
  const tab = add(1, 0);
  assert.equal(await actions.groupTab(tab, 'agent'), true);
  const user = add(2, 1, { groupId: tab.groupId });
  state.onGroupUpdate = () => { throw new Error('The group was changed externally.'); };
  await actions.ungroupTab(tab.id);
  assert.deepEqual(calls.at(-1), ['updateGroup', 41, { title: '', color: 'grey' }]);
  const attempted = calls.slice();
  assert.equal(await actions.groupTab(tab, 'agent'), false);
  assert.equal(tab.groupId, user.groupId);
  assert.deepEqual(calls, attempted);
});

function windowFixture(windows, tabs = []) {
  const calls = [];
  const actions = createTabActions({
    tabs: {
      get: async (id) => tabs.find((tab) => tab.id === id),
      query: async ({ windowId }) => tabs.filter((tab) => tab.windowId === windowId),
      create: async (args) => {
        calls.push(['createTab', args]);
        const target = args.windowId ?? windows.find(({ type }) => type === 'normal')?.id;
        if (windows.find(({ id }) => id === target)?.type !== 'normal') throw new Error('No current window');
        return { id: 7 };
      },
      remove: async (id) => { calls.push(['removeTab', id]); },
    },
    windows: {
      get: async (id) => windows.find((entry) => entry.id === id),
      getAll: async () => windows,
      create: async (args) => { calls.push(['createWindow', args]); return { tabs: [{ id: 8 }] }; },
    },
  });
  return { actions, calls };
}

test('a background tab opens in the requested window, another normal window, or a new one', async () => {
  const url = 'https://fixture.test/page';
  const normal = { id: 1, type: 'normal' };
  const popup = { id: 2, type: 'popup' };
  const requested = windowFixture([normal, popup]);
  assert.deepEqual(await requested.actions.openBackgroundTab(url, 1), { id: 7 });
  assert.deepEqual(requested.calls, [['createTab', { url, active: false, windowId: 1 }]]);
  assert.deepEqual(await requested.actions.openBackgroundTab(url, 2), { id: 7 }, 'a popup cannot hold the tab');
  assert.deepEqual(requested.calls.at(-1), ['createTab', { url, active: false }]);
  const none = windowFixture([popup]);
  assert.deepEqual(await none.actions.openBackgroundTab(url), { id: 8 });
  assert.deepEqual(none.calls.at(-1), ['createWindow', { url }]);
});

test('closing the last visible tab keeps a normal window open with an empty tab', async () => {
  const windows = [{ id: 1, type: 'normal' }, { id: 2, type: 'popup' }, { id: 3, type: 'normal' }];
  const { actions, calls } = windowFixture(windows, [
    { id: 11, windowId: 1 }, { id: 12, windowId: 1, hidden: true },
    { id: 21, windowId: 2 },
    { id: 31, windowId: 3 }, { id: 32, windowId: 3 },
  ]);
  for (const id of [11, 21, 31]) await actions.closeTab(id);
  assert.deepEqual(calls, [['createTab', { windowId: 1 }], ['removeTab', 11], ['removeTab', 21], ['removeTab', 31]]);
});
