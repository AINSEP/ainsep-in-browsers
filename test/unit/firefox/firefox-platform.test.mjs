import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';
import { createFirefoxExports } from '../../../src/firefox/exports.js';
import { webUrl } from '../../../src/core/urls.js';
import { profileNativeHostName } from '../../../src/protocol/profile.js';
import { browserPlatform, platformTools, validatePlatformCall } from '../../../src/protocol/capabilities.js';
import { socketPath } from '../../../src/companion/companion.mjs';
import { installPlan } from '../../../src/companion/install.mjs';

test('Firefox advertises its synthetic input, capture and PDF tools and rejects the Chrome-only ones', () => {
  const firefox = new Map(platformTools('firefox').map((tool) => [tool.name, tool]));
  const chrome = new Map(platformTools('chrome').map((tool) => [tool.name, tool]));
  for (const name of ['browser_snapshot', 'browser_download', 'browser_screenshot', 'browser_pointer', 'browser_hover',
    'browser_drag', 'browser_pdf', 'browser_keyboard', 'browser_mouse', 'browser_evaluate', 'browser_console',
    'browser_network', 'browser_read_page', 'browser_form_fill', 'browser_diagnostics']) {
    assert.ok(firefox.has(name), name);
  }
  assert.ok(!firefox.has('browser_dialog'));
  assert.ok(chrome.has('browser_dialog'));
  assert.deepEqual(firefox.get('browser_click').inputSchema, chrome.get('browser_click').inputSchema);
  assert.deepEqual(firefox.get('browser_press').inputSchema, chrome.get('browser_press').inputSchema);
  for (const name of ['browser_click', 'browser_pointer', 'browser_hover', 'browser_keyboard', 'browser_mouse']) {
    assert.match(firefox.get(name).description, /synthetic/, name);
    assert.doesNotMatch(chrome.get(name).description, /synthetic/, name);
  }
  assert.match(firefox.get('browser_pdf').description, /save dialog/);
  assert.deepEqual(
    firefox.get('browser_batch').inputSchema.properties.steps.items.properties.name.enum,
    chrome.get('browser_batch').inputSchema.properties.steps.items.properties.name.enum
      .filter((name) => firefox.has(name)),
  );

  const tabId = 7;
  const ref = '00000000-0000-0000-0000-000000000000:1';
  const upload = { tabId, ref, screenshot: true };
  assert.ok(Object.hasOwn(firefox.get('browser_upload').inputSchema.properties, 'screenshot'));
  assert.equal(validatePlatformCall('chrome', 'browser_upload', upload), upload);
  assert.equal(validatePlatformCall('firefox', 'browser_upload', upload), upload);
  assert.throws(() => validatePlatformCall('firefox', 'browser_dialog', {}), /tool is unavailable/);
  const paths = { tabId, ref, paths: ['/tmp/fixture'] };
  assert.equal(validatePlatformCall('firefox', 'browser_upload', paths), paths);
  assert.ok(Object.hasOwn(firefox.get('browser_upload').inputSchema.properties, 'drop'));
  assert.match(firefox.get('browser_upload').description, /synthetic drag events/);
  const right = { tabId, ref, gesture: 'right' };
  assert.deepEqual(validatePlatformCall('firefox', 'browser_click', right), right);
  assert.throws(() => validatePlatformCall('firefox', 'browser_dialog', { tabId, action: 'watch' }), /tool is unavailable/);
});

test('Firefox accepts native key presses and batches of synthetic input steps', () => {
  assert.equal(browserPlatform(), 'chrome');
  assert.throws(() => platformTools('unsupported'), /Choose chrome or firefox/);

  const tabId = 7;
  const ref = '00000000-0000-0000-0000-000000000000:1';
  const enter = { tabId, ref, key: 'Enter' };
  const native = { tabId, ref, key: 'Tab', native: true, shift: true };
  assert.deepEqual(validatePlatformCall('chrome', 'browser_press', native), native);
  assert.deepEqual(validatePlatformCall('firefox', 'browser_press', enter), enter);
  assert.deepEqual(validatePlatformCall('firefox', 'browser_press', native), native);
  assert.deepEqual(validatePlatformCall('firefox', 'browser_screenshot', { tabId }), { tabId });

  const batch = { steps: [
    { name: 'browser_snapshot', arguments: { tabId } },
    { name: 'browser_press', arguments: native },
    { name: 'browser_hover', arguments: { tabId, ref } },
  ] };
  assert.deepEqual(validatePlatformCall('firefox', 'browser_batch', batch), batch);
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
  assert.equal(typeof ports.capture.screenshot, 'function');
  assert.equal(typeof ports.capture.open, 'function');
  assert.deepEqual(Object.keys(ports.nativeInput), ['beginPointer', 'pointer', 'enterTarget', 'keyboard', 'keys', 'insertText', 'typeText', 'wheel']);
});

