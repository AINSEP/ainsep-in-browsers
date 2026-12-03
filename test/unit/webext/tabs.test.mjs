import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabActions } from '../../../src/webext/tabs.js';

function fixture() {
  const calls = [];
  const groups = new Map();
  const state = { next: 41, failGroup: false, windowId: 2 };
  const actions = createTabActions({
    tabs: {
      async create(args) { calls.push(['createTab', args]); return { id: 7 }; },
      async update(tabId, change) { calls.push(['updateTab', tabId, change]); return { id: tabId, windowId: state.windowId }; },
      async group(args) {
        calls.push(['group', args]);
        if (state.failGroup) throw new Error('Unable to group fixture tab');
        if (args.groupId !== undefined) return args.groupId;
        const group = state.next++;
        groups.set(group, { windowId: args.createProperties.windowId });
        return group;
      },
    },
    windows: { async update(...args) { calls.push(['updateWindow', ...args]); throw new Error('Window was closed'); } },
    tabGroups: {
      async get(id) {
        const group = groups.get(id);
        if (!group) throw new Error('Group was removed');
        return group;
      },
      async update(groupId, change) {
        calls.push(['updateGroup', groupId, change]);
        await state.onGroupUpdate?.(groupId);
      },
    },
  });
  return { actions, calls, groups, state };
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

test('tab groups reuse a valid alias within one window and owner only', async () => {
  const { actions, calls, groups, state } = fixture();
  const group = (id, windowId, owner, label = 'Fixture') => actions.groupTab({ id, windowId }, owner, label);
  assert.equal(await group(1, 2, 'owner-1', 'x'.repeat(200)), true);
  assert.equal(calls[1][2].title.length, 54);
  assert.deepEqual(calls[0], ['group', { tabIds: [1], createProperties: { windowId: 2 } }]);
  assert.equal(await group(2, 2, 'owner-1'), true);
  assert.deepEqual(calls.at(-1), ['group', { tabIds: [2], groupId: 41 }]);
  assert.equal(await group(3, 3, 'owner-1'), true);
  assert.deepEqual(calls.at(-2), ['group', { tabIds: [3], createProperties: { windowId: 3 } }]);
  assert.equal(await group(4, 2, 'owner-2'), true);
  assert.deepEqual(calls.at(-2), ['group', { tabIds: [4], createProperties: { windowId: 2 } }]);
  groups.set(41, { windowId: 8 });
  assert.equal(await group(5, 2, 'owner-1'), true);
  assert.deepEqual(calls.at(-2), ['group', { tabIds: [5], createProperties: { windowId: 2 } }]);
  groups.delete(44);
  assert.equal(await group(6, 2, 'owner-1'), true);
  assert.deepEqual(calls.at(-2), ['group', { tabIds: [6], createProperties: { windowId: 2 } }]);
  actions.forgetOwner('owner-1');
  state.failGroup = true;
  assert.equal(await group(7, 2, 'owner-1'), false);
});


test('an in-flight group update does not revive an owner that disconnected', async () => {
  const { actions, calls, state } = fixture();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  state.onGroupUpdate = async (groupId) => {
    if (groupId === 41) {
      started.resolve();
      await pending.promise;
    }
  };
  const oldGroup = actions.groupTab({ id: 1, windowId: 2 }, 'agent:fixture', 'Old session');
  await started.promise;
  actions.forgetOwner('agent:fixture');
  assert.equal(await actions.groupTab({ id: 2, windowId: 2 }, 'agent:fixture', 'New session'), true);
  pending.resolve();
  assert.equal(await oldGroup, true);
  assert.equal(await actions.groupTab({ id: 3, windowId: 2 }, 'agent:fixture', 'New session'), true);
  assert.deepEqual(calls.filter(([operation]) => operation === 'group'), [
    ['group', { tabIds: [1], createProperties: { windowId: 2 } }],
    ['group', { tabIds: [2], createProperties: { windowId: 2 } }],
    ['group', { tabIds: [3], groupId: 42 }],
  ]);
});
