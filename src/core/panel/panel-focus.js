const itemSelector = '[data-focus-item]';
const controlSelector = '[data-focus-control]';
const waiting = new WeakMap();

function available(node) {
  return node?.isConnected && !node.matches(':disabled') && !node.closest('[hidden]');
}

export function cardFallback(card, fallback) {
  const edit = card?.querySelector('[data-focus-control="edit"]');
  return /** @type {HTMLElement} */ (available(edit) ? edit : fallback);
}

function describeFocus(list, active) {
  const card = active?.closest(itemSelector);
  if (!list.contains(card)) return;
  return {
    active,
    item: card.getAttribute('data-focus-item'),
    control: active.getAttribute('data-focus-control'),
  };
}

function waitForControl(list, anchor, focus) {
  const cancel = () => waiting.delete(list);
  waiting.set(list, { anchor, focus, cancel });
  // A later update must respect focus the user moved away from this fallback.
  anchor.addEventListener('blur', cancel, { once: true });
}

function restoreCardFocus(list, fallback, focus) {
  if (available(focus.active)) return /** @type {HTMLElement} */ (focus.active).focus();
  const cards = [...list.querySelectorAll(itemSelector)];
  const card = cards.find((candidate) => candidate.getAttribute('data-focus-item') === focus.item);
  const controls = [...(card?.querySelectorAll(controlSelector) ?? [])];
  const matching = controls.find((candidate) => candidate.getAttribute('data-focus-control') === focus.control);
  if (available(matching)) return /** @type {HTMLElement} */ (matching).focus();
  // A removed item always falls back to a harmless control.
  const anchor = cardFallback(card, fallback);
  anchor.focus();
  if (matching) waitForControl(list, anchor, focus);
}

// Remember actual form controls as well as the logical controls of rebuilt cards.
export function rememberCardFocus(list, fallback) {
  const { activeElement: active } = list.ownerDocument;
  const retained = waiting.get(list);
  const focus = retained?.anchor === active ? retained.focus : describeFocus(list, active);
  if (!focus) return () => {};
  return () => {
    if (retained) {
      retained.anchor.removeEventListener('blur', retained.cancel);
      waiting.delete(list);
    }
    restoreCardFocus(list, fallback, focus);
  };
}
