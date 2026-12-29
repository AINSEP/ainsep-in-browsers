import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabActions } from '../../../src/webext/tabs.js';

function fixture({ withStorage = true, withSession = withStorage } = {}) {
  const calls = [];
  const groups = new Map();
  const tabs = new Map();
  const state = { next: 41, failGroup: false, windowId: 2 };
  const recordKey = 'ainsep-agent-tab-groups';
  let records = [];
  const marker = {};
  const session = {
    async get(key) { return { [key]: marker[key] }; },
    async set(entries) { Object.assign(marker, entries); },
  };
  const actions = createTabActions({
    ...(withStorage && { storage: { ...(withSession && { session }), local: {
      async get(key) { await state.onGroupQuery?.(); return key === recordKey ? { [recordKey]: records } : {}; },
      async set(entries) { if (state.failStorage) throw new Error('Storage unavailable'); records = structuredClone(entries[recordKey]); },
    } } }),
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
        if (!groups.has(id)) groups.set(id, {});
        for (const tabId of args.tabIds) tabs.get(tabId).groupId = id;
        return id;
      },
      async ungroup(ids) {
        calls.push(['ungroup', ids]);
        if (state.failUngroup) throw new Error('Unable to ungroup fixture tab');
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
        groups.set(groupId, { ...groups.get(groupId), ...change });
      },
    },
  });
  const add = (id, index, change = {}) => {
    const tab = { id, index, windowId: 2, groupId: -1, url: `https://example.com/${id}`, ...change };
    tabs.set(id, tab);
    return tab;
  };
  const record = (tab, title, { members = [tab.id], color, urls = members.map((id) => tabs.get(id)?.url) } = {}) => {
    records.push({ id: tab.groupId, members, title, windowId: tab.windowId, color, urls });
  };
  return { actions, calls, groups, state, add, tabs, record, records: () => records };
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

test('a live group does not accumulate closed tabs in its restart record', async () => {
  const { actions, add, records, tabs } = fixture();
  const anchor = add(1, 0);
  await actions.groupTab(anchor, 'owner');
  for (const id of [2, 3, 4]) {
    const temporary = add(id, 1);
    assert.equal(await actions.groupTab(temporary, 'owner'), true);
    assert.equal(temporary.groupId, anchor.groupId);
    assert.deepEqual(records()[0].members, [anchor.id, id]);
    await actions.ungroupTab(id);
    tabs.delete(id);
  }
  await actions.followTabAddress(anchor.id);
  assert.deepEqual(records()[0].members, [anchor.id]);
  assert.deepEqual(records()[0].urls, [anchor.url]);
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
    const { clearOrphanedTabGroups, groupTab, ungroupTab, renameAgentGroups } = createTabActions(api);
    await clearOrphanedTabGroups();
    assert.equal(await groupTab(tab, 'owner'), false);
    await ungroupTab(1);
    assert.deepEqual(await renameAgentGroups('one', 'Title'), { groupingAvailable: false, updatedGroups: 0 });
  }
  const { actions, state, add } = fixture();
  await actions.ungroupTab(9);
  assert.equal(await actions.groupTab(tab, 'owner'), false);
  add(1, 0);
  state.failGroup = true;
  assert.equal(await actions.groupTab(tab, 'owner'), false);
});

test('startup clears recorded matching orphans across windows and preserves edited or unrecorded groups', async () => {
  const { actions, calls, groups, add, tabs, record, records } = fixture();
  const title = 'AINSEP · Research · 1';
  const [stale, namedByUser, edited, extended, moved, second] = Array.from({ length: 6 }, (_, index) => {
    const id = 100 + index;
    groups.set(id, { title });
    return add(id, index, { groupId: id, windowId: index });
  });
  for (const tab of [stale, edited, extended, moved, second]) record(tab, title);
  groups.set(edited.groupId, { title: 'Mine' });
  add(200, extended.index + 1, { groupId: extended.groupId, windowId: extended.windowId });
  moved.windowId = 23;
  await actions.clearOrphanedTabGroups();
  await actions.clearOrphanedTabGroups();
  assert.deepEqual(calls, [['ungroup', [stale.id]], ['ungroup', [second.id]]]);
  assert.deepEqual([...groups.keys()], [namedByUser, edited, extended, moved].map(({ groupId }) => groupId));
  assert.equal(tabs.size, 7, 'cleanup does not close tabs');
  assert.deepEqual(records(), []);
});

