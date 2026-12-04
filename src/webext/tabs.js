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
    let byWindow = groups.get(owner);
    if (!byWindow) {
      byWindow = new Map();
      groups.set(owner, byWindow);
    }
    const existing = byWindow.get(tab.windowId);
    if (existing !== undefined) {
      try {
        const group = await api.tabGroups.get(existing);
        if (group.windowId === tab.windowId) {
          await api.tabs.group({ tabIds: [tab.id], groupId: existing });
          return true;
        }
      } catch {
        // The stored group may have closed. Try creating a new one below.
      }
    }
    try {
      const groupId = await api.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
      await api.tabGroups.update(groupId, { title: `Ainsep · ${label}`.slice(0, 54), color: 'cyan' });
      if (groups.get(owner) === byWindow) byWindow.set(tab.windowId, groupId);
      return true;
    } catch {
      return false;
    }
  }

  return { openTab, focusTab, groupTab, forgetOwner };
}
