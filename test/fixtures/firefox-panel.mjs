// jsdom supplies the Firefox panel DOM through the shared fixture. This setup
// overrides document visibility for refresh tests and uses no layout stubs.
import assert from 'node:assert/strict';
import { capabilityProfile } from '../../src/protocol/capabilities.js';
import { panelChannel, panelClock, panelDom, panelState } from './panel-dom.mjs';

let instance = 0;

function commands(messages) {
  return messages
    .filter(({ type }) => !['state', 'wait-task', 'begin-task', 'finish-task'].includes(type))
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
    ui: { currentWindow: t.mock.fn(async () => ({ id: 7 })) },
    storage: { session: { get: t.mock.fn(async () => ({})), set: t.mock.fn(async () => {}) } },
    permissions: { request: t.mock.fn(async () => true) },
    ...env.ports,
  };
  let visible = true;
  Object.defineProperty(dom.document, 'hidden', { get: () => !visible, configurable: true });
  const { startPanel } = await import(`../../src/core/panel/panel-core.js?fixture=${++instance}`);
  let id = 0;
  startPanel(ports, { ...clock, window: dom.window, newId: () => `message-${++id}` });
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
