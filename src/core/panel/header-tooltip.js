// Leave a little space even when a tooltip is anchored to the first or last icon.
const edgeInset = 8;

function tooltipAnchor(button, tooltipWidth) {
  const { left, width } = button.getBoundingClientRect();
  if (!button.closest('.header-bar')) return left + (width - tooltipWidth) / 2;
  const rtl = button.ownerDocument.dir === 'rtl';
  return button.classList.contains('brand') === rtl ? left + width - tooltipWidth : left;
}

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
    const { bottom } = active.getBoundingClientRect();
    const available = document.documentElement.clientWidth - tooltip.offsetWidth - edgeInset;
    const anchor = tooltipAnchor(active, tooltip.offsetWidth);
    tooltip.style.left = `${Math.max(edgeInset, Math.min(anchor, available))}px`;
    tooltip.style.top = `calc(${bottom}px + var(--ainsep-tooltip-gap))`;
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
