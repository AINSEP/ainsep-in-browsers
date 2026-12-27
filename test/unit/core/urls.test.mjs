import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addressPrefix,
  matchesUrl,
  permissionOrigin,
  safeUrl,
  setStorePages,
  siteOf,
  webUrl,
} from '../../../src/core/urls.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';

test('URL patterns match exactly unless * stands for a part that varies', () => {
  const site = 'https://fixture.test';
  const matching = [
    [`${site}/orders/12`, `${site}/orders/12`],
    [`${site}/orders/*`, `${site}/orders/12?new=1`],
    [`${site}/orders/*`, `${site}/orders/`],
    [`${site}/*/items/*/done`, `${site}/a/items/b/items/c/done`],
  ];
  const different = [
    [`${site}/orders/12`, `${site}/orders/123`],
    [`${site}/orders/*`, `${site}/order`],
    [`${site}/*/items/*/done`, `${site}/a/other/b/done`],
    [`${site}/orders/*/done`, `${site}/orders/12`],
    [`${site}/ab*ba`, `${site}/aba`],
  ];
  for (const [pattern, href] of matching) assert.equal(matchesUrl(pattern, href), true, `${pattern} → ${href}`);
  for (const [pattern, href] of different) assert.equal(matchesUrl(pattern, href), false, `${pattern} → ${href}`);
});

test('only the pages a browser keeps extensions out of are refused', () => {
  const refused = [
    'not a URL',
    'chrome://settings',
    'edge://settings',
    'resource://gre/',
    'view-source:https://fixture.test/',
    'javascript:void 0',
    'chrome-extension://fixture/panel.html',
    'moz-extension://fixture/panel.html',
    'about:config',
  ];
  const allowed = [
    'about:blank',
    'about:srcdoc',
    'file:///tmp/fixture',
    'data:text/plain,fixture',
    'blob:https://fixture.test/fixture',
    'mailto:notes@example.test',
    'https://user:secret@fixture.test/',
    'https://chrome.google.com/other',
  ];
  for (const url of refused) assert.equal(webUrl(url), null, url);
  for (const url of allowed) assert.ok(webUrl(url), url);
});

test('each browser refuses only its own add-on store', (t) => {
  t.after(() => setStorePages());
  const chrome = [
    'https://chromewebstore.google.com/detail/fixture',
    'https://chrome.google.com/webstore/detail/fixture',
  ];
  const firefox = ['https://addons.mozilla.org/en-US/firefox/addon/fixture/'];
  for (const [platform, own, other] of [
    ['chrome', chrome, firefox],
    ['firefox', firefox, chrome],
  ]) {
    setStorePages(capabilityProfile(platform).storePages);
    for (const url of own) assert.equal(webUrl(url), null, `${platform} refuses ${url}`);
    for (const url of other) assert.ok(webUrl(url), `${platform} allows ${url}`);
  }
  setStorePages();
  for (const url of [...chrome, ...firefox]) assert.ok(webUrl(url), url);
});

test('reported addresses drop credentials, queries and fragments', () => {
  const href = 'https://user:secret@fixture.test:1234/path?token=fixture#part';
  assert.equal(safeUrl(href), 'https://fixture.test:1234/path');
  assert.equal(safeUrl(`https://fixture.test/${'a'.repeat(400)}`).length, 300);
  assert.equal(safeUrl('chrome://settings'), '');
  assert.equal(permissionOrigin(new URL(href)), 'https://fixture.test/*');
});

test('file addresses are grouped by their scheme, because they have no origin', () => {
  const file = new URL('file:///tmp/fixture');
  assert.equal(siteOf(file), 'file://');
  assert.equal(siteOf(new URL('https://fixture.test/path')), 'https://fixture.test');
  assert.equal(addressPrefix(file.origin), 'file://');
  assert.equal(addressPrefix('https://fixture.test'), 'https://fixture.test');
});
