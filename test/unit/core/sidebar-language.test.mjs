import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import english from '../../../src/core/locales/en.json' with { type: 'json' };
import {
  createSidebarTranslator,
  loadSidebarTranslator,
  matchSidebarLanguage,
  sidebarLanguages,
} from '../../../src/core/sidebar-language.js';
import { panelDom, settle } from '../../fixtures/panel-dom.mjs';
import { panel } from '../../fixtures/firefox-panel.mjs';
import { pseudoCatalogue } from '../../fixtures/pseudo-language.mjs';

const fake = { tag: 'en-XA', dir: 'rtl', name: 'Pseudo', load: async () => pseudoCatalogue(english) };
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
  for (const language of sidebarLanguages) validateCatalogue(await language.load());
  validateCatalogue(await fake.load());
  const { agentTab, ...missing } = english;
  assert.throws(() => validateCatalogue(missing), /catalogue key set/);
  assert.throws(() => validateCatalogue({ ...english, extra: 'Extra' }), /catalogue key set/);
  assert.throws(() => validateCatalogue({ ...english, agentTab: agentTab.replace('tab}', 'number}') }), /agentTab/);
});

test('catalogue lookup matches browser regions, handles plural rules and falls back to English', async () => {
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
  const french = createSidebarTranslator('fr', { entries: { one: '{count} · {label}', other: '{count} · {label}s' } });
  assert.equal(french.text('entries', { count: 0, label: 'page' }), '0 · page');
  assert.equal(french.text('entries', { count: 2, label: 'page' }), '2 · pages');
  assert.equal(french.text('stopTasks', { count: 0 }), '0 sidebar tasks', 'fallback uses the English plural rule');
  assert.equal(french.text('stopAgent'), 'Stop {agent}');
  assert.equal(french.text('unknown'), 'unknown');
  assert.equal(french.number(1234), new Intl.NumberFormat('fr').format(1234));
  assert.equal(french.time(0), new Intl.DateTimeFormat('fr', { timeStyle: 'medium' }).format(0));
  assert.equal(french.list(['first', 'last']), new Intl.ListFormat('fr').format(['first', 'last']));
  const fallback = await loadSidebarTranslator({
    tag: 'fr',
    load: async () => {
      throw Error('read failed');
    },
  });
  assert.equal(fallback.text('settings'), 'Settings');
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
    agents: [{ id: 'sample', label: 'Unchanged agent', acting: false, steps: ['Unchanged step'], tabs: [] }],
  });
  ui.click('settings-nav-tab');
  ui.node('companion-profile').value = 'unsaved';
  ui.node('sidebar-language').value = fake.tag;
  ui.event('sidebar-language', 'change');
  await settle();
  const translated = await fake.load();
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
