const panes = ['chat', 'agents', 'activity', 'credentials', 'settings'];

function bindPopup($, document, id) {
  const trigger = $(id);
  const popup = $(trigger.getAttribute('aria-controls'));
  function toggle(open) {
    popup.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
  }
  trigger.addEventListener('click', () => toggle(popup.hidden));
  document.addEventListener('click', ({ target }) => {
    if (!trigger.contains(target) && !popup.contains(target)) toggle(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || popup.hidden) return;
    toggle(false);
    trigger.focus();
    event.preventDefault();
  });
  return () => toggle(false);
}

function bindMainTabs($, show) {
  const tabs = ['chat', 'agents'].map((view) => ({ view, button: $(`${view}-tab`) }));
  const tabKeys = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);
  for (const { button, view } of tabs) {
    button.addEventListener('click', () => show(view, false));
    button.addEventListener('keydown', (event) => {
      if (!tabKeys.has(event.key)) return;
      event.preventDefault();
      const target =
        event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs.find((tab) => tab.view !== view);
      show(target.view, false);
      target.button.focus();
    });
  }
  return (view) => {
    for (const { button, view: name } of tabs) {
      button.setAttribute('aria-selected', String(name === view));
      button.tabIndex = name === view || (name === 'chat' && !tabs.some((tab) => tab.view === view)) ? 0 : -1;
    }
  };
}

export function bindPanelNavigation($, document, clearChat) {
  const close = ['more', 'add-tab', 'model-picker'].map((id) => bindPopup($, document, id));
  function show(view, focus = true) {
    for (const dismiss of close) dismiss();
    for (const pane of panes) $(`pane-${pane}`).hidden = pane !== view;
    syncMainTabs(view);
    $('activity-tab').setAttribute('aria-pressed', String(view === 'activity'));
    if (focus) $(view === 'chat' ? 'prompt' : `${view}-heading`).focus();
  }
  const syncMainTabs = bindMainTabs($, show);
  $('companion-status').addEventListener('click', () => {
    show('settings', false);
    $('agent-settings').open = true;
    $('companion-heading').focus();
  });
  $('back-chat').addEventListener('click', () => show('chat'));
  $('activity-tab').addEventListener('click', () => {
    show($('pane-activity').hidden ? 'activity' : 'chat');
  });
  $('clear').addEventListener('click', () => {
    show('chat');
    clearChat();
  });
  $('settings-tab').addEventListener('click', () => show('settings'));
  $('credentials-tab').addEventListener('click', () => show('credentials'));
  $('manage-model').addEventListener('click', () => show('credentials'));
  $('workflows-tab').addEventListener('click', () => {
    show('settings', false);
    $('workflow-settings').open = true;
    $('workflows-heading').focus();
  });
  for (const id of ['chat-share', 'chat-share-requests']) $(id).addEventListener('click', close[1]);
  $('model-menu').addEventListener('click', close[2]);
  return show;
}
