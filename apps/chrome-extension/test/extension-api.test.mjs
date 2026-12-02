import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const moduleUrl = new URL('../lib/extension-api.js', import.meta.url);
const loadManifest = async (filename) => JSON.parse(await readFile(new URL(`../${filename}`, import.meta.url), 'utf8'));

function stubApi(t, name, api) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value: api });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

function loadApi(scenario) {
  // A separate module instance models opening the extension in a different runtime.
  const url = new URL(moduleUrl);
  url.searchParams.set('fixture', scenario);
  return import(url.href);
}

test('the shipped Firefox manifest selects the promise-based browser API', async (t) => {
  const manifest = await loadManifest('manifest.firefox.json');
  const api = { runtime: { getManifest: () => manifest } };
  stubApi(t, 'browser', api);
  stubApi(t, 'chrome', { runtime: { getManifest: () => assert.fail('Firefox must prefer the browser namespace') } });

  const result = await loadApi('firefox');
  assert.equal(result.extensionApi, api);
  assert.equal(result.platform, 'firefox');
});

test('the shipped Chrome manifest works without the browser namespace or manifest settings', async (t) => {
  const manifest = await loadManifest('manifest.json');
  const api = { runtime: { getManifest: () => manifest } };
  stubApi(t, 'browser', undefined);
  stubApi(t, 'chrome', api);

  const result = await loadApi('chrome');
  assert.equal(result.extensionApi, api);
  assert.equal(result.platform, 'chrome');
});

test('a browser API alias and optional settings alone do not mark a build as Firefox', async (t) => {
  const manifest = { ...await loadManifest('manifest.json'), browser_specific_settings: {} };
  const api = { runtime: { getManifest: () => manifest } };
  stubApi(t, 'browser', api);
  stubApi(t, 'chrome', undefined);

  const result = await loadApi('chrome-with-optional-settings');
  assert.equal(result.extensionApi, api);
  assert.equal(result.platform, 'chrome');
});
