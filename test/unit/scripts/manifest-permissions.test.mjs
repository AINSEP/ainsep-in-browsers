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

function assertPermissions(browser, key, actual, approved) {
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

for (const browser of ['chrome', 'firefox']) {
  test(`${browser} manifest permissions match the reviewed allowlist`, async () => {
    const manifest = await generateManifest(extension, browser, version);
    for (const key of keys) assertPermissions(browser, key, manifest[key] ?? [], allowlist[browser][key]);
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
    assert.throws(() => assertPermissions('chrome', 'permissions', actual, approved), {
      message: `Permission ${change} chrome permissions; update ${fixturePath} in the same PR after review`,
    });
  }
});
