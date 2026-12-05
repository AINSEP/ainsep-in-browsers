const panes = ['chat', 'activity', 'credentials', 'settings'];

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

export function bindPanelNavigation($, document, clearChat) {
  const close = ['more', 'add-tab', 'model-picker'].map((id) => bindPopup($, document, id));
  function show(view, focus = true) {
    for (const dismiss of close) dismiss();
    for (const pane of panes) $(`pane-${pane}`).hidden = pane !== view;
    $('activity-tab').setAttribute('aria-pressed', String(view === 'activity'));
    if (focus) $(view === 'chat' ? 'prompt' : `${view}-heading`).focus();
  }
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
