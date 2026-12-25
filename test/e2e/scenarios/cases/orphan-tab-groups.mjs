import assert from 'node:assert/strict';

function createGroup(panel, title) {
  return panel.evaluate(`(async () => {
    const { id: tabId } = await chrome.tabs.create({ url: 'about:blank', active: false });
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: ${JSON.stringify(title)} });
    return { tabId, groupId };
  })()`);
}

function readGroup(panel, { tabId, groupId }) {
  return panel.evaluate(`(async () => {
    const tab = await chrome.tabs.get(${tabId});
    const groups = await chrome.tabGroups.query({});
    return { groupId: tab.groupId, title: groups.find(({ id }) => id === ${groupId})?.title ?? null };
  })()`);
}

function reopenPanel(openPanel, waitFor) {
  return waitFor(async () => {
    const panel = await openPanel();
    // Reload can close the old page before Chrome allows a new page to load the extension.
    const ready = await waitFor(
      () => panel.evaluate('typeof globalThis.chrome?.tabs?.get === "function"'),
      'the sidebar API',
      1_000,
    ).catch(() => false);
    if (ready) return panel;
    await panel.close().catch(() => {});
    return false;
  }, 'the reloaded sidebar');
}

export const orphanTabGroups = {
  id: 'orphan-tab-groups',
  title: 'Keep user tab groups with AINSEP-like titles when the packaged extension reloads',
  browsers: ['chrome'],
  dpr: [1],
  reloadExtension: true,
  async run({ panel, openPanel, waitFor, note }) {
    const legacyTitle = 'AINSEP · AINSEP agent scenarios · 1';
    const userTitle = 'AINSEP notes';
    const stale = await createGroup(panel, legacyTitle);
    const user = await createGroup(panel, userTitle);
    assert.deepEqual(await readGroup(panel, stale), { groupId: stale.groupId, title: legacyTitle });
    // Let the debugger receive the evaluation result before reload closes the sidebar.
    await panel.evaluate('void setTimeout(() => chrome.runtime.reload(), 0)');
    await waitFor(async () => !(await panel.isOpen()), 'reload to remove the original sidebar');
    // Opening a new sidebar wakes the worker even if Chrome did not dispatch an install event.
    const after = await reopenPanel(openPanel, waitFor);
    assert.deepEqual(await readGroup(after, stale), { groupId: stale.groupId, title: legacyTitle });
    assert.deepEqual(await readGroup(after, user), { groupId: user.groupId, title: userTitle });
    note('Reload preserved a user group whose title matched an automatic title and an unrelated user group.');
  },
};
