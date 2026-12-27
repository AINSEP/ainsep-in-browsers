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

test('reported addresses stay whole and hide only what reads as a secret', () => {
  assert.equal(
    safeUrl('https://user:pass@fixture.test/a b?q=shoes%20red&page=2&code=UK#section'),
    'https://fixture.test/a%20b?q=shoes%20red&page=2&code=UK#section',
  );
  assert.equal(
    safeUrl('https://fixture.test/?token=abc&note=4111111111111111#access_token=abc&state=1'),
    'https://fixture.test/?token=[redacted]&note=4111111111111111#access_token=[redacted]&state=1',
  );
  const generated = 'Ab12Cd34Ef56Gh78Ij90';
  assert.equal(
    safeUrl(`https://fixture.test/?code=${generated}&sig=${generated}&id=${generated}`),
    `https://fixture.test/?code=[redacted]&sig=[redacted]&id=${generated}`,
  );
  assert.equal(
    safeUrl('https://fixture.test/reset/sk-abcdefghijklmnop?next=%2Fhome&flag'),
    'https://fixture.test/reset/[redacted]?next=%2Fhome&flag',
  );
  assert.equal(safeUrl(`https://fixture.test/${'x'.repeat(500)}`).length, 'https://fixture.test/'.length + 500);
  assert.equal(safeUrl(`data:text/plain,${'x'.repeat(500)}`).length, 300);
  assert.equal(safeUrl('file:///private'), 'file:///private');
  assert.equal(safeUrl('not a URL'), '');
  assert.equal(safeUrl('chrome://settings'), '');
  assert.equal(permissionOrigin(new URL('https://fixture.test:1234/path')), 'https://fixture.test/*');
});
test('file addresses are grouped by their scheme, because they have no origin', () => {
  const file = new URL('file:///tmp/fixture');
  assert.equal(siteOf(file), 'file://');
  assert.equal(siteOf(new URL('https://fixture.test/path')), 'https://fixture.test');
  assert.equal(addressPrefix(file.origin), 'file://');
  assert.equal(addressPrefix('https://fixture.test'), 'https://fixture.test');
});

test('a fragment that reads as a key is hidden, while places in a page stay', () => {
  for (const fragment of ['Xk7pQ2mZ9aLr4TfB8nWc', '550e8400-e29b-41d4-a716-446655440000']) {
    assert.equal(safeUrl(`https://fixture.test/s#${fragment}`), 'https://fixture.test/s#[redacted]', fragment);
  }
  for (const fragment of ['section-2-installation-guide', '/users/a1b2c3d4e5f6g7h8', 'configurationoptions']) {
    assert.equal(safeUrl(`https://fixture.test/s#${fragment}`), `https://fixture.test/s#${fragment}`);
  }
});
