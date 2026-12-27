import { createAgentGroups } from './tab-groups.js';

export function createTabActions(api) {
  async function openTab(url, tab) {
    return api.tabs.create({ url, active: false, windowId: tab.windowId, openerTabId: tab.id });
  }

  const activateTab = (tabId) => api.tabs.update(tabId, { active: true });

  async function focusTab(tabId) {
    const tab = await activateTab(tabId);
    if (tab?.windowId !== undefined) await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return tab;
  }

  async function openBackgroundTab(url, windowId) {
    try {
      return await api.tabs.create({ url, active: false, windowId });
    } catch {
      // The window can be a popup or have closed. The browser can also keep running with no window that holds tabs.
      const windows = await api.windows.getAll();
      if (windows.some(({ type }) => type === 'normal')) return api.tabs.create({ url, active: false });
      const { tabs } = await api.windows.create({ url });
      return tabs[0];
    }
  }

  // Closing a window's last tab closes the window, and can quit the browser and drop the agent's connection.
  async function closeTab(tabId) {
    const { windowId } = await api.tabs.get(tabId);
    const tabs = await api.tabs.query({ windowId });
    const others = tabs.some(({ id, hidden }) => id !== tabId && !hidden);
    if (!others && (await api.windows.get(windowId)).type === 'normal') await api.tabs.create({ windowId });
    await api.tabs.remove(tabId);
  }

  return { openTab, openBackgroundTab, activateTab, focusTab, closeTab, ...createAgentGroups(api) };
}
