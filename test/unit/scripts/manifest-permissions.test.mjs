import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { extensionPath, generateManifest, readJson } from '../../../scripts/build-manifest.mjs';

const checkout = new URL('../../../', import.meta.url);
const extension = fileURLToPath(new URL(extensionPath, checkout));
const fixturePath = 'test/fixtures/manifest-permissions.json';
const { version } = await readJson(new URL('package.json', checkout));
const allowlist = await readJson(new URL(fixturePath, checkout));
const keys = ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions'];

function driftMessage(browser, key) {
  return `Manifest drift in ${browser} ${key}. Update ${fixturePath} in the same PR after review`;
}

function assertPermissions({ browser, key }, actual, approved) {
  assert.ok(Array.isArray(approved), driftMessage(browser, key));
  const generated = [...actual].sort();
  const expected = [...approved].sort();
  for (let index = 0; index < Math.max(generated.length, expected.length); index++) {
    const permission = generated[index];
    const allowed = expected[index];
    if (permission === allowed) continue;
    const added = allowed === undefined || (permission !== undefined && permission < allowed);
    const change = added ? `${permission} added to` : `${allowed} removed from`;
    assert.fail(`Permission ${change} ${browser} ${key}; update ${fixturePath} in the same PR after review`);
  }
}

function assertManifestAccess(browser, manifest, approved) {
  const access = {
    content_scripts: manifest.content_scripts?.map(({ matches }) => ({ matches: matches ?? null })) ?? null,
    externally_connectable: manifest.externally_connectable ?? null,
    web_accessible_resources: manifest.web_accessible_resources ?? null,
  };
  for (const [key, actual] of Object.entries(access)) {
    assert.deepEqual(actual, approved?.[key], driftMessage(browser, key));
  }
}

for (const browser of ['chrome', 'firefox']) {
  test(`${browser} manifest permissions match the reviewed allowlist`, async () => {
    const manifest = await generateManifest(extension, browser, { version });
    const approved = allowlist[browser];
    for (const key of keys) assertPermissions({ browser, key }, manifest[key] ?? [], approved?.[key]);
    assertManifestAccess(browser, manifest, approved);
  });

  test(`${browser} can connect and schedule a retry without requesting a permission`, async () => {
    const { permissions, optional_permissions = [] } = await generateManifest(extension, browser, { version });
    for (const permission of ['nativeMessaging', 'alarms', 'notifications', 'cookies', 'history', 'bookmarks']) {
      assert.ok(permissions.includes(permission));
      assert.ok(!optional_permissions.includes(permission));
    }
  });
}

test('manifest permission drift identifies the added or removed entry', () => {
  const cases = [
    [['alarms', 'tabs'], ['tabs'], 'alarms added to'],
    [['tabs', 'webNavigation'], ['tabs'], 'webNavigation added to'],
    [['tabs', 'tabs'], ['tabs'], 'tabs added to'],
    [['tabs'], ['alarms', 'tabs'], 'alarms removed from'],
    [['tabs'], ['tabs', 'webNavigation'], 'webNavigation removed from'],
  ];
  for (const [actual, approved, change] of cases) {
    assert.throws(() => assertPermissions({ browser: 'chrome', key: 'permissions' }, actual, approved), {
      message: `Permission ${change} chrome permissions; update ${fixturePath} in the same PR after review`,
    });
  }
});

test('manifest permissions name a missing fixture key', () => {
  assert.throws(() => assertPermissions({ browser: 'chrome', key: 'optional_permissions' }, [], undefined), {
    message: `Manifest drift in chrome optional_permissions. Update ${fixturePath} in the same PR after review`,
  });
});

test('manifest access pins match patterns, connections and resources', () => {
  const approved = {
    content_scripts: [{ matches: ['https://example.com/*'] }],
    externally_connectable: { ids: ['abcdefghijklmnopabcdefghijklmnop'] },
    web_accessible_resources: [{ resources: ['asset.js'], matches: ['https://example.com/*'] }],
  };
  const manifest = { ...approved, content_scripts: [{ ...approved.content_scripts[0], js: ['script.js'] }] };
  assertManifestAccess('chrome', manifest, approved);

  const changes = [
    ['content_scripts', [{ matches: ['https://*/*'] }]],
    ['content_scripts', [{ js: ['script.js'] }]],
    ['externally_connectable', { ids: ['*'] }],
    ['web_accessible_resources', [{ resources: ['asset.js'], matches: ['https://*/*'] }]],
  ];
  for (const [key, value] of changes) {
    assert.throws(() => assertManifestAccess('chrome', { ...manifest, [key]: value }, approved), {
      message: new RegExp(
        `^Manifest drift in chrome ${key}\\. Update ${fixturePath.replaceAll('.', '\\.')} in the same PR after review`,
      ),
    });
  }
});

test('an absent manifest access field requires an explicit null in the fixture', () => {
  assert.throws(() => assertManifestAccess('firefox', {}, { content_scripts: null, externally_connectable: null }), {
    message: new RegExp(
      `^Manifest drift in firefox web_accessible_resources\\. Update ${fixturePath.replaceAll('.', '\\.')} in the same PR after review`,
    ),
  });
});
