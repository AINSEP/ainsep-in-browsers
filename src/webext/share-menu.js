import { createSidebarSettings } from '../core/sidebar-settings.js';
import { loadSidebarTranslator, matchSidebarLanguage } from '../core/sidebar-language.js';

const shareId = 'ainsep-send-to-agent';
const pictureId = 'ainsep-send-page-picture';
const picturePrefix = `${pictureId}:`;
// 'all' would add the toolbar icon, where a click could send the element of an earlier, dismissed right-click.
const pageContexts = ['page', 'frame', 'selection', 'link', 'editable', 'image', 'video', 'audio'];

function menuTitle(title) {
  // Native menus interpret & as a mnemonic and %s as an instruction to insert selected text.
  return title.replaceAll('&', '&&').replaceAll('%s', '%\u200bs');
}

async function rebuild(api, { agents, settings }) {
  const { language } = await settings.read();
  const locale = language === 'browser' ? api.i18n?.getUILanguage() : language;
  const [title, pictureTitle] = await loadSidebarTranslator(matchSidebarLanguage(locale)).then(
    ({ text }) => [text('pageSendMenu'), text('pagePictureMenu')],
    () => ['Send to agent', 'Send page picture to agent'],
  );
  const menus = api.contextMenus;
  await menus.removeAll();
  const create = (entry) => menus.create({ contexts: pageContexts, ...entry }, () => void api.runtime.lastError);
  create({ id: shareId, title: menuTitle(title) });
  create({ id: pictureId, title: menuTitle(pictureTitle) });
  if (agents.length < 2) return;
  for (const { label, id } of agents) {
    const title = menuTitle(label);
    create({ id, parentId: shareId, title });
    create({ id: `${picturePrefix}${id}`, parentId: pictureId, title });
  }
}

function menuTarget(menuItemId, agents) {
  if (typeof menuItemId !== 'string') return undefined;
  const picture = menuItemId === pictureId || menuItemId.startsWith(picturePrefix);
  const id = picture ? menuItemId.slice(picturePrefix.length) : menuItemId;
  const [only, another] = agents;
  if (menuItemId === shareId || menuItemId === pictureId) return { owner: another ? undefined : only?.id, picture };
  return agents.some((agent) => agent.id === id) ? { owner: id, picture } : undefined;
}

function handleMenuClick({ menuItemId, frameId, frameUrl, pageUrl, selectionText }, tab, { agents, receive }) {
  const target = menuTarget(menuItemId, agents);
  if (!tab || !target) return;
  const { owner, picture } = target;
  if (picture) {
    receive({ owner, tab, mode: 'picture' });
    return;
  }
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
