const itemSelector = '[data-focus-item]';
const controlSelector = '[data-focus-control]';

function available(node) {
  return node?.isConnected && !node.matches(':disabled') && !node.closest('[hidden]');
}

// Remember actual form controls as well as the logical controls of rebuilt cards.
export function rememberCardFocus(list, fallback) {
  const { activeElement: active } = list.ownerDocument;
  const card = active?.closest(itemSelector);
  if (!list.contains(card)) return () => {};
  const index = [...list.querySelectorAll(itemSelector)].indexOf(card);
  const item = card.getAttribute('data-focus-item');
  const control = active.getAttribute('data-focus-control');
  return () => {
    if (available(active)) return /** @type {HTMLElement} */ (active).focus();
    // Closing a removed draft can already have moved focus to its fallback.
    if (list.ownerDocument.activeElement === fallback) return;
    const cards = [...list.querySelectorAll(itemSelector)];
    const matching = cards.find((candidate) => candidate.getAttribute('data-focus-item') === item);
    const nearest = matching ?? cards[Math.min(index, cards.length - 1)];
    const choices = [...(nearest?.querySelectorAll(controlSelector) ?? [])].filter(available);
    const next = choices.find((candidate) => candidate.getAttribute('data-focus-control') === control) ?? choices[0];
    /** @type {HTMLElement} */ (next ?? fallback).focus();
  };
}