test('orphan sweeps preserve live groups and tolerate groups closing or being renamed mid-scan', async () => {
  const { actions, calls, groups, state, add, record } = fixture();
  const active = add(1, 0);
  await actions.groupTab(active, 'owner');
  for (const id of [100, 101, 102, 103]) groups.set(id, { title: 'AINSEP' });
  const renamed = add(2, 1, { groupId: 101 });
  const closed = add(3, 2, { groupId: 102 });
  const stale = add(4, 3, { groupId: 103 });
  for (const tab of [renamed, closed, stale]) record(tab, 'AINSEP');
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
  const { actions, groups, state, add, record } = fixture();
  const missingQuery = createTabActions({ tabs: { group() {}, ungroup() {} }, tabGroups: {} });
  await missingQuery.clearOrphanedTabGroups();
  const tab = add(1, 0, { groupId: 100 });
  groups.set(tab.groupId, { title: 'AINSEP · MCP session 1' });
  record(tab, 'AINSEP · MCP session 1');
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

test('renaming touches only matching live groups and updates their records', async () => {
  const { actions, add, groups, state, records } = fixture();
  const title = 'AINSEP · Research · 1';
  const named = 'AINSEP · Report · 1';
  const first = add(1, 0);
  const detached = add(2, 2);
  const secondWindow = add(3, 0, { windowId: 3 });
  const peer = add(4, 1, { windowId: 3 });
  for (const tab of [first, detached, secondWindow]) assert.equal(await actions.groupTab(tab, 'one', title), true);
  await actions.groupTab(peer, 'two', 'AINSEP · Research · 2');
  groups.set(detached.groupId, { title: 'User title' });
  assert.equal(await actions.groupTab(detached, 'one', title), false);
  assert.deepEqual(await actions.renameAgentGroups('one', named), { groupingAvailable: true, updatedGroups: 2 });
  assert.deepEqual(await actions.renameAgentGroups('one', named), { groupingAvailable: true, updatedGroups: 0 });
  assert.equal(groups.get(first.groupId).title, named);
  assert.equal(groups.get(secondWindow.groupId).title, named);
  assert.equal(groups.get(detached.groupId).title, 'User title');
  assert.equal(groups.get(peer.groupId).title, 'AINSEP · Research · 2');
  assert.deepEqual(records().find(({ id }) => id === first.groupId), {
    id: first.groupId, title: named, windowId: first.windowId, members: [first.id], color: 'yellow', urls: [first.url],
  });
  state.onGroupUpdate = (id) => { if (id === first.groupId) throw new Error('Browser refused the update'); };
  assert.deepEqual(await actions.renameAgentGroups('one', title), { groupingAvailable: true, updatedGroups: 1 });
  await actions.ungroupTab(detached.id);
  assert.equal(groups.get(detached.groupId).title, 'User title');
});

test('a failed group style is rolled back and storage rejection leaves live groups usable', async () => {
  const { actions, add, state } = fixture();
  const tab = add(1, 0);
  state.onGroupUpdate = () => { throw new Error('Browser refused the update'); };
  assert.equal(await actions.groupTab(tab, 'one'), false);
  assert.equal(tab.groupId, -1);
  state.onGroupUpdate = undefined;
  state.failStorage = true;
  assert.equal(await actions.groupTab(tab, 'one'), true);
  await actions.ungroupTab(tab.id);
  assert.equal(tab.groupId, -1);
});

test('grouping remains usable without session storage and tolerates a refused rollback', async () => {
  const { actions, add, state } = fixture({ withStorage: false });
  const first = add(1, 0);
  const second = add(2, 1);
  await actions.clearOrphanedTabGroups();
  assert.equal(await actions.groupTab(first, 'one'), true);
  assert.equal(await actions.renameAgentGroups('one', 'Report').then(({ updatedGroups }) => updatedGroups), 1);
  await actions.ungroupTab(first.id);
  state.onGroupUpdate = () => { throw new Error('Style refused'); };
  state.failUngroup = true;
  assert.equal(await actions.groupTab(second, 'two'), false);
});

test('after a restart, groups with new ids go by their exact recorded title and color', async () => {
  const { actions, calls, groups, add, state, record, records } = fixture();
  const title = 'AINSEP · Research · 1';
  const [restored, recolored, renamed, closed, later] = [900, 901, 902, 903, 904].map((id, index) => {
    groups.set(id, { title, color: id === 901 ? 'blue' : 'yellow' });
    return add(index + 1, index, { groupId: id });
  });
  groups.set(905, { title, color: 'yellow' });
  for (const id of [1, 2, 3, 4, 5]) {
    record({ groupId: 50, windowId: 9 }, title, { color: 'yellow', urls: [`https://example.com/${id}`] });
  }
  state.onTabQuery = ({ groupId }) => {
    if (groupId === renamed.groupId) groups.set(groupId, { title: 'Notes', color: 'yellow' });
    if (groupId === closed.groupId) groups.delete(groupId);
  };
  await actions.clearOrphanedTabGroups();
  assert.deepEqual(calls, [['ungroup', [restored.id]], ['ungroup', [later.id]]]);
  assert.equal(recolored.groupId, 901);
  assert.equal(renamed.groupId, 902);
  assert.deepEqual(records(), []);
  // The same browser session never goes by looks again.
  groups.set(906, { title, color: 'yellow' });
  const users = add(20, 9, { groupId: 906 });
  record({ groupId: 51, windowId: 9 }, title, { color: 'yellow', urls: [users.url] });
  await actions.clearOrphanedTabGroups();
  assert.equal(users.groupId, 906);
});

test('after a restart, a group holding a tab the user added to it is left alone', async () => {
  const { actions, calls, groups, add, record } = fixture();
  const title = 'AINSEP · Research · 1';
  groups.set(900, { title, color: 'yellow' });
  const ours = add(1, 0, { groupId: 900 });
  // The same address a second time is one tab more than the record holds.
  add(2, 1, { groupId: 900, url: ours.url });
  record({ groupId: 50, windowId: 9 }, title, { color: 'yellow', urls: [ours.url] });
  await actions.clearOrphanedTabGroups();
  assert.deepEqual(calls, []);
});

test('after a restart, the user’s own group with the same title and color is left alone', async () => {
  const { actions, calls, groups, add, record } = fixture();
  const title = 'AINSEP · Research · 1';
  groups.set(900, { title, color: 'yellow' });
  add(1, 0, { groupId: 900 });
  record({ groupId: 50, windowId: 9 }, title, { color: 'yellow', urls: ['https://fixture.test/agent'] });
  await actions.clearOrphanedTabGroups();
  assert.deepEqual(calls, []);
});

test('records follow a member’s navigation and never keep a private address', async () => {
  const { actions, add, records, tabs } = fixture();
  const tab = add(1, 0);
  const hidden = add(2, 0, { windowId: 3, incognito: true });
  const loading = add(3, 1, { url: undefined });
  await actions.groupTab(tab, 'one');
  await actions.groupTab(hidden, 'two');
  await actions.groupTab(loading, 'one');
  tab.url = 'https://fixture.test/next';
  await actions.followTabAddress(99);
  await actions.followTabAddress(tab.id);
  assert.deepEqual(records().map(({ urls }) => urls), [['https://fixture.test/next', null], [null]]);
  // A member that closed is dropped even though a private open tab also has no recorded address.
  tabs.delete(hidden.id);
  await actions.followTabAddress(hidden.id);
  assert.deepEqual(records().map(({ urls }) => urls)[1], []);
});

test('after a restart, a still loading tab counts by its pending address, and a record without one by nothing', async () => {
  const { actions, groups, add, record, records } = fixture();
  groups.set(900, { title: 'Loading', color: 'yellow' });
  groups.set(901, { title: 'Older', color: 'yellow' });
  const loading = add(1, 0, { groupId: 900, url: '', pendingUrl: 'https://fixture.test/slow' });
  const older = add(2, 1, { groupId: 901 });
  record({ groupId: 50, windowId: 9 }, 'Loading', { color: 'yellow', urls: [loading.pendingUrl] });
  record({ groupId: 51, windowId: 9 }, 'Older', { color: 'yellow' });
  delete records()[1].urls;
  await actions.clearOrphanedTabGroups();
  assert.equal(loading.groupId, -1);
  assert.equal(older.groupId, 901);
});

test('without session storage only recorded ids are cleared', async () => {
  const { actions, groups, add, record } = fixture({ withSession: false });
  const title = 'AINSEP';
  groups.set(800, { title, color: 'yellow' });
  groups.set(801, { title, color: 'yellow' });
  const recorded = add(1, 0, { groupId: 800 });
  const lookalike = add(2, 1, { groupId: 801 });
  record(recorded, title, { color: 'yellow' });
  await actions.clearOrphanedTabGroups();
  assert.equal(recorded.groupId, -1);
  assert.equal(lookalike.groupId, 801);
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
