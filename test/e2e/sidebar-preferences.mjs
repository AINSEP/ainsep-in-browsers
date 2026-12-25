import assert from 'node:assert/strict';
import { pseudoCatalogue } from '../fixtures/pseudo-language.mjs';

// Use a same-origin, 280 px document so the normal extension session stays intact.
async function narrowSidebar({ messages, expected }) {
  const markup = document.documentElement.cloneNode(true);
  markup.querySelector('script').remove();
  const frame = document.createElement('iframe');
  frame.width = '280';
  frame.height = '850';
  frame.style.border = 'none';
  document.body.append(frame);
  const runtime = (globalThis.browser ?? globalThis.chrome).runtime;
  const { bindPanelPreferences } = await import(runtime.getURL('core/panel/panel-preferences.js'));
  const { resetPanelLanguage } = await import(runtime.getURL('core/panel/panel-copy.js'));
  const { sidebarLanguages } = await import(runtime.getURL('core/sidebar-language.js'));
  try {
    const sheet = markup.querySelector('link[rel="stylesheet"]');
    const loaded = new Promise((resolve, reject) => {
      sheet.addEventListener('load', resolve, { once: true });
      sheet.addEventListener('error', reject, { once: true });
    });
    sheet.href = new URL(sheet.getAttribute('href'), location.href).href;
    const { contentDocument: doc, contentWindow: win } = frame;
    doc.replaceChild(markup, doc.documentElement);
    await loaded;
    for (const svg of doc.querySelectorAll('use'))
      svg.setAttribute('href', new URL(svg.getAttribute('href'), location.href));
    return await switchAndMeasure(
      { doc, win, messages, expected },
      {
        bindPanelPreferences,
        resetPanelLanguage,
        sidebarLanguages,
      },
    );
  } finally {
    resetPanelLanguage(document);
    frame.remove();
  }
}

async function switchAndMeasure({ doc, win, messages, expected }, dependencies) {
  const { bindPanelPreferences, resetPanelLanguage, sidebarLanguages } = dependencies;
  resetPanelLanguage(doc);
  doc.getElementById('pane-agents').hidden = true;
  doc.getElementById('pane-settings').hidden = false;
  const preferences = {};
  let rendered;
  const ready = () =>
    new Promise((resolve) => {
      rendered = resolve;
    });
  const first = ready();
  bindPanelPreferences(
    win,
    {
      get: async () => preferences,
      set: async (patch) => Object.assign(preferences, patch),
    },
    {
      languages: [...sidebarLanguages, { tag: 'en-XA', dir: 'ltr', name: 'Pseudo' }],
      requestCatalogue: async () => Response.json(messages),
      changed: () => rendered(),
      failed: (error) => {
        throw new Error(error);
      },
    },
  );
  await first;
  const language = doc.getElementById('sidebar-language');
  const heading = doc.getElementById('settings-heading');
  const before = heading.textContent;
  const switched = ready();
  language.value = 'en-XA';
  language.dispatchEvent(new win.Event('change'));
  await switched;
  const after = heading.textContent;
  const overflowing = [...doc.querySelectorAll('main *, header *')]
    .filter((node) => !node.closest('.sr-only') && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
    .map((node) => node.id || node.localName);
  return {
    before,
    after,
    expected,
    overflowing,
    width: doc.documentElement.clientWidth,
    tag: doc.documentElement.lang,
  };
}

export async function verifyNarrowSidebar(panel, english) {
  const pseudo = pseudoCatalogue(english);
  const input = JSON.stringify({ messages: pseudo, expected: pseudo.settings });
  // Pass both self-contained helpers to the browser through the existing smoke-test connection.
  const result = await panel(`(() => {
    const switchAndMeasure = (${switchAndMeasure});
    return (${narrowSidebar})(${input});
  })()`);
  assert.equal(result.before, english.settings);
  assert.equal(result.after, result.expected);
  assert.equal(result.tag, 'en-XA');
  assert.equal(result.width, 280);
  assert.deepEqual(result.overflowing, []);
}

function exerciseSidebarFocus() {
  const $ = (id) => document.getElementById(id);
  const pressEscape = () => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  $('more').click();
  $('workflows-tab').focus();
  pressEscape();
  const dismissedMenu = $('panel-menu').hidden && document.activeElement === $('more');

  $('settings-nav-tab').click();
  $('settings-workflows').click();
  $('new-shortcut').click();
  const openedEditor = !$('shortcut-editor').hidden && document.activeElement === $('shortcut-name');
  $('cancel-shortcut').click();
  const dismissedEditor = $('shortcut-editor').hidden && document.activeElement === $('new-shortcut');
  $('workflows-back').click();
  const returned = !$('pane-settings').hidden && document.activeElement === $('settings-workflows');

  $('keys-tab').click();
  // A tab click leaves focus on the tab, so only the pane and the selection change.
  const openedKeys = !$('pane-keys').hidden && $('keys-tab').getAttribute('aria-selected') === 'true';
  $('settings-nav-tab').click();
  return JSON.stringify({ dismissedMenu, openedEditor, dismissedEditor, returned, openedKeys });
}

function measureSidebarPalette(theme) {
  const root = document.documentElement;
  const previous = root.dataset.appearance;
  root.dataset.appearance = theme;
  function luminance(value) {
    // Computed CSS colors use integer RGB channels. Ignore the separators.
    const channels = value.match(/\d+/gu).map(Number);
    return channels.reduce((sum, channel, index) => {
      const srgb = channel / 255;
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
  }
  function contrast(foreground, background) {
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  }
  try {
    const style = getComputedStyle(root);
    const sample = document.createElement('span');
    document.body.append(sample);
    const color = (token) => {
      sample.style.color = style.getPropertyValue(`--ainsep-${token}`);
      return getComputedStyle(sample).color;
    };
    const pairs = [
      ['text', 'bg'],
      ['muted', 'surface'],
      ['primary-ink', 'primary'],
      ['accent-green', 'connected-bg'],
      ['danger', 'danger-bg'],
      ['text', 'accent-bg'],
    ];
    const ratios = pairs.map(([foreground, background]) => contrast(color(foreground), color(background)));
    sample.remove();
    return JSON.stringify(ratios);
  } finally {
    root.dataset.appearance = previous;
  }
}

export async function verifySidebarAccessibility(panel) {
  const outcomes = JSON.parse(await panel(`(${exerciseSidebarFocus})()`));
  for (const [name, passed] of Object.entries(outcomes)) assert.equal(passed, true, name);
  for (const theme of ['light', 'dark']) {
    const ratios = JSON.parse(await panel(`(${measureSidebarPalette})(${JSON.stringify(theme)})`));
    assert.ok(
      ratios.every((ratio) => ratio >= 4.5),
      `Text contrast in ${theme}: ${ratios}`,
    );
  }
}
