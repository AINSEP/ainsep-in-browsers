import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';

const tabId = 7;
const origin = 'https://fixture.test';
const frameTree = {
  frame: { id: 'main', securityOrigin: origin },
  childFrames: [
    { frame: { id: 'child', securityOrigin: 'https://embed.test' } },
    { frame: { id: 'local', securityOrigin: origin } },
    { frame: { id: 'ad', securityOrigin: 'https://ads.test' } },
  ],
};
const notOpened =
  'Chrome clicked the control, but it opened no file chooser that this tool can fill. Inspect the page before retrying.';
const filled = { dispatched: true, observed: 'filled' };

/** Fakes the debugger. `onRelease` runs when the click completes, and `replies` answers commands by method. */
function chooserFixture({ onRelease = () => {}, replies = {} } = {}) {
  const calls = [];
  const listeners = new Set();
  const emit = (params, source = {}, method = 'Page.fileChooserOpened') => {
    for (const listener of listeners) listener({ tabId, ...source }, method, params);
  };
  const defaults = {
    'Page.getFrameTree': () => ({ frameTree }),
    'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
    'DOM.pushNodesByBackendIdsToFrontend': ({ backendNodeIds: [id] }) => ({ nodeIds: [id * 10] }),
    'DOM.querySelector': () => ({ nodeId: 2 }),
    'Input.dispatchMouseEvent': ({ type }) => type === 'mouseReleased' && onRelease(emit),
  };
  const api = {
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        calls.push([method, params]);
        return (await { ...defaults, ...replies }[method]?.(params)) ?? {};
      },
      onEvent: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    },
  };
  const upload = (options = {}) =>
    createInteractionDriver(api).upload({
      tabId,
      origin,
      childFrame: false,
      check: async () => {},
      start: async () => ({ x: 20, y: 30 }),
      setFiles: async () => filled,
      ...options,
    });
  const sent = (method) => calls.filter(([name]) => name === method).map(([, params]) => params);
  return { api, calls, listeners, sent, upload };
}

const chooser = (backendNodeId, frameId = 'main') => ({ backendNodeId, frameId, mode: 'selectSingle' });

test('a chooser upload clicks the control and fills the input its chooser belongs to', async () => {
  const { calls, listeners, sent, upload } = chooserFixture({ onRelease: (emit) => emit(chooser(4)) });
  const requests = [];
  const receipt = await upload({
    setFiles: async (request) => {
      requests.push(request);
      return filled;
    },
  });
  assert.deepEqual(receipt, filled);
  assert.equal(requests.length, 1);
  assert.match(requests[0].token, /^[a-f0-9-]{36}$/, 'the page claims a random token');
  assert.deepEqual(
    calls.map(([method, params]) => [method, params?.type ?? params?.enabled]),
    [
      ['Page.enable', undefined],
      ['Page.getFrameTree', undefined],
      ['Page.setInterceptFileChooserDialog', true],
      ['Input.dispatchMouseEvent', 'mouseMoved'],
      ['Input.dispatchMouseEvent', 'mousePressed'],
      ['Input.dispatchMouseEvent', 'mouseReleased'],
      ['DOM.enable', undefined],
      ['DOM.getDocument', undefined],
      ['DOM.pushNodesByBackendIdsToFrontend', undefined],
      ['DOM.setAttributeValue', undefined],
      ['DOM.disable', undefined],
      ['Page.setInterceptFileChooserDialog', false],
      ['Page.disable', undefined],
    ],
  );
  assert.deepEqual(sent('DOM.setAttributeValue'), [
    { nodeId: 40, name: 'data-ainsep-file-chooser', value: requests[0].token },
  ]);
  assert.equal(listeners.size, 0, 'the event listener is removed');
});

test('a chooser upload ignores other tabs, sessions, events, frames and pickers without an input', async () => {
  const { sent, upload } = chooserFixture({
    onRelease: (emit) => {
      emit(chooser(1), { tabId: 8 });
      emit(chooser(2), { sessionId: 'worker' });
      emit({}, {}, 'Page.javascriptDialogOpening');
      emit({ frameId: 'main', mode: 'selectSingle' });
      emit(chooser(3, 'ad'));
      emit(chooser(4));
    },
  });
  assert.deepEqual(await upload(), filled);
  assert.deepEqual(sent('DOM.pushNodesByBackendIdsToFrontend'), [{ backendNodeIds: [4] }]);
});

test('a chooser upload waits for a chooser that opens after the click completes', async () => {
  let later;
  const { upload } = chooserFixture({
    onRelease: (emit) => {
      later = emit;
    },
  });
  const uploading = upload();
  await setImmediate();
  later(chooser(4));
  assert.deepEqual(await uploading, filled);
});

test('an input that the page never inserted is inserted for the page operation', async () => {
  const { sent, upload } = chooserFixture({ onRelease: (emit) => emit(chooser(4)) });
  const requests = [];
  const receipt = await upload({
    setFiles: async (request) => {
      requests.push(request);
      return request.detached ? filled : { unclaimed: true };
    },
  });
  assert.deepEqual(receipt, filled);
  assert.deepEqual(
    requests.map(({ detached }) => detached),
    [undefined, true],
  );
  assert.equal(requests[0].token, requests[1].token);
  assert.deepEqual(sent('DOM.querySelector'), [{ nodeId: 1, selector: 'body' }]);
  assert.deepEqual(sent('DOM.moveTo'), [{ nodeId: 40, targetNodeId: 2 }]);
});

