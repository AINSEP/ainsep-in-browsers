import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';
import { createFirefoxExports } from '../../../src/firefox/exports.js';
import { profileNativeHostName } from '../../../src/protocol/profile.js';
import { browserPlatform, platformTools, validatePlatformCall } from '../../../src/protocol/capabilities.js';
import { socketPath } from '../../../src/companion/companion.mjs';
import { installPlan } from '../../../src/companion/install.mjs';

test('Firefox advertises and accepts only available methods and input modes', () => {
  const firefox = new Map(platformTools('firefox').map((tool) => [tool.name, tool]));
  const chrome = new Map(platformTools('chrome').map((tool) => [tool.name, tool]));
  assert.ok(firefox.has('browser_snapshot'));
  assert.ok(firefox.has('browser_download'));
  assert.ok(!firefox.has('browser_screenshot'));
  assert.ok(!firefox.has('browser_drag'));
  assert.ok(!firefox.has('browser_diagnostics'));
  assert.ok(chrome.has('browser_screenshot'));
  assert.ok(chrome.get('browser_click').inputSchema.properties.gesture);
  assert.ok(!firefox.get('browser_click').inputSchema.properties.gesture);
  assert.ok(!firefox.get('browser_batch').inputSchema.properties.steps.items.properties.name.enum.includes('browser_drag'));

  const tabId = 7;
  const ref = '00000000-0000-0000-0000-000000000000:1';
  assert.deepEqual(validatePlatformCall('firefox', 'browser_click', { tabId, ref }), { tabId, ref });
  assert.throws(() => validatePlatformCall('firefox', 'browser_click', { tabId, ref, gesture: 'right' }), /unavailable/);
  assert.throws(() => validatePlatformCall('firefox', 'browser_batch', {
    steps: [{ name: 'browser_hover', arguments: { tabId, ref } }],
  }), /unavailable/);
});

test('platform defaults and Firefox filtering agree with native input validation', () => {
  assert.equal(browserPlatform(), 'chrome');
  assert.throws(() => platformTools('unsupported'), /Choose chrome or firefox/);

  const chrome = new Map(platformTools().map((tool) => [tool.name, tool.inputSchema.properties]));
  const firefox = new Map(platformTools('firefox').map((tool) => [tool.name, tool.inputSchema.properties]));
  const firefoxPress = firefox.get('browser_press');
  assert.equal(firefoxPress.native, undefined);
  assert.equal(firefoxPress.shift, undefined);
  assert.deepEqual(firefoxPress.key.enum, chrome.get('browser_press').key.enum.filter((key) => (
    !['Tab', 'Backspace', 'Delete'].includes(key)
  )));
  assert.ok(chrome.get('browser_press').native);
  assert.ok(chrome.get('browser_press').shift);

  const tabId = 7;
  const ref = '00000000-0000-0000-0000-000000000000:1';
  const enter = { tabId, ref, key: 'Enter' };
  const native = { tabId, ref, key: 'ArrowDown', native: true, shift: true };
  assert.deepEqual(validatePlatformCall('chrome', 'browser_press', native), native);
  assert.deepEqual(validatePlatformCall('firefox', 'browser_press', enter), enter);
  assert.throws(() => validatePlatformCall('firefox', 'browser_press', { ...enter, native: false }), /native input mode is unavailable/);
  assert.throws(() => validatePlatformCall('firefox', 'browser_press', native), /native input mode is unavailable/);
  assert.throws(() => validatePlatformCall('firefox', 'browser_screenshot', { tabId }), /tool is unavailable/);

  const batch = { steps: [
    { name: 'browser_snapshot', arguments: { tabId } },
    { name: 'browser_press', arguments: enter },
  ] };
  assert.deepEqual(validatePlatformCall('firefox', 'browser_batch', batch), batch);
  batch.steps[1].arguments = native;
  assert.throws(() => validatePlatformCall('firefox', 'browser_batch', batch), /native input mode is unavailable/);
});

test('Firefox keeps native host preparation and Unix socket routes separate from Chrome', () => {
  const profile = 'work';
  const extensionId = 'ainsep-in-firefox@ainsep.local';
  const chrome = installPlan({ extensionId: 'a'.repeat(32), profile, entry: '/extension/ainsep.mjs', home: '/user', platform: 'darwin' });
  const firefox = installPlan({ extensionId, profile, entry: '/extension/ainsep.mjs', home: '/user', platform: 'darwin', browser: 'firefox' });
  assert.equal(firefox.config.name, profileNativeHostName(profile, 'firefox'));
  assert.deepEqual(firefox.config.allowed_extensions, [extensionId]);
  assert.equal(firefox.config.allowed_origins, undefined);
  assert.match(firefox.manifest, /Mozilla\/NativeMessagingHosts/);
  assert.match(firefox.script, /native-firefox/);
  assert.notEqual(firefox.launcher, chrome.launcher);
  assert.equal(socketPath(profile, '/tmp/ainsep-test'), '/tmp/ainsep-test/bridge-work.sock');
  assert.equal(socketPath(profile, '/tmp/ainsep-test', 'firefox'), '/tmp/ainsep-test/firefox-bridge-work.sock');
  assert.notEqual(socketPath('firefox', '/tmp/ainsep-test'), socketPath('', '/tmp/ainsep-test', 'firefox'));
});

