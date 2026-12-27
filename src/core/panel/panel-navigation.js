const mainTabs = ['agents', 'chat'];
const tabViews = [...mainTabs, 'keys', 'activity', 'settings'];
const panes = [...tabViews, 'workflows'];
const defaultTab = mainTabs[0];
const sidebarTabKey = 'ainsepSidebarTab';

function bindPopup($, document, id) {
  const trigger = $(id);
  const popup = $(trigger.getAttribute('aria-controls'));
  function toggle(open) {
    popup.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  const inside = (target) => trigger.contains(target) || popup.contains(target);
  const leave = ({ relatedTarget }) => {
    if (!inside(relatedTarget)) toggle(false);
  };
  trigger.addEventListener('focusout', leave);
  popup.addEventListener('focusout', leave);
  trigger.addEventListener('click', () => toggle(popup.hidden));
  document.addEventListener('click', ({ target }) => {
    if (!inside(target)) toggle(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || popup.hidden) return;
    toggle(false);
    trigger.focus();
    event.preventDefault();
  });
  return (restoreFocus = false) => {
    toggle(false);
    if (restoreFocus) trigger.focus();
  };
}

function tabTarget(tabs, index, { key, rtl }) {
  if (key === 'Home') return tabs[0];
  if (key === 'End') return tabs.at(-1);
  const forward = (key === 'ArrowRight') !== rtl;
  // Wrap around both ends while keeping the roving tab order in document order.
  return tabs[(index + (forward ? 1 : tabs.length - 1)) % tabs.length];
}

function bindMainTabs($, select) {
  const tabs = tabViews.map((view) => ({ view, button: $(view === 'settings' ? 'settings-nav-tab' : `${view}-tab`) }));
  const tabKeys = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);
  for (const [index, { button, view }] of tabs.entries()) {
    button.addEventListener('click', () => select(view, view === 'activity'));
    button.addEventListener('keydown', (event) => {
      if (!tabKeys.has(event.key)) return;
      event.preventDefault();
      const target = tabTarget(tabs, index, { key: event.key, rtl: button.ownerDocument.dir === 'rtl' });
      select(target.view);
      target.button.focus();
    });
  }
  return (view) => {
    for (const { button, view: name } of tabs) {
      button.setAttribute('aria-selected', String(name === view));
      button.tabIndex = name === view ? 0 : -1;
    }
  };
}

function bindDestinations($, show, back) {
  $('companion-status').addEventListener('click', () => {
    show('settings', false);
    $('companion-heading').focus();
  });
  $('back-main').addEventListener('click', back);
  $('view-activity').addEventListener('click', () => show('activity'));
  $('check-alerts-hint').addEventListener('click', () => show('settings'));
  $('settings-tab').addEventListener('click', () => show('settings'));
  $('workflows-tab').addEventListener('click', () => show('workflows'));
  const link = $('settings-workflows');
  link.addEventListener('click', () => show('workflows'));
  $('workflows-back').addEventListener('click', () => {
    show('settings', false);
    link.focus();
  });
}

function bindChatDestinations($, document, { show, clearChat }) {
  const closeShare = bindPopup($, document, 'add-tab');
  const closeModel = bindPopup($, document, 'model-picker');
  for (const id of ['chat-share', 'chat-share-requests']) $(id).addEventListener('click', () => closeShare(true));
  $('model-menu').addEventListener('click', ({ target }) => {
    // The picker has already moved focus to the prompt, so closing must not pull it back to the trigger.
    if (/** @type {Element} */ (target).closest('#model-keys, #choose-agent')) closeModel();
  });
  $('manage-model').addEventListener('click', () => show('keys'));
  $('clear').addEventListener('click', () => {
    show('chat');
    clearChat();
  });
  return [closeShare, closeModel];
}

function paneFocus(view, chatEnabled) {
  if (view === 'chat') return chatEnabled() ? 'prompt' : 'chat-tab';
  return `${view}-heading`;
}

function paneElementId(pane) {
  return pane === 'workflows' ? 'workflow-settings' : `pane-${pane}`;
}

function updatePanes($, view) {
  for (const pane of panes) $(paneElementId(pane)).hidden = pane !== view;
}

function dismissAll(closers) {
  for (const dismiss of closers) dismiss();
}

async function storeTab(storage, view) {
  try {
    await storage.set({ [sidebarTabKey]: view });
  } catch {
    // Navigation still works when storage is unavailable.
  }
}

async function restoreTab(storage, apply) {
  try {
    const { [sidebarTabKey]: view } = await storage.get(sidebarTabKey);
    if (mainTabs.includes(view)) apply(view);
  } catch {
    // The static Agents pane is already open if the preference cannot be read.
  }
}

function watchTab(storage, apply) {
  storage.watch?.((changed) => {
    if (Object.hasOwn(changed, sidebarTabKey)) void restoreTab(storage, apply);
  });
}

function syncStoredTab(storage, state, show) {
  void restoreTab(storage, (view) => {
    // A slow storage read must not overwrite a selection made while opening the sidebar.
    if (state.navigated) return;
    state.selected = view;
    show(view, false);
  });
  watchTab(storage, (view) => {
    if (view === state.selected) return;
    state.selected = view;
    if (mainTabs.includes(state.current)) show(view, 'restore');
  });
}

function focusAfterChange($, document, previous) {
  return $(paneElementId(previous)).contains(document.activeElement) || $(`${previous}-tab`) === document.activeElement;
}

export function bindPanelNavigation($, document, { storage, chatEnabled, clearChat }) {
  const state = { selected: defaultTab, current: defaultTab, navigated: false };
  const close = [bindPopup($, document, 'more')];
  /** @param {string} view @param {boolean | 'restore'} [focus] */
  function show(view, focus = true) {
    const moveFocus = focus === 'restore' ? focusAfterChange($, document, state.current) : focus;
    state.navigated = true;
    state.current = view;
    dismissAll(close);
    updatePanes($, view);
    syncMainTabs(tabViews.includes(view) ? view : 'settings');
    if (moveFocus) $(paneFocus(view, chatEnabled)).focus();
  }
  const syncMainTabs = bindMainTabs($, (view, focus = false) => {
    if (mainTabs.includes(view)) {
      state.selected = view;
      void storeTab(storage, view);
    }
    show(view, focus);
  });
  bindDestinations($, show, () => show(state.selected));
  close.push(...bindChatDestinations($, document, { show, clearChat }));
  syncStoredTab(storage, state, show);
  return show;
}
