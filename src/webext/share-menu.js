import { createSidebarSettings } from '../core/sidebar-settings.js';
import { loadSidebarTranslator, matchSidebarLanguage } from '../core/sidebar-language.js';

const shareId = 'ainsep-send-to-agent';

function menuTitle(title) {
  // Native menus interpret & as a mnemonic and %s as an instruction to insert selected text.
  return title.replaceAll('&', '&&').replaceAll('%s', '%\u200bs');
}

async function rebuild(api, { agents, settings }) {
  const { language } = await settings.read();
  const locale = language === 'browser' ? api.i18n?.getUILanguage() : language;
  const title = await loadSidebarTranslator(matchSidebarLanguage(locale)).then(
    ({ text }) => text('pageSendMenu'),
    () => 'Send to agent',
  );
  const menus = api.contextMenus;
  await menus.removeAll();
  const create = (entry) => menus.create({ contexts: ['all'], ...entry }, () => void api.runtime.lastError);
  create({ id: shareId, title: menuTitle(title) });
  if (agents.length < 2) return;
  for (const { label, id } of agents) create({ id, parentId: shareId, title: menuTitle(label) });
}

function handleMenuClick({ menuItemId, frameId, frameUrl, pageUrl, selectionText }, tab, { agents, receive }) {
  if (!tab || (menuItemId !== shareId && !agents.some(({ id }) => id === menuItemId))) return;
  const [only, another] = agents;
  const owner = menuItemId === shareId ? (another ? undefined : only?.id) : menuItemId;
  // The browser's selectionText is only a context marker. Read the masked selection from the actual page.
  const mode = selectionText === undefined ? 'context' : 'selection';
  receive({ owner, tab, mode, frameId: frameId ?? 0, href: frameUrl || pageUrl });
}

export function createShareMenu(api, local) {
  const settings = createSidebarSettings({ local });
  let agents = [];
  let displayed = [];
  let signature;
  let pending = Promise.resolve();
  function update(next, force = false) {
    if (!api.contextMenus) return pending;
    const value = JSON.stringify(next);
    if (!force && value === signature) return pending;
    agents = next;
    signature = value;
    pending = pending
      .then(async () => {
        await rebuild(api, { agents: next, settings });
        displayed = next;
      })
      .catch(() => {
        // Retry on the next state change if the browser was reloading its extension menus.
        if (signature === value) signature = undefined;
      });
    return pending;
  }
  return {
    update,
    attach(receive) {
      if (!api.contextMenus) return;
      api.contextMenus.onClicked.addListener((info, tab) => handleMenuClick(info, tab, { agents: displayed, receive }));
      settings.watch(() => {
        void update(agents, true);
      });
      void update(agents);
    },
  };
}