test('a discarded or unreachable chooser input leaves the wait open for the next one', async () => {
  const { sent, upload } = chooserFixture({
    onRelease: (emit) => {
      for (const id of [3, 4, 5]) emit(chooser(id));
    },
    replies: {
      'DOM.pushNodesByBackendIdsToFrontend': ({ backendNodeIds: [id] }) => {
        if (id === 3) throw new Error('No node with given id found');
        return { nodeIds: [id * 10] };
      },
    },
  });
  let attempts = 0;
  const receipt = await upload({ setFiles: async () => (++attempts < 3 ? { unclaimed: true } : filled) });
  assert.deepEqual(receipt, filled);
  assert.deepEqual(
    sent('DOM.setAttributeValue').map(({ nodeId }) => nodeId),
    [40, 50],
  );
});

test('an embedded chooser upload accepts only frames of the shared origin', async () => {
  const { sent, upload } = chooserFixture({
    onRelease: (emit) => {
      emit(chooser(3));
      emit(chooser(4, 'child'));
      emit(chooser(5, 'child'));
    },
  });
  let attempts = 0;
  const receipt = await upload({
    origin: 'https://embed.test',
    childFrame: true,
    setFiles: async () => (++attempts === 1 ? { unclaimed: true } : filled),
  });
  assert.deepEqual(receipt, filled);
  assert.deepEqual(
    sent('DOM.setAttributeValue').map(({ nodeId }) => nodeId),
    [40, 50],
  );
  assert.deepEqual(sent('DOM.moveTo'), [], 'an input is never moved between documents');
});

test('a same-origin child chooser ignores the main document chooser', async () => {
  const { sent, upload } = chooserFixture({
    onRelease: (emit) => {
      emit(chooser(3));
      emit(chooser(4, 'local'));
    },
  });
  assert.deepEqual(await upload({ childFrame: true }), filled);
  assert.deepEqual(sent('DOM.pushNodesByBackendIdsToFrontend'), [{ backendNodeIds: [4] }]);
});

test('a chooser in a frame of another process is reported before the click', async () => {
  const { sent, upload } = chooserFixture({
    replies: { 'Page.getFrameTree': () => ({ frameTree: { frame: frameTree.frame } }) },
  });
  await assert.rejects(upload({ origin: 'https://embed.test', childFrame: true }), {
    message:
      'Chrome runs this embedded frame in a separate process, where its file chooser cannot be intercepted. Upload to the file input directly.',
  });
  assert.deepEqual(sent('Input.dispatchMouseEvent'), []);
});

test('a control that opens no chooser is reported once the click activation expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sent, upload } = chooserFixture();
  const uploading = upload({ setFiles: () => assert.fail('no files reach a chooser that never opened') });
  await setImmediate();
  t.mock.timers.tick(5_000);
  await assert.rejects(uploading, { message: notOpened });
  assert.deepEqual(sent('Page.setInterceptFileChooserDialog'), [{ enabled: true }, { enabled: false }]);
});

test('cancelling a chooser wait restores the picker and DOM while console tracking survives', async (t) => {
  const abort = new AbortController();
  const { api, listeners, sent, upload } = chooserFixture();
  api.scripting = { executeScript: async () => [{ result: true }] };
  const log = await acquireDebugger(api, { tabId, kind: 'log' });
  t.after(log.close);
  const uploading = upload({ signal: abort.signal, setFiles: () => assert.fail('no files are set after Stop') });
  await setImmediate();
  abort.abort(new Error('Stopped'));
  await assert.rejects(uploading, { message: 'Stopped' });
  assert.equal(sent('DOM.disable').length, 1);
  assert.deepEqual(sent('Page.setInterceptFileChooserDialog'), [{ enabled: true }, { enabled: false }]);
  log.check();
  assert.equal(listeners.size, 1, 'only the shared session router remains');
  assert.deepEqual(sent('Emulation.setFocusEmulationEnabled'), [{ enabled: true }, { enabled: false }]);
});

test('a dialog returns the chooser receipt and restores the picker on the surviving lease', async (t) => {
  const opening = Promise.withResolvers();
  const { api, sent, upload } = chooserFixture({
    replies: {
      'Input.dispatchMouseEvent': ({ type }) => {
        if (type !== 'mousePressed') return;
        opening.resolve();
        return new Promise(() => {});
      },
    },
  });
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  t.after(watch.close);
  const receipt = await upload({
    setFiles: () => assert.fail('a dialog stops the chooser upload'),
    dialogOpening: () => ({ result: opening.promise, close() {} }),
  });
  assert.equal(receipt.requiresDialog, true);
  assert.equal(receipt.dispatched, 'queued');
  assert.deepEqual(sent('Page.setInterceptFileChooserDialog'), [{ enabled: true }, { enabled: false }]);
  assert.deepEqual(sent('DOM.disable'), []);
  watch.check();
});

test('failed DOM cleanup still restores chooser interception', async () => {
  const { sent, upload } = chooserFixture({
    onRelease: (emit) => emit(chooser(4)),
    replies: {
      'DOM.disable': () => {
        throw new Error('DOM unavailable');
      },
    },
  });
  assert.deepEqual(await upload(), filled);
  assert.deepEqual(sent('Page.setInterceptFileChooserDialog'), [{ enabled: true }, { enabled: false }]);
});
