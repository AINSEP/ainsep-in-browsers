import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import english from '../../../src/core/locales/en.json' with { type: 'json' };
import {
  createSidebarTranslator,
  loadSidebarTranslator,
  matchSidebarLanguage,
  readSidebarCatalogue,
  sidebarLanguages,
} from '../../../src/core/sidebar-language.js';
import { deferred, panelDom, settle } from '../../fixtures/panel-dom.mjs';
import { panel } from '../../fixtures/firefox-panel.mjs';
import { bindPanelPreferences } from '../../../src/core/panel/panel-preferences.js';
import { pseudoCatalogue } from '../../fixtures/pseudo-language.mjs';

const fake = { tag: 'en-XA', dir: 'rtl', name: 'Pseudo' };
const translated = pseudoCatalogue(english);
const sorted = (values) => [...values].sort();
const placeholders = (value) =>
  sorted(new Set([...value.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)].map((match) => match[1])));
const variants = (entry) => (typeof entry === 'string' ? [entry] : Object.values(entry));

function validateCatalogue(candidate) {
  assert.deepEqual(sorted(Object.keys(candidate)), sorted(Object.keys(english)), 'catalogue key set');
  for (const [key, entry] of Object.entries(candidate)) {
    assert.equal(typeof entry, typeof english[key], key);
    if (typeof entry !== 'string') assert.equal(typeof entry.other, 'string', key);
    const expected = placeholders(variants(english[key])[0]);
    for (const value of [...variants(entry), ...variants(english[key])]) {
      assert.deepEqual(placeholders(value), expected, key);
    }
  }
}

test('every shipped language provides the same keys and placeholders', async () => {
  const files = await readdir(new URL('../../../src/core/locales/', import.meta.url));
  assert.deepEqual(sorted(files), sorted(sidebarLanguages.map(({ tag }) => `${tag}.json`)));
  const request = async (url) => Response.json(JSON.parse(await readFile(url, 'utf8')));
  for (const { tag } of sidebarLanguages) validateCatalogue(await readSidebarCatalogue(tag, request));
  validateCatalogue(translated);
  const { agentTab, ...missing } = english;
  assert.throws(() => validateCatalogue(missing), /catalogue key set/);
  assert.throws(() => validateCatalogue({ ...english, extra: 'Extra' }), /catalogue key set/);
  assert.throws(() => validateCatalogue({ ...english, agentTab: agentTab.replace('tab}', 'number}') }), /agentTab/);
});

test('all sidebar languages use a two-digit 24-hour clock with seconds', () => {
  for (const { tag } of sidebarLanguages) {
    const formatter = createSidebarTranslator(tag, english);
    assert.equal(formatter.time(new Date(2026, 0, 1, 0, 2, 3)), '00:02:03', tag);
    assert.equal(formatter.time(new Date(2026, 0, 1, 23, 2, 3)), '23:02:03', tag);
  }
});

