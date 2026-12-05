import { createAgentGroups } from './tab-groups.js';

export function createTabActions(api) {

  async function openTab(url, tab) {
    return api.tabs.create({ url, active: false, windowId: tab.windowId, openerTabId: tab.id });
  }

  async function focusTab(tabId) {
    const tab = await api.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return tab;
  }

  return { openTab, focusTab, ...createAgentGroups(api) };
}
