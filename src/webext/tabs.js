export function createTabActions(api) {
  const groups = new Map();

  async function openTab(url, tab) {
    return api.tabs.create({ url, active: false, windowId: tab.windowId, openerTabId: tab.id });
  }

  async function focusTab(tabId) {
    const tab = await api.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return tab;
  }

  function forgetOwner(owner) {
    groups.delete(owner);
  }

  async function groupTab(tab, owner, label) {
    // Firefox builds without tab groups still support sharing and opening tabs.
    if (!api.tabs.group || !api.tabGroups) return false;
    let byWindow = groups.get(owner);
    if (!byWindow) {
      byWindow = new Map();
      groups.set(owner, byWindow);
    }
    // Queue concurrent opens in the same window so they can't create duplicate groups.
    const previous = byWindow.get(tab.windowId);
    const next = Promise.resolve(previous).then((existing) => assignGroup(tab, label, existing));
    byWindow.set(tab.windowId, next);
    return (await next) !== undefined;
  }

  async function assignGroup(tab, label, existing) {
    if (existing !== undefined) {
      try {
        const group = await api.tabGroups.get(existing);
        if (group.windowId === tab.windowId) {
          await api.tabs.group({ tabIds: [tab.id], groupId: existing });
          return existing;
        }
      } catch {
        // The stored group may have closed. Try creating a new one below.
      }
    }
    try {
      const groupId = await api.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      // Cap the tab-strip title so long session labels fit. Yellow matches the page indicator.
      await api.tabGroups.update(groupId, { title: `AINSEP · ${label}`.slice(0, 54), color: 'yellow' });
      return groupId;
    } catch {
      return undefined;
    }
  }

  return { openTab, focusTab, groupTab, forgetOwner };
}
