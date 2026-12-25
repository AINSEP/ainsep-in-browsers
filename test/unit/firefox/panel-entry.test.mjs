import assert from 'node:assert/strict';
import test from 'node:test';
import { panelDom, settle, storageChangeEvent } from '../../fixtures/panel-dom.mjs';
import { firefoxAddonId } from '../../../src/protocol/targets.js';

async function click(element) {
  element.click();
  await settle();
}

function fakeBrowser(t, view) {
  const requests = [];
  let receive;
  let stateUnavailable = false;
  const channel = {
    onMessage: {
      addListener: (listener) => {
        receive = listener;
      },
    },
    onDisconnect: { addListener() {} },
    postMessage(request) {
      requests.push(request);
      if (stateUnavailable && request.type === 'cancel') throw new Error('Channel closed');
      if (stateUnavailable && request.type === 'state') return;
      receive({
        id: request.id,
        result: {
          state: view,
          call: { frames: [{ elements: [{ role: 'button', label: 'Continue' }] }] },
        }[request.type],
      });
    },
  };
  return {
    requests,
    withholdState: () => {
      stateUnavailable = true;
    },
    api: {
      permissions: { request: t.mock.fn(async () => true) },
      runtime: {
        getManifest: () => ({ browser_specific_settings: { gecko: { id: 'ainsep-in-firefox@ainsep.local' } } }),
        connect: t.mock.fn(() => channel),
      },
      storage: { local: { get: async () => ({}) }, onChanged: storageChangeEvent() },
      windows: { getCurrent: async () => ({ id: 4 }) },
    },
  };
}

function mockGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function sharedView(origin) {
  return {
    active: { id: 7, title: 'Shared tab', origin, owner: 'sidebar', ownerLabel: 'Ainsep sidebar', attachments: [] },
    panel: 'sidebar',
    nativeStatus: 'Disconnected',
    nativeEnabled: false,
    companionProfile: 'fixture',
    hasSiteAccess: false,
    requests: [{ id: 'client', label: 'MCP' }],
    approvals: [
      { id: 'review', label: 'MCP', origin, description: 'Review action', preview: 'data:image/jpeg;base64,dGVzdA==' },
    ],
    handoffs: [{ id: 'handoff', label: 'MCP', origin, tabId: 7, instructions: 'Continue manually' }],
    activity: [{ at: 0, message: 'Tab shared' }],
    workflows: { items: [], running: [] },
  };
}

async function exerciseControls(control, requests, origin) {
  await click(control('more'));
  await click(control('settings-tab'));
  assert.equal(control('settings-heading').ownerDocument.activeElement, control('settings-heading'));
  assert.equal(control('pane-settings').hidden, false);
  await click(control('inspect'));
  assert.equal(control('elements').children[0].textContent, 'button · Continue');
  assert.equal(control('page-outline').hidden, false);

  await click(control('requests').children[0]);
  const [reviewTitle, , layer, reviewActions] = control('reviews').children[0].children;
  assert.equal(layer.children[0].src, 'data:image/jpeg;base64,dGVzdA==');
  assert.equal(reviewTitle.textContent, 'Review action');
  await click(reviewActions.children[0]);
  const [, , instructions, handoffActions] = control('handoffs').children[0].children;
  assert.equal(instructions.textContent, 'Continue manually');
  await click(handoffActions.children[0]);
  await click(control('stop'));
  assert.deepEqual(
    requests.slice(2).map(({ id, windowId, ...request }) => {
      assert.ok(id);
      assert.equal(windowId, 4);
      return request;
    }),
    [
      { type: 'share', tabId: 7, origin, owner: 'client', transfer: true },
      { type: 'review', approvalId: 'review', allow: true },
      { type: 'resume-handoff', handoffId: 'handoff', tabId: 7 },
      { type: 'stop' },
    ],
  );
}

test('the Firefox panel initializes its shared controls, renders approvals and handoffs, and uses its own port', async (t) => {
  const { node: control, document, window } = await panelDom(t, 'firefox');
  const origin = 'https://fixture.test';
  const view = sharedView(origin);
  const { api, requests, withholdState } = fakeBrowser(t, view);
  mockGlobal(t, 'browser', api);
  mockGlobal(t, 'document', document);
  mockGlobal(t, 'window', window);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await import('../../../src/firefox/panel.js');
  t.mock.timers.tick(30);
  await settle();

  assert.ok(control('capture'));
  assert.equal(control('visual-recording'), null);
  assert.deepEqual(api.runtime.connect.mock.calls[0].arguments, [{ name: 'ainsep-panel' }]);
  assert.deepEqual(
    requests.map(({ type, windowId }) => [type, windowId]),
    [['state', 4]],
  );
  assert.equal(control('tab-title').textContent, 'Shared tab');
  assert.equal(control('chat-share').textContent.trim(), 'Tab shared');
  assert.equal(control('workflow-unavailable').hidden, true);
  assert.equal(control('companion-profile').value, 'fixture');
  assert.equal(
    control('companion-install-command').textContent,
    `node src/companion/ainsep.mjs install ${firefoxAddonId} --browser firefox`,
  );
  assert.equal(control('activity').children.length, 1);

  await exerciseControls(control, requests, origin);

  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  withholdState();
  await click(control('retry-browser-status'));
  t.mock.timers.tick(30);
  await settle();
  const refresh = requests.at(-1);
  assert.equal(refresh.type, 'state', 'the sidebar retries the pending browser status');
  deadline.abort(new DOMException('Fixture status timeout', 'TimeoutError'));
  await settle();
  const { type, callId } = requests.at(-1);
  assert.deepEqual({ type, callId }, { type: 'cancel', callId: refresh.id }, 'cancel the same background request');
  assert.equal(control('browser-status-error').hidden, false, 'surface the timeout even when posting cancel fails');
  assert.equal(
    control('browser-status-message').textContent,
    'The AINSEP background did not respond.',
    'use the browser status timeout message',
  );
});

test('the Firefox panel falls back to the chrome namespace', async (t) => {
  const { document, window } = await panelDom(t, 'firefox');
  const { api } = fakeBrowser(t, sharedView('https://fixture.test'));
  // The shared panel module keeps its open channel across imports in this file, so the fallback is
  // observed through the saved-tab read that every panel start makes through its own ports.
  api.storage.local.get = t.mock.fn(async () => ({}));
  mockGlobal(t, 'browser', undefined);
  mockGlobal(t, 'chrome', api);
  mockGlobal(t, 'document', document);
  mockGlobal(t, 'window', window);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await import('../../../src/firefox/panel.js?namespace=chrome');
  t.mock.timers.tick(30);
  await settle();
  assert.deepEqual(
    api.storage.local.get.mock.calls.map(({ arguments: args }) => args),
    [['ainsepSidebarTab'], [['ainsepAppearance', 'ainsepLanguage', 'ainsepDesktopAlerts']]],
    'the panel reads saved settings through the chrome namespace when browser is missing',
  );
});