test('Firefox uses exact document targeting and ignores frames that lack an identifier', async () => {
  const origin = 'https://fixture.test';
  let injectedInto;
  const ports = createFirefoxPorts({
    webNavigation: { getAllFrames: async () => [
      { frameId: 0, documentId: 'root-document', url: origin + '/' },
      { frameId: 2, url: origin + '/iframe' },
    ] },
    scripting: { executeScript: async ({ target, args }) => {
      injectedInto = target;
      assert.equal(args[0].origin, origin);
      return [{ documentId: 'root-document', result: { title: 'Fixture' } }];
    } },
  });
  const { browser } = ports;
  assert.deepEqual(await browser.frames(7), [{
    frameId: 0, documentId: 'root-document', url: origin + '/', documentLifecycle: 'active',
  }]);
  assert.equal((await browser.runInPage(7, 'root-document', { kind: 'snapshot', origin })).title, 'Fixture');
  assert.deepEqual(injectedInto, { tabId: 7, documentIds: ['root-document'] });
  assert.equal(ports.capture, undefined);
});

test('Firefox saves a bounded same-site download from its background page', async () => {
  const origin = 'https://fixture.test';
  const url = origin + '/file.txt';
  const content = 'Firefox fixture bytes';
  let objectUrl;
  const { download } = createFirefoxExports({
    downloads: {
      download: async ({ url: blob, filename }) => {
        assert.equal(filename, 'ainsep-file.txt');
        objectUrl = blob;
        assert.equal(await (await fetch(blob)).text(), content);
        return 9;
      },
      search: async () => [{ state: 'complete' }],
    },
  }, {
    getFrames: async () => [{
      frameId: 0, documentId: 'fixture-document', documentLifecycle: 'active', url: origin + '/',
    }],
    fetcher: async (requested) => {
      assert.equal(requested, url);
      const response = new Response(content);
      Object.defineProperty(response, 'url', { value: url });
      return response;
    },
  });
  const scope = { tabId: 7, documentId: 'fixture-document', origin };
  await assert.rejects(download({ ...scope, url: 'https://other.test/file.txt' }), /shared site/);
  assert.equal((await download({ ...scope, url })).bytes, content.length);
  await assert.rejects(fetch(objectUrl));
});

test('Firefox uses the vendor frame lookup and default export options', async (t) => {
  const origin = 'https://fixture.test';
  const tabId = 7;
  const documentId = 'fixture-document';
  const getAllFrames = t.mock.fn(async () => [{ frameId: 0, documentId, documentLifecycle: 'active', url: origin }]);
  const api = { webNavigation: { getAllFrames } };
  assert.equal(typeof createFirefoxExports(api).download, 'function', 'export options may be omitted');

  const url = origin + '/file';
  const response = Object.defineProperty(new Response('file'), 'url', { value: url });
  api.downloads = {
    download: t.mock.fn(async () => 9),
    search: async () => [{ state: 'complete' }],
  };
  const { download } = createFirefoxExports(api, { fetcher: async () => response });
  assert.deepEqual(
    await download({ tabId, documentId, origin, url }),
    { downloadId: 9, filename: 'ainsep-file', bytes: 4 },
    'a verified top-level document can download a file',
  );
  assert.deepEqual(
    getAllFrames.mock.calls.map((call) => call.arguments),
    [[{ tabId }], [{ tabId }], [{ tabId }]],
    'the default lookup revalidates the exact tab around download preparation',
  );
});

test('Firefox forwards reported frame lifecycles and tolerates a rejected sidebar open', async (t) => {
  const frame = { frameId: 0, documentId: 'doc', documentLifecycle: 'prerender' };
  const getAllFrames = t.mock.fn(async () => [frame]);
  const onClicked = { addListener: t.mock.fn() };
  const open = t.mock.fn(async () => { throw new Error('The sidebar is unavailable'); });
  const api = { action: { onClicked }, sidebarAction: { open }, webNavigation: { getAllFrames } };
  const ports = createFirefoxPorts(api);
  assert.deepEqual(await ports.browser.frames(7), [frame], 'a vendor lifecycle is preserved');
  getAllFrames.mock.mockImplementation(async () => null);
  assert.equal(await ports.browser.frames(7), undefined, 'a missing frame list stays unavailable');
  assert.equal(ports.files, ports.files, 'the lazy file port is reused');
  ports.ui.installActionBehavior();
  const [click] = onClicked.addListener.mock.calls[0].arguments;
  assert.equal(click(), undefined, 'the click handler starts sidebar opening synchronously');
  assert.equal(open.mock.callCount(), 1, 'the user gesture is used for the sidebar attempt');
  await Promise.resolve();
});