test('Firefox saves a bounded cross-site download from its background page', async () => {
  const origin = 'https://fixture.test';
  const url = 'https://other.test/file.txt';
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
      search: async () => [{ state: 'complete', filename: '/downloads/fixture', fileSize: content.length }],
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
  assert.equal((await download({ ...scope, url })).bytes, content.length);
  await assert.rejects(fetch(objectUrl), TypeError);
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
    search: async () => [{ state: 'complete', filename: '/downloads/ainsep-file', fileSize: 4 }],
  };
  const { download } = createFirefoxExports(api, { fetcher: async () => response });
  assert.deepEqual(
    await download({ tabId, documentId, origin, url }),
    {
      downloadId: 9,
      path: '/downloads/ainsep-file',
      filename: 'ainsep-file',
      bytes: 4,
      mimeType: 'text/plain',
      complete: true,
    },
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
  const unhandled = t.mock.fn();
  process.on('unhandledRejection', unhandled);
  t.after(() => process.off('unhandledRejection', unhandled));
  assert.equal(click(), undefined, 'the click handler starts sidebar opening synchronously');
  assert.equal(open.mock.callCount(), 1, 'the user gesture is used for the sidebar attempt');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unhandled.mock.callCount(), 0, 'the vendor rejection is handled within the same turn');
});

test("Firefox keeps extensions off Mozilla's add-on store and leaves Chrome's to agents", () => {
  createFirefoxPorts({});
  assert.equal(webUrl('https://addons.mozilla.org/en-US/firefox/addon/fixture/'), null);
  assert.ok(webUrl('https://chromewebstore.google.com/detail/fixture'));
});

test('Firefox reads and writes the clipboard of its background page', async (t) => {
  const readText = t.mock.fn(async () => 'Copied text');
  const writeText = t.mock.fn(async () => {});
  const { clipboard } = createFirefoxPorts({}, { clipboard: { readText, writeText } });
  assert.equal(await clipboard.read(), 'Copied text');
  await clipboard.write('New text');
  assert.deepEqual(writeText.mock.calls[0].arguments, ['New text']);
});

test('Firefox focuses the notification window before opening its sidebar', async () => {
  const events = [];
  const { ui } = createFirefoxPorts({
    windows: { update: async (id, { focused }) => { events.push([id, focused]); return { id }; } },
    sidebarAction: { open: async () => { events.push('sidebar'); } },
  });
  await ui.openAlertSidebar(42);
  assert.deepEqual(events, [[42, true], 'sidebar']);
});

test('Firefox observes departure only for the requested top-level tab', async () => {
  const event = () => {
    const listeners = new Set();
    return {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
      emit: (payload) => listeners.forEach((listener) => listener(payload)),
      size: () => listeners.size,
    };
  };
  const api = {
    tabs: { onRemoved: event() },
    webNavigation: { onBeforeNavigate: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
  };
  const { browser } = createFirefoxPorts(api);
  const navigation = browser.watchDeparture(7);
  let departed = false;
  void navigation.observed.then(() => { departed = true; });
  api.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 2 });
  api.webNavigation.onBeforeNavigate.emit({ tabId: 8, frameId: 0 });
  await Promise.resolve();
  assert.equal(departed, false);
  api.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 0 });
  await navigation.observed;
  navigation.close();
  assert.ok(Object.values(api.webNavigation).every((source) => source.size() === 0));
  const closing = browser.watchDeparture(7);
  api.tabs.onRemoved.emit(7);
  await closing.observed;
  closing.close();
  assert.equal(api.tabs.onRemoved.size(), 0);
});
