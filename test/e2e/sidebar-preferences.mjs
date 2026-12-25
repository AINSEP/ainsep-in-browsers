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
  const { applyPanelLanguage } = await import(runtime.getURL('core/panel/panel-copy.js'));
  const { createSidebarTranslator, sidebarLanguages } = await import(runtime.getURL('core/sidebar-language.js'));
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
        applyPanelLanguage,
        createSidebarTranslator,
        sidebarLanguages,
      },
    );
  } finally {
    const [language] = sidebarLanguages;
    applyPanelLanguage(document, language, createSidebarTranslator(language.tag));
    frame.remove();
  }
}

async function switchAndMeasure({ doc, win, messages, expected }, dependencies) {
  const { bindPanelPreferences, applyPanelLanguage, createSidebarTranslator, sidebarLanguages } = dependencies;
  const [en] = sidebarLanguages;
  applyPanelLanguage(doc, en, createSidebarTranslator(en.tag));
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
