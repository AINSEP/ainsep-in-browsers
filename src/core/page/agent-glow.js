export const agentGlowCss = `
/* Reset the host against page styles and use the maximum stacking level above page UI. */
:host {
  all: initial !important; display: block !important; position: fixed !important;
  inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important;
}
:host::before, :host::after { content: none !important; }
div { display: grid; height: 100%; justify-items: center; align-items: start; pointer-events: none; }
div::before {
  content: ''; position: absolute; inset: 0;
  /* A thin yellow edge is visible on pale pages, with a soft inner fade on darker pages. */
  box-shadow: inset 0 0 0 2px #fde68a, inset 0 0 24px 6px rgba(253, 230, 138, .55);
}
span {
  position: relative; display: flex; align-items: center; direction: ltr;
  /* Round the lower corners where the pill hangs from the edge; compact spacing leaves the page visible. */
  border-radius: 0 0 12px 12px; padding: 6px 12px; gap: 6px;
  /* A dark surface keeps the pill consistent with the sidebar. Yellow text ties it to the glow. */
  background: #242424; color: #fde68a; font: 600 13px/1.3 system-ui, sans-serif;
}
/* Generated text stays out of DOM text readers. The inert host also excludes it from find and accessibility. */
span::after { content: 'AINSEP is working here'; }
/* A white mark at the line height keeps the brand visible without enlarging the pill. */
svg { width: 14px; height: 16px; fill: white; }
.hidden { display: none; }
@media print { div { display: none; } }
@media (prefers-reduced-motion: no-preference) {
  /* A slow, shallow pulse signals activity without flashing the pill or shifting the page. */
  .active::before { animation: pulse 2s ease-in-out infinite alternate; }
}
@keyframes pulse { from { opacity: .65; } to { opacity: 1; } }
`;

// The extension serializes this function into the top document's isolated world.
export function renderAgentGlow({ state, css }) {
  function remove() {
    const glow = globalThis.__ainsepAgentGlow;
    if (!glow) return;
    glow.host.remove();
    window.removeEventListener('pagehide', glow.remove);
    delete globalThis.__ainsepAgentGlow;
  }

  function brandMark() {
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNamespace, 'svg');
    const mark = document.createElementNS(svgNamespace, 'path');
    // Trace the white pixels of the A in core/icons/128.png and crop the surrounding black tile.
    svg.setAttribute('viewBox', '0 0 43 53');
    mark.setAttribute('d', 'M0 53 20 0h2l6 16L1 53ZM3 52 13 39h15L3 53ZM21 28l8-10 14 35-22-23Z');
    svg.append(mark);
    return svg;
  }

  function mount() {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    const shadow = host.attachShadow({ mode: 'closed' });
    const overlay = document.createElement('div');
    const pill = document.createElement('span');
    pill.append(brandMark());
    overlay.append(pill);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    shadow.adoptedStyleSheets = [sheet];
    shadow.append(overlay);
    // A cached document may be restored after its tab was released. Clear its copy before it freezes.
    window.addEventListener('pagehide', remove);
    return { host, overlay, remove };
  }

  if (state === 'off' || state === 'idle') return remove();
  const glow = (globalThis.__ainsepAgentGlow ??= mount());
  glow.overlay.className = state;
  if (!glow.host.isConnected) document.documentElement.append(glow.host);
}