test('catalogue lookup matches browser regions, handles plural rules and falls back to English', async () => {
  assert.equal(matchSidebarLanguage('en-GB').tag, 'en');
  assert.equal(matchSidebarLanguage('es-MX').tag, 'es');
  assert.equal(matchSidebarLanguage('zh-TW').tag, 'zh-Hant');
  assert.equal(matchSidebarLanguage('ru-RU').tag, 'en');
  const supported = ['en', 'zh-Hans', 'zh-Hant', 'pt-BR', 'fr'].map((tag) => ({ tag }));
  for (const [browser, expected] of [
    ['zh-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'],
    ['zh-CN', 'zh-Hans'],
    ['zh-Hans', 'zh-Hans'],
    ['pt-PT', 'pt-BR'],
    ['fr-CA', 'fr'],
    ['de-DE', 'en'],
    ['%bad', 'en'],
  ])
    assert.equal(matchSidebarLanguage(browser, supported).tag, expected);
  const french = createSidebarTranslator(
    'fr',
    { entries: { one: '{count} · {label}', other: '{count} · {label}s' } },
    english,
  );
  assert.equal(french.text('entries', { count: 0, label: 'page' }), '0 · page');
  assert.equal(french.text('entries', { count: 2, label: 'page' }), '2 · pages');
  assert.equal(french.text('stopTasks', { count: 0 }), '0 sidebar tasks', 'fallback uses the English plural rule');
  assert.equal(french.text('stopAgent'), 'Stop {agent}');
  assert.equal(french.text('unknown'), 'unknown');
  const russian = createSidebarTranslator('ru', { entries: { other: 'Entries: {count}' } });
  assert.equal(russian.text('entries', { count: 2 }), 'Entries: 2');
  assert.equal(
    french.text('entries', { count: 1234, label: 'page' }),
    `${new Intl.NumberFormat('fr').format(1234)} · pages`,
  );
  assert.equal(
    french.time(0),
    new Intl.DateTimeFormat('fr', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(
      0,
    ),
  );
  assert.equal(french.list(['first', 'last']), new Intl.ListFormat('fr').format(['first', 'last']));
  const fallback = await loadSidebarTranslator(
    { tag: 'fr' },
    { english, request: async () => new Response(null, { status: 404 }) },
  );
  assert.equal(fallback.text('settings'), 'Settings');
  assert.equal(fallback.text('stopTasks', { count: 0 }), '0 sidebar tasks');
});

function checkAttributes(node) {
  for (const { name, value } of node.attributes) {
    assert.ok(!['alt', 'title', 'aria-label', 'placeholder'].includes(name) || !value, `${node.localName} ${name}`);
    if (name === 'data-copy' || (name.startsWith('data-copy-') && name !== 'data-copy-part')) {
      assert.ok(Object.hasOwn(english, value), value);
    }
  }
}

function checkMarkup(root) {
  for (const node of root.childNodes) {
    if (node.nodeType === 3 && node.textContent.trim())
      assert.ok(node.parentElement.hasAttribute('data-copy'), node.textContent);
    if (node.nodeType !== 1) continue;
    checkAttributes(node);
    checkMarkup(node.localName === 'template' ? node.content : node);
  }
}

test('both panel pages mark all static copy, including template content, with catalogue keys', async (t) => {
  for (const browser of ['chrome', 'firefox']) {
    const { document } = await panelDom(t, browser);
    checkMarkup(document.documentElement);
  }
});

test('saved language switches the visible sidebar live while preserving input and external text', async (t) => {
  const prefs = {};
  let listener;
  const ui = await panel(t, {
    languages: [...sidebarLanguages, fake],
    requestCatalogue: async (url) => {
      assert.match(url.pathname, /\/locales\/en-XA\.json$/);
      return Response.json(translated);
    },
    ports: {
      storage: {
        local: {
          get: async () => prefs,
          set: async (updates) => Object.assign(prefs, updates),
          watch: (callback) => {
            listener = callback;
          },
        },
      },
    },
  });
  await ui.clock.run(30);
  await ui.refresh({
    ...ui.env.state,
    agents: [
      {
        id: 'sample',
        label: 'Unchanged agent',
        acting: false,
        steps: [{ key: 'stepOpenSite', values: { site: 'Unchanged step' } }],
        tabs: [],
      },
    ],
  });
  ui.click('settings-nav-tab');
  ui.node('companion-profile').value = 'unsaved';
  ui.node('sidebar-language').value = fake.tag;
  ui.event('sidebar-language', 'change');
  await settle();
  assert.equal(ui.document.documentElement.lang, fake.tag);
  assert.equal(ui.document.documentElement.dir, 'rtl');
  assert.equal(ui.text('settings-heading'), translated.settings);
  assert.equal(ui.node('agents-tab').getAttribute('aria-label'), translated.agents);
  assert.equal(ui.node('companion-profile').value, 'unsaved');
  assert.match(ui.text('agent-feed'), /Unchanged agent.*Unchanged step/s);
  prefs.ainsepLanguage = 'browser';
  listener({ ainsepLanguage: {} });
  await settle();
  assert.equal(ui.text('settings-heading'), 'Settings');
  assert.equal(ui.document.documentElement.dir, 'ltr');
  listener({ unrelated: {} });
  assert.equal(ui.node('pane-settings').hidden, false);
});

test('live appearance and language favor the newest read even when storage and catalogue loads finish out of order', async (t) => {
  const { window, document, node } = await panelDom(t, 'chrome');
  const initial = deferred();
  const catalogue = deferred();
  const stored = { ainsepLanguage: fake.tag, ainsepAppearance: 'dark' };
  let listen;
  let first = true;
  bindPanelPreferences(
    window,
    {
      get: async () => {
        if (!first) return { ...stored };
        first = false;
        return initial.promise;
      },
      set: async (updates) => Object.assign(stored, updates),
      watch: (refresh) => {
        listen = refresh;
      },
    },
    {
      languages: [...sidebarLanguages, fake],
      requestCatalogue: async () => catalogue.promise,
      changed: () => {},
      failed: assert.fail,
    },
  );
  listen({ ainsepLanguage: {} });
  await settle();
  stored.ainsepLanguage = 'browser';
  stored.ainsepAppearance = 'light';
  window.dispatchEvent(new window.Event('languagechange'));
  await settle();
  initial.resolve({ ainsepLanguage: fake.tag, ainsepAppearance: 'dark' });
  catalogue.resolve(Response.json(translated));
  await settle();
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.documentElement.dataset.appearance, 'light');
  assert.equal(document.querySelector('input[value="light"]').checked, true);
  const dark = document.querySelector('input[value="dark"]');
  dark.checked = true;
  dark.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(stored.ainsepAppearance, 'dark');
  assert.equal(document.documentElement.dataset.appearance, 'dark');
  assert.equal(node('sidebar-language').value, 'browser');
});

