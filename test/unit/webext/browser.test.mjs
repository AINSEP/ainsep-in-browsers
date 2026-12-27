import assert from 'node:assert/strict';
import test from 'node:test';
import { agentGlowCss, renderAgentGlow } from '../../../src/core/page/agent-glow.js';
import { createWebExtensionBrowser } from '../../../src/webext/browser.js';

test('large upload files are staged on the document in pieces before the action', async () => {
  const piece = 16 * 1024 * 1024;
  const requests = [];
  const executeScript = async (request) => {
    requests.push(request);
    return [{ documentId: 'doc', result: { dispatched: true } }];
  };
  const adapter = createWebExtensionBrowser({ scripting: { executeScript } });
  const files = [
    { name: 'large.bin', mimeType: 'application/octet-stream', data: 'A'.repeat(piece + 4) },
    { name: 'empty.txt', mimeType: 'text/plain', data: '' },
  ];
  assert.deepEqual(await adapter.runInPage(7, 'doc', { kind: 'act', files }), { dispatched: true });
  assert.deepEqual(
    requests.slice(0, -1).map(({ args: [{ index, piece: part, data }] }) => [index, part, data.length]),
    [
      [0, 0, piece],
      [0, 1, 4],
      [1, 0, 0],
    ],
  );
  assert.ok(requests.every(({ target }) => target.documentIds[0] === 'doc'));
  assert.deepEqual(
    requests.at(-1).args[0].files,
    files.map(({ name, mimeType }) => ({ name, mimeType })),
  );
});

test('a file named without its bytes goes to the page in one call', async (t) => {
  const executeScript = t.mock.fn(async () => [{ documentId: 'doc', result: { label: 'Attach' } }]);
  const adapter = createWebExtensionBrowser({ scripting: { executeScript } });
  const operation = { kind: 'inspect', files: [{ name: 'notes.txt', mimeType: 'text/plain' }] };
  assert.deepEqual(await adapter.runInPage(7, 'doc', operation), { label: 'Attach' });
  assert.equal(executeScript.mock.callCount(), 1);
});

