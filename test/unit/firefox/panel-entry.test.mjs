import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parse } from 'parse5';
import { firefoxAddonId } from '../../../src/protocol/targets.js';

class Element {
  children = [];
  dataset = {};
  listeners = new Map();
  value = '';
  options = [];

  constructor(attributes = []) {
    this.attributes = new Map(attributes.map(({ name, value }) => [name, value]));
    this.hidden = this.attributes.has('hidden');
    this.disabled = this.attributes.has('disabled');
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async trigger(type, details) {
    const event = { preventDefault() {}, ...details };
    await Promise.all((this.listeners.get(type) ?? []).map((listener) => listener(event)));
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  getAttribute(name) {
    return this.attributes.get(name);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  get childElementCount() {
    return this.children.length;
  }

  focus() {
    this.focused = true;
  }
}

function collectControls(node, ids, tabs) {
  const element = new Element(node.attrs);
  const id = element.getAttribute('id');
  if (id) ids.set(id, element);
  if (element.getAttribute('role') === 'tab') tabs.push(element);
  for (const child of node.childNodes ?? []) collectControls(child, ids, tabs);
}

async function firefoxPanel() {
  const ids = new Map();
  const tabs = [];
  const source = await readFile(new URL('../../../src/firefox/panel.html', import.meta.url), 'utf8');
  collectControls(parse(source), ids, tabs);
  return {
    ids,
    document: {
      querySelectorAll: () => tabs,
      getElementById: (id) => ids.get(id),
      createElement: () => new Element(),
      addEventListener() {},
    },
  };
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
      storage: { local: { get: async () => ({}) } },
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
    embeds: [{ frameId: 2, origin: 'https://embedded.test', documentId: 'embedded', rootDocumentId: 'root' }],
    activity: [{ at: 0, message: 'Tab shared' }],
    workflows: { items: [], running: [] },
  };
}

async function exerciseControls(control, requests, origin) {
  await control('more').trigger('click');
  await control('settings-tab').trigger('click');
  assert.equal(control('settings-heading').focused, true);
  assert.equal(control('pane-settings').hidden, false);
  await control('inspect').trigger('click');
  assert.equal(control('elements').children[0].textContent, 'button · Continue');
  assert.equal(control('page-outline').hidden, false);

  await control('requests').children[0].trigger('click');
  await control('embedded-frame-actions').children[0].trigger('click');
  const [reviewTitle, , layer, reviewActions] = control('reviews').children[0].children;
  assert.equal(layer.children[0].src, 'data:image/jpeg;base64,dGVzdA==');
  assert.equal(reviewTitle.textContent, 'Review action');
  await reviewActions.children[0].trigger('click');
  const [, , instructions, handoffActions] = control('handoffs').children[0].children;
  assert.equal(instructions.textContent, 'Continue manually');
  await handoffActions.children[0].trigger('click');
  await control('stop').trigger('click');
  assert.deepEqual(
    requests.slice(2).map(({ id, windowId, ...request }) => {
      assert.ok(id);
      assert.equal(windowId, 4);
      return request;
    }),
    [
      { type: 'share', tabId: 7, origin, owner: 'client', transfer: true },
      {
        type: 'share-embedded',
        tabId: 7,
        origin: 'https://embedded.test',
        rootDocumentId: 'root',
        documentId: 'embedded',
        enabled: true,
      },
      { type: 'review', approvalId: 'review', allow: true },
      { type: 'resume-handoff', handoffId: 'handoff', tabId: 7 },
      { type: 'stop' },
    ],
  );
}

test('the Firefox panel initializes its shared controls, renders approvals and handoffs, and uses its own port', async (t) => {
  const { ids, document } = await firefoxPanel();
  const origin = 'https://fixture.test';
  const view = sharedView(origin);
  const { api, requests, withholdState } = fakeBrowser(t, view);
  mockGlobal(t, 'browser', api);
  mockGlobal(t, 'document', document);
  mockGlobal(t, 'window', { document, crypto, addEventListener() {} });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await import('../../../src/firefox/panel.js');
  t.mock.timers.tick(30);
  await setImmediate();

  const control = (id) => ids.get(id);
  assert.equal(ids.has('capture'), true);
  assert.equal(ids.has('visual-recording'), false);
  assert.deepEqual(api.runtime.connect.mock.calls[0].arguments, [{ name: 'ainsep-panel' }]);
  assert.deepEqual(
    requests.map(({ type, windowId }) => [type, windowId]),
    [['state', 4]],
  );
  assert.equal(control('tab-title').textContent, 'Shared tab');
  assert.equal(control('chat-share').textContent, 'Tab shared');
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
  await control('retry-browser-status').trigger('click');
  t.mock.timers.tick(30);
  await setImmediate();
  const refresh = requests.at(-1);
  assert.equal(refresh.type, 'state', 'the sidebar retries the pending browser status');
  deadline.abort(new DOMException('Fixture status timeout', 'TimeoutError'));
  await setImmediate();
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
  const { document } = await firefoxPanel();
  const { api } = fakeBrowser(t, sharedView('https://fixture.test'));
  // The shared panel module keeps its open channel across imports in this file, so the fallback is
  // observed through the saved-tab read that every panel start makes through its own ports.
  api.storage.local.get = t.mock.fn(async () => ({}));
  mockGlobal(t, 'browser', undefined);
  mockGlobal(t, 'chrome', api);
  mockGlobal(t, 'document', document);
  mockGlobal(t, 'window', { document, crypto, addEventListener() {} });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await import('../../../src/firefox/panel.js?namespace=chrome');
  t.mock.timers.tick(30);
  await setImmediate();
  assert.deepEqual(
    api.storage.local.get.mock.calls.map(({ arguments: args }) => args),
    [['ainsepSidebarTab']],
    'the panel reads saved settings through the chrome namespace when browser is missing',
  );
});
