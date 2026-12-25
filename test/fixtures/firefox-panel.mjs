// jsdom supplies the Firefox panel DOM through the shared fixture. This setup
// overrides document visibility for refresh tests and uses no layout stubs.
import assert from 'node:assert/strict';
import { bindScreenshot } from '../../src/core/panel/panel-tab-tools.js';
import { capabilityProfile } from '../../src/protocol/capabilities.js';
import { panelChannel, panelClock, panelDom, panelState } from './panel-dom.mjs';

let instance = 0;

function commands(messages) {
  return messages
    .filter(({ type }) => type !== 'state')
    .map((message) => {
      const command = { ...message };
      delete command.id;
      delete command.windowId;
      return command;
    });
}

export async function panel(t, overrides = {}) {
  const dom = await panelDom(t, 'firefox');
  const clock = panelClock(t);
  const env = { state: panelState(), respond: defaultReply, ...overrides };
  const channel = panelChannel((message, receive) => {
    const reply = env.respond(message);
    if (reply) queueMicrotask(() => receive({ id: message.id, ...reply }));
  });
  function defaultReply({ type }) {
    if (type !== 'cancel') return { result: type === 'state' ? env.state : undefined };
  }
  const ports = {
    panelChannel: channel,
    capabilities: capabilityProfile('firefox'),
    label: 'AINSEP in Firefox',
    ui: { currentWindow: t.mock.fn(async () => ({ id: 7 })) },
    permissions: { request: t.mock.fn(async () => true) },
    ...env.ports,
    storage: {
      local: { get: t.mock.fn(async () => ({})), set: t.mock.fn(async () => {}) },
      session: { get: t.mock.fn(async () => ({})), set: t.mock.fn(async () => {}) },
      ...env.ports?.storage,
    },
  };
  let visible = true;
  Object.defineProperty(dom.document, 'hidden', { get: () => !visible, configurable: true });
  const { startPanel } = await import(`../../src/core/panel/panel-core.js?fixture=${++instance}`);
  let id = 0;
  startPanel(ports, {
    ...clock,
    window: dom.window,
    chatEnabled: env.chatEnabled,
    languages: env.languages,
    requestCatalogue: env.requestCatalogue,
    bindScreenshot: env.screenshots ? (options) => bindScreenshot({ ...options, document: dom.document }) : undefined,
    newId: () => `message-${++id}`,
  });
  return {
    ...dom,
    ...channel,
    ports,
    clock,
    env,
    defaultReply,
    commands: () => commands(channel.messages),
    focus: () => dom.window.dispatchEvent(new dom.window.Event('focus')),
    visibility(isVisible) {
      visible = isVisible;
      dom.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    },
    async refresh(state) {
      env.state = state;
      channel.channels.at(-1).receive({ event: 'changed' });
      assert.equal(await clock.run(30), 1, 'The changed event should schedule one refresh');
    },
  };
}