test('the shared browser adapter returns original frame data when constructed without options', async (t) => {
  const frames = [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active' }];
  const getAllFrames = t.mock.fn(async () => frames);
  const adapter = createWebExtensionBrowser({ webNavigation: { getAllFrames } });
  assert.equal(await adapter.frames(7), frames, 'the default mapping preserves the vendor frame list');
  assert.deepEqual(getAllFrames.mock.calls[0].arguments, [{ tabId: 7 }], 'frame lookup targets the requested tab');
});

test('the shared browser adapter restores a normal window state while resizing the tab window', async (t) => {
  const get = t.mock.fn(async () => ({ id: 7, windowId: 3 }));
  const update = t.mock.fn(async () => ({ id: 3, width: 900, height: 700, state: 'normal' }));
  const read = t.mock.fn(async () => ({ id: 3, width: 1280, height: 790, state: 'normal' }));
  const adapter = createWebExtensionBrowser({ tabs: { get }, windows: { update, get: read } });
  assert.deepEqual(await adapter.resizeWindow(7, { width: 1280, height: 800 }), { width: 1280, height: 790 });
  assert.deepEqual(get.mock.calls[0].arguments, [7], 'find the window that holds the shared tab');
  assert.deepEqual(
    update.mock.calls[0].arguments,
    [3, { state: 'normal', width: 1280, height: 800 }],
    'resize the outer window in one update',
  );
  assert.deepEqual(read.mock.calls[0].arguments, [3], 'read the size back after the update');
});

test('the shared browser adapter reports a stable error when the browser refuses a window size', async () => {
  const adapter = createWebExtensionBrowser({
    tabs: { get: async () => ({ id: 7, windowId: 3 }) },
    windows: {
      update: async () => {
        throw new Error('Invalid value for bounds.');
      },
    },
  });
  await assert.rejects(adapter.resizeWindow(7, { width: 7680, height: 4320 }), {
    message: 'The browser refused that window size. Choose a size that fits the screen.',
  });
});

test('history operations use the browser tab API with the requested tab ID', async (t) => {
  const tabs = { goBack: t.mock.fn(), goForward: t.mock.fn(), reload: t.mock.fn() };
  const browser = createWebExtensionBrowser({ tabs });
  for (const name of Object.keys(tabs)) {
    await browser[name](7);
    assert.deepEqual(tabs[name].mock.calls[0].arguments, [7]);
  }
});

test('agent glow updates are ordered per tab and tolerate a lost document', async (t) => {
  const started = Promise.withResolvers();
  const first = Promise.withResolvers();
  const executeScript = t.mock.fn(({ args }) => {
    if (args[0].state === 'idle') {
      started.resolve();
      return first.promise;
    }
    return Promise.resolve([]);
  });
  const browser = createWebExtensionBrowser({ scripting: { executeScript } });
  const show = browser.setAgentGlow(7, 'idle');
  await started.promise;
  const hide = browser.setAgentGlow(7, 'off');
  await browser.setAgentGlow(8, 'active');
  assert.equal(executeScript.mock.callCount(), 2);
  first.reject(new Error('The document closed.'));
  await Promise.all([show, hide]);
  assert.deepEqual(
    executeScript.mock.calls.map(({ arguments: [details] }) => details),
    [
      { target: { tabId: 7, frameIds: [0] }, func: renderAgentGlow, args: [{ state: 'idle', css: agentGlowCss }] },
      { target: { tabId: 8, frameIds: [0] }, func: renderAgentGlow, args: [{ state: 'active', css: agentGlowCss }] },
      { target: { tabId: 7, frameIds: [0] }, func: renderAgentGlow, args: [{ state: 'off', css: agentGlowCss }] },
    ],
  );
});

function streamed(t, parts, options) {
  const cancelled = t.mock.fn();
  const start = (controller) => parts.forEach((part) => controller.enqueue(Uint8Array.from(part)));
  const stream = new ReadableStream({ start, cancel: cancelled }, { highWaterMark: 0 });
  return { answer: new Response(stream, options), cancelled };
}

test('the shared browser adapter reads the file of a tab with its sign-ins and stops after the size limit', async (t) => {
  const { readFile } = createWebExtensionBrowser({});
  const { signal } = new AbortController();
  const url = 'https://site.test/file.pdf';
  const accepts = { otherTypes: /^text/, startBytes: 1, start: t.mock.fn(() => true) };
  const { answer, cancelled } = streamed(t, [[1, 2], [3], [4], [5]]);
  const fetchFile = t.mock.method(globalThis, 'fetch', async () => answer);
  assert.deepEqual(await readFile(url, { maxBytes: 3, accepts, signal }), Uint8Array.of(1, 2, 3, 4));
  assert.equal(cancelled.mock.callCount(), 1);
  assert.deepEqual(accepts.start.mock.calls[0].arguments, [Uint8Array.of(1, 2)]);
  assert.deepEqual(fetchFile.mock.calls[0].arguments, [url, { credentials: 'include', cache: 'force-cache', signal }]);
  const whole = new TextEncoder().encode('whole');
  fetchFile.mock.mockImplementation(async () => new Response(whole));
  assert.deepEqual(await readFile(url, { maxBytes: 9, accepts }), whole);
});

test('the shared browser adapter stops early for a file of another kind', async (t) => {
  const { readFile } = createWebExtensionBrowser({});
  const accepts = { otherTypes: /^text/, startBytes: 2, start: () => false };
  const read = (answer) => {
    t.mock.method(globalThis, 'fetch', async () => answer);
    return readFile('https://site.test/file', { maxBytes: 9, accepts });
  };
  const other = streamed(t, [[1, 2], [3], [4], [5]]);
  assert.deepEqual(await read(other.answer), Uint8Array.of(1, 2, 3), 'the rest is not downloaded');
  assert.equal(other.cancelled.mock.callCount(), 1);
  for (const options of [{ status: 404 }, { headers: { 'content-type': 'text/html' } }]) {
    const { answer, cancelled } = streamed(t, [[1]], options);
    await assert.rejects(read(answer), /could not be fetched/);
    assert.equal(cancelled.mock.callCount(), 1);
  }
});

test('a file of a private tab is never read with the sign-ins of the normal profile', async (t) => {
  const executeScript = async () => {
    throw new Error('This page cannot be scripted');
  };
  const api = { tabs: { get: async () => ({ incognito: true }) }, scripting: { executeScript } };
  const { readFile } = createWebExtensionBrowser(api);
  const fetchFile = t.mock.method(globalThis, 'fetch', async () => new Response(Uint8Array.of(7)));
  const accepts = { otherTypes: /^text/, startBytes: 1, start: () => true };
  const file = await readFile('https://site.test/file', { maxBytes: 9, accepts, tabId: 5 });
  assert.deepEqual(file, Uint8Array.of(7));
  assert.equal(fetchFile.mock.calls[0].arguments[1].credentials, 'omit');
});

test('file access follows the browser setting and open web pages get the context menu listener', async (t) => {
  const contains = t.mock.fn(async () => true);
  const query = t.mock.fn(async () => [{ id: 1 }, { id: 2, discarded: true }, { id: 3 }]);
  const executeScript = t.mock.fn(async ({ target }) => {
    if (target.tabId === 1) throw new Error('This page cannot be scripted');
  });
  const browser = createWebExtensionBrowser({
    extension: { isAllowedFileSchemeAccess: async () => false },
    permissions: { contains },
    tabs: { query },
    scripting: { executeScript },
  });
  assert.equal(await browser.hasAccess(new URL('file:///report.html')), false);
  assert.equal(
    await browser.hasAccess(new URL('data:text/plain,fixture')),
    true,
    'leave other addresses to the browser',
  );
  assert.equal(contains.mock.callCount(), 0);
  assert.equal(await browser.hasAccess(new URL('https://fixture.test/')), true);
  await browser.injectContextPointers();
  assert.deepEqual(query.mock.calls[0].arguments, [{ url: ['http://*/*', 'https://*/*'] }]);
  assert.deepEqual(
    executeScript.mock.calls.map(({ arguments: [call] }) => call),
    [1, 3].map((tabId) => ({ target: { tabId, allFrames: true }, files: ['core/page/context-pointer.js'] })),
  );
});