test('the common loader reads the packaged English catalogue through fetch', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(JSON.parse(await readFile(url, 'utf8'))),
  );
  const translator = await loadSidebarTranslator(sidebarLanguages[0]);
  assert.equal(translator.text('settings'), 'Settings');
  const [url] = request.mock.calls[0].arguments;
  assert.match(url.pathname, /\/core\/locales\/en\.json$/);
});

test('a failed catalogue switch leaves document language alone and can be retried', async (t) => {
  const prefs = {};
  const requestCatalogue = t.mock.fn(async () => new Response(null, { status: 404 }));
  const ui = await panel(t, {
    requestCatalogue,
    languages: [...sidebarLanguages, fake],
    ports: {
      storage: {
        local: {
          get: async () => prefs,
          set: async (changes) => Object.assign(prefs, changes),
        },
      },
    },
  });
  await settle();
  const select = ui.node('sidebar-language');
  const choose = (tag) => {
    select.value = tag;
    ui.event('sidebar-language', 'change');
  };
  choose(fake.tag);
  await settle();
  assert.equal(ui.document.documentElement.lang, 'en');
  assert.equal(ui.document.documentElement.dir, 'ltr');
  assert.equal(select.value, 'browser');
  assert.equal(ui.text('sidebar-language-error'), english.sidebarLanguageUnavailable);
  assert.equal(ui.node('sidebar-language-error').hidden, false);
  requestCatalogue.mock.mockImplementation(async () => Response.json(translated));
  choose(fake.tag);
  await settle();
  assert.equal(requestCatalogue.mock.callCount(), 2);
  assert.equal(ui.node('sidebar-language-error').hidden, true);
  assert.equal(ui.document.documentElement.lang, fake.tag);
  assert.equal(ui.document.documentElement.dir, 'rtl');
  choose('en');
  await settle();
  assert.equal(ui.text('settings-heading'), english.settings);
});

test('an existing browser error refreshes when the sidebar language changes', async (t) => {
  const prefs = {};
  const ui = await panel(t, {
    requestCatalogue: async () => Response.json(translated),
    languages: [...sidebarLanguages, fake],
    ports: {
      ui: { currentWindow: async () => ({}) },
      storage: {
        local: {
          get: async () => prefs,
          set: async (changes) => Object.assign(prefs, changes),
        },
      },
    },
  });
  await ui.clock.run(30);
  assert.equal(ui.text('browser-status-message'), english.browserWindowUnknown);
  ui.node('sidebar-language').value = fake.tag;
  ui.event('sidebar-language', 'change');
  await settle();
  assert.equal(ui.text('browser-status-message'), translated.browserWindowUnknown);
});

test('Match browser can be selected again after its catalogue fails to load', async (t) => {
  const { window, document, node } = await panelDom(t, 'chrome');
  Object.defineProperty(window.navigator, 'language', { value: fake.tag });
  const saved = { ainsepLanguage: 'browser' };
  const requestCatalogue = t.mock.fn(async () => new Response(null, { status: 404 }));
  bindPanelPreferences(
    window,
    { get: async () => saved, set: async (update) => Object.assign(saved, update), watch: () => {} },
    { languages: [...sidebarLanguages, fake], requestCatalogue, changed: () => {}, failed: assert.fail },
  );
  await settle();
  const picker = node('sidebar-language');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(picker.selectedIndex, -1);
  assert.equal(node('sidebar-language-error').hidden, false);
  requestCatalogue.mock.mockImplementation(async () => Response.json(translated));
  picker.value = 'browser';
  picker.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(requestCatalogue.mock.callCount(), 2);
  assert.equal(document.documentElement.lang, fake.tag);
  assert.equal(picker.value, 'browser');
  assert.equal(node('sidebar-language-error').hidden, true);
});
