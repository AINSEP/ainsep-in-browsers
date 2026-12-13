import assert from 'node:assert/strict';
import test from 'node:test';
import { generateManifest } from '../../../scripts/build-manifest.mjs';

test('manifest generation reads the dev key only for Chrome development builds', async (t) => {
  const base = { manifest_version: 3, permissions: ['storage', 'alarms'], key: 'base-key' };
  const chrome = { name: 'Chrome fixture', permissions: ['debugger', 'storage'], key: 'stale-key' };
  const firefox = {
    name: 'Firefox fixture',
    browser_specific_settings: { gecko: { id: 'ainsep-in-firefox@ainsep.local' } },
  };
  const manifests = new Map([
    ['/source/core/manifest.base.json', base],
    ['/source/chrome/manifest.json', chrome],
    ['/source/firefox/manifest.json', firefox],
    ['chrome-dev-key.json', 'dev-key'],
  ]);
  const readFile = t.mock.fn(async (file, encoding) => {
    assert.equal(encoding, 'utf8');
    const key = file instanceof URL ? file.pathname.split('/').at(-1) : file;
    assert.ok(manifests.has(key), `unexpected manifest read: ${key}`);
    return JSON.stringify(manifests.get(key));
  });
  const version = '1.2.3';
  const options = { version, readFile };
  const release = await generateManifest('/source', 'chrome', options);
  assert.deepEqual(release, {
    manifest_version: 3,
    name: chrome.name,
    version,
    permissions: ['debugger', 'storage', 'alarms'],
  });
  assert.deepEqual(await generateManifest('/source', 'chrome', { ...options, mode: 'dev' }), {
    ...release,
    key: 'dev-key',
  });
  assert.deepEqual(await generateManifest('/source', 'firefox', { ...options, mode: 'dev' }), {
    manifest_version: 3,
    version,
    permissions: base.permissions,
    ...firefox,
  });
  assert.deepEqual(
    readFile.mock.calls.map(({ arguments: [path] }) => path),
    [
      '/source/core/manifest.base.json',
      '/source/chrome/manifest.json',
      '/source/core/manifest.base.json',
      '/source/chrome/manifest.json',
      new URL('../../../scripts/chrome-dev-key.json', import.meta.url),
      '/source/core/manifest.base.json',
      '/source/firefox/manifest.json',
    ],
  );
});

test('direct generation rejects missing and nonnumeric versions before reading overlays', async () => {
  for (const version of [undefined, 'dev'])
    await assert.rejects(generateManifest('/source', 'chrome', { version }), /versioned Manifest V3/);
});
