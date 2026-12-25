// Leave a little space even when a tooltip is anchored to the first or last icon.
const edgeInset = 8;

export function bindHeaderTooltip(window) {
  const { document } = window;
  const tooltip = document.getElementById('header-tooltip');
  let active;

  function hide(button) {
    if (active !== button) return;
    active = undefined;
    tooltip.dataset.visible = 'false';
  }

  function refresh() {
    if (!active) return;
    if (active.hidden) return hide(active);
    tooltip.textContent = active.getAttribute('aria-label');
    const { left, width, bottom } = active.getBoundingClientRect();
    const available = document.documentElement.clientWidth - tooltip.offsetWidth - edgeInset;
    const center = left + (width - tooltip.offsetWidth) / 2;
    tooltip.style.left = `${Math.max(edgeInset, Math.min(center, available))}px`;
    tooltip.style.top = `calc(${bottom}px + var(--ainsep-space-1))`;
  }

  function show(button, keyboard) {
    active = button;
    refresh();
    tooltip.dataset.visible = 'true';
    tooltip.dataset.keyboard = String(keyboard);
  }

  for (const button of document.querySelectorAll('[data-tooltip]')) {
    button.addEventListener('pointerenter', () => show(button, false));
    button.addEventListener('pointerleave', () => hide(button));
    button.addEventListener('focus', () => {
      if (button.matches(':focus-visible')) show(button, true);
    });
    button.addEventListener('blur', () => hide(button));
    button.addEventListener('click', () => hide(button));
  }
  // A hovered icon need not own keyboard focus. Capture Escape before a popup moves focus.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && active) hide(active);
    },
    true,
  );
  window.addEventListener('resize', refresh);
  return refresh;
}
